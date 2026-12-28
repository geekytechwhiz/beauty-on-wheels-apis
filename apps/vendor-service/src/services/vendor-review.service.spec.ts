import { ConditionalWriteConflictError, ConflictError, ForbiddenError, LambdaRequest, ValidationError } from '@api-hub/utils';

import { RESTRICTED_FUNCTION, assertFunctionNotRestricted } from '../domain/vendor-restriction';
import { DocumentsMapper } from '../mappers/documents.mapper';
import { VendorsMapper } from '../mappers/vendors.mapper';
import type { CommunitiesRepository } from '../repositories/communities.repository';
import type { VendorsRepository } from '../repositories/vendors.repository';
import { validateRequestVendorChangesRequest, validateSetVendorRestrictionRequest } from '../schemas/vendor-review.schema';
import type { VendorBankDdbItem, VendorChildDdbItem, VendorDdbItem, VendorDocumentDdbItem } from '../types/repository.types';
import { OnboardingService } from './onboarding.service';
import { VendorReviewService } from './vendor-review.service';

const NOW = '2026-12-28T05:00:00.000Z';
const BEFORE = '2026-12-20T05:00:00.000Z';
const LATER = '2026-12-29T05:00:00.000Z';

function vendor(overrides: Partial<VendorDdbItem> = {}): VendorDdbItem {
  return {
    PK: 'VENDOR#v-1', SK: 'PROFILE', vendorId: 'v-1', ownerUserId: 'owner-1', businessType: 'BUSINESS',
    businessName: 'Test Car Care', contactName: 'Test Owner', phoneNumber: '+910000000000',
    status: 'PENDING_VERIFICATION', operationalStatus: 'ONLINE', onboardingStatus: 'PENDING_REVIEW',
    currentSection: 'BANK_DETAILS', completedSections: ['BUSINESS_INFO', 'COMMUNITIES', 'DOCUMENTS', 'BANK_DETAILS'],
    communityIds: ['c-1'], revision: 4, emailVerifiedAt: BEFORE, createdAt: BEFORE, updatedAt: BEFORE, entityType: 'Vendor',
    ...overrides,
  } as VendorDdbItem;
}

function document(documentId: string, documentType: VendorDocumentDdbItem['documentType'], overrides: Partial<VendorDocumentDdbItem> = {}) {
  return {
    PK: 'VENDOR#v-1', SK: `DOCUMENT#${documentId}`, documentId, vendorId: 'v-1', documentType, fileName: `${documentId}.pdf`,
    contentType: 'application/pdf', bucket: 'b', objectKey: `k/${documentId}`, status: 'UPLOADED', createdAt: BEFORE, updatedAt: BEFORE,
    entityType: 'VendorDocument', ...overrides,
  } as VendorDocumentDdbItem;
}

const bank = {
  PK: 'VENDOR#v-1', SK: 'BANK', vendorId: 'v-1', accountHolderName: 'Test', accountNumber: '000011112222', ifscCode: 'TEST0000001',
  bankName: 'Test Bank', createdAt: BEFORE, updatedAt: BEFORE, entityType: 'VendorBank',
} as VendorBankDdbItem;

const request = (userId: string, roles: string[], body?: unknown): LambdaRequest => ({
  pathParameters: { vendorId: 'v-1' }, params: { vendorId: 'v-1' }, body,
  context: { userContext: { userId, roles, permissions: [] }, authContext: { userId, identityId: `sub-${userId}`, roles, permissions: [], claims: {} } },
} as unknown as LambdaRequest);
const admin = (body?: unknown) => request('admin-1', ['ADMIN'], body);
const owner = (body?: unknown) => request('owner-1', ['VENDOR'], body);

/** A one-vendor table: writes made by one service are read by the next. */
function table(profile: VendorDdbItem, rows: VendorChildDdbItem[] = []) {
  const items = new Map<string, Record<string, unknown>>([profile, ...rows].map((item) => [(item as { SK: string }).SK, { ...item }]));
  const transact = jest.fn(async (input: { profile: VendorDdbItem; puts?: Array<{ item: Record<string, unknown> }> }) => {
    items.set('PROFILE', { ...input.profile });
    for (const put of input.puts ?? []) items.set(put.item.SK as string, put.item);
  });
  const repository = {
    getVendorById: jest.fn(async () => items.get('PROFILE')),
    queryVendorItems: jest.fn(async () => [...items.values()]),
    transactVendorProfile: transact,
  } as unknown as VendorsRepository;
  return { items, transact, repository, review: new VendorReviewService(repository, () => new Date(NOW)) };
}

const submitted = () => table(vendor(), [document('d-1', 'BUSINESS_REGISTRATION'), document('d-2', 'OWNER_IDENTITY'), bank]);
const corrections = {
  note: 'Two things to fix',
  issues: [
    { section: 'DOCUMENTS', documentId: 'd-1', message: 'The certificate is cut off at the bottom' },
    { section: 'BANK_DETAILS', message: 'The account holder does not match the business' },
  ],
};

describe('VendorReviewService.requestChanges (L05)', () => {
  it('sends the application back with the reason for each item, and keeps an audit row', async () => {
    const { review, items, transact } = submitted();
    const result = await review.requestChanges(admin(corrections));
    expect(result).toMatchObject({
      onboardingStatus: 'CHANGES_REQUESTED', revision: 5,
      changeRequest: {
        requestedAt: NOW, note: 'Two things to fix',
        issues: [
          { section: 'DOCUMENTS', documentId: 'd-1', documentType: 'BUSINESS_REGISTRATION', status: 'open' },
          { section: 'BANK_DETAILS', status: 'open' },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toContain('admin-1');
    expect(items.get('DOCUMENT#d-1')).toMatchObject({ status: 'REJECTED', reviewComment: corrections.issues[0].message });
    expect(items.get('DOCUMENT#d-2')).toMatchObject({ status: 'UPLOADED' });
    expect(items.get('PROFILE')).toMatchObject({ status: 'PENDING_VERIFICATION', completedSections: ['BUSINESS_INFO', 'COMMUNITIES', 'BANK_DETAILS'] });
    expect([...items.values()]).toContainEqual(expect.objectContaining({ entityType: 'VendorReviewHistory', action: 'changesRequested', actorId: 'admin-1' }));
    expect(transact).toHaveBeenCalledWith(expect.objectContaining({ expectedUpdatedAt: BEFORE, expectedStatus: 'PENDING_VERIFICATION' }));
  });

  it('is for administrators only, and only while the application waits for review', async () => {
    const { review, transact } = submitted();
    await expect(review.requestChanges(owner(corrections))).rejects.toThrow(ForbiddenError);
    for (const state of [{ onboardingStatus: 'IN_PROGRESS' }, { onboardingStatus: 'CHANGES_REQUESTED' }, { status: 'ACTIVE' }, { status: 'REJECTED' }]) {
      await expect(table(vendor(state as Partial<VendorDdbItem>)).review.requestChanges(admin(corrections))).rejects.toThrow(ConflictError);
    }
    expect(transact).not.toHaveBeenCalled();
  });

  it('refuses a document that is not this vendor\'s or was never uploaded', async () => {
    const { review } = submitted();
    await expect(review.requestChanges(admin({ issues: [{ section: 'DOCUMENTS', documentId: 'other', message: 'x' }] }))).rejects.toThrow(ValidationError);
    const pending = table(vendor(), [document('d-1', 'BUSINESS_REGISTRATION', { status: 'PENDING_UPLOAD' })]);
    await expect(pending.review.requestChanges(admin(corrections))).rejects.toThrow(ValidationError);
  });

  it('reports a concurrent change as a conflict', async () => {
    const { review, transact } = submitted();
    transact.mockRejectedValueOnce(new ConditionalWriteConflictError('x'));
    await expect(review.requestChanges(admin(corrections))).rejects.toThrow(ConflictError);
  });

  it('shows the vendor what is left, survives a save, and clears when submitted again', async () => {
    const { review, items, repository } = submitted();
    await review.requestChanges(admin(corrections));
    const onboarding = new OnboardingService(repository, {} as CommunitiesRepository, () => ({ current: null, enforcement: 'advisory' }));

    await expect(onboarding.submitvendorforreview(owner())).rejects.toThrow(/DOCUMENTS/);

    const saved = await onboarding.updatevendoronboarding(owner({ revision: 5, sections: { BANK_DETAILS: { accountHolderName: 'Test Car Care' } } }));
    expect(saved.status).toBe('CHANGES_REQUESTED');
    expect(saved.changeRequest?.issues.map((issue) => issue.status)).toEqual(['open', 'updated']);
    expect(saved.sections.DOCUMENTS?.[0]).toMatchObject({ status: 'REJECTED', reviewComment: corrections.issues[0].message });

    items.set('DOCUMENT#d-1', { ...document('d-1', 'BUSINESS_REGISTRATION', { updatedAt: LATER }) });
    const read = await onboarding.getvendoronboarding(owner());
    expect(read.changeRequest?.issues.every((issue) => issue.status === 'updated')).toBe(true);

    const resubmitted = await onboarding.submitvendorforreview(owner());
    expect(resubmitted.status).toBe('PENDING_REVIEW');
    expect(resubmitted.changeRequest).toBeUndefined();
    expect(items.get('PROFILE')).not.toHaveProperty('changeRequest');
  });

  it('retires the rejected file when a new one is uploaded', () => {
    const { item } = DocumentsMapper.toPendingUploadItem({
      request: { documentType: 'BUSINESS_REGISTRATION', fileName: 'new.pdf', contentType: 'application/pdf', fileSize: 10 },
      vendorId: 'v-1', documentId: 'd-1', bucket: 'b', objectKey: 'k/new',
      existing: document('d-1', 'BUSINESS_REGISTRATION', { status: 'REJECTED', reviewComment: 'cut off' }),
    });
    expect(item).toMatchObject({ status: 'PENDING_UPLOAD', supersededObjectKey: 'k/d-1' });
    expect(item.reviewComment).toBeUndefined();
  });
});

describe('VendorReviewService restriction (L19)', () => {
  const body = { reason: 'Insurance has lapsed', restrictedFunctions: ['proposalAcceptance'], requiredActions: ['Upload the renewed policy'] };

  it('restricts an ACTIVE vendor without changing its status, and lifts it again', async () => {
    const { review, items } = table(vendor({ status: 'ACTIVE' }));
    const set = await review.setRestriction(admin(body));
    expect(set).toMatchObject({ status: 'ACTIVE', restriction: { ...body, imposedAt: NOW } });
    const profile = items.get('PROFILE') as unknown as VendorDdbItem;
    expect(profile).toMatchObject({ status: 'ACTIVE', revision: 4 });
    expect(VendorsMapper.toDomain(profile).restriction).toMatchObject(body);
    expect(JSON.stringify(VendorsMapper.toDomain(profile))).not.toContain('admin-1');

    expect(await review.liftRestriction(admin())).toMatchObject({ restriction: null });
    expect(items.get('PROFILE')).not.toHaveProperty('restriction');
    const audit = [...items.values()].filter((item) => item.entityType === 'VendorReviewHistory').map((item) => item.action);
    expect(audit.sort()).toEqual(['restrictionLifted', 'restrictionSet']);
  });

  it('is not a suspension: other statuses are refused, and lifting nothing writes nothing', async () => {
    await expect(table(vendor({ status: 'SUSPENDED' })).review.setRestriction(admin(body))).rejects.toThrow(ConflictError);
    const { review, transact } = table(vendor({ status: 'ACTIVE' }));
    await review.liftRestriction(admin());
    expect(transact).not.toHaveBeenCalled();
    await expect(review.setRestriction(owner(body))).rejects.toThrow(ForbiddenError);
    await expect(review.liftRestriction(owner())).rejects.toThrow(ForbiddenError);
  });

  it('refuses only the functions that were switched off, with the reason', () => {
    const restricted = vendor({ restriction: { ...body, restrictionId: 'r', imposedAt: NOW, imposedBy: 'admin-1', restrictedFunctions: ['proposalAcceptance'] } });
    expect(() => assertFunctionNotRestricted(restricted, RESTRICTED_FUNCTION.PROPOSAL_ACCEPTANCE))
      .toThrow(expect.objectContaining({ statusCode: 403, code: 'VENDOR_RESTRICTED', message: expect.stringContaining('Insurance has lapsed') }));
    expect(() => assertFunctionNotRestricted(restricted, RESTRICTED_FUNCTION.CAPACITY_CHANGES)).not.toThrow();
    expect(() => assertFunctionNotRestricted(vendor(), RESTRICTED_FUNCTION.PROPOSAL_ACCEPTANCE)).not.toThrow();
  });
});

describe('review request validation', () => {
  it.each([
    [{ issues: [] }],
    [{ issues: [{ section: 'OWNER_DETAILS', message: 'x' }] }],
    [{ issues: [{ section: 'BANK_DETAILS', documentId: 'd-1', message: 'x' }] }],
    [{ issues: [{ section: 'DOCUMENTS', documentId: 'd-1', message: 'x' }, { section: 'DOCUMENTS', documentId: 'd-1', message: 'y' }] }],
    [{ issues: [{ section: 'DOCUMENTS', message: ' ' }] }],
  ])('refuses corrections %j', (body) => {
    expect(() => validateRequestVendorChangesRequest(admin(body))).toThrow();
  });

  it('refuses a restriction with no reason, step or known function', () => {
    for (const body of [{ restrictedFunctions: ['proposalAcceptance'], requiredActions: ['x'] }, { reason: 'x', restrictedFunctions: ['proposalAcceptance'], requiredActions: [] }, { reason: 'x', restrictedFunctions: ['payouts'], requiredActions: ['x'] }]) {
      expect(() => validateSetVendorRestrictionRequest(admin(body))).toThrow();
    }
  });
});
