import { ConditionalWriteConflictError, ForbiddenError, LambdaRequest } from '@api-hub/utils';

import { VendorsService } from './vendors.service';
import { VendorsRepository } from '../repositories/vendors.repository';
import { CommunitiesRepository } from '../repositories/communities.repository';
import { StaffRepository } from '../repositories/staff.repository';
import { CapabilitiesRepository } from '../repositories/capabilities.repository';
import { VendorDdbItem } from '../types/repository.types';
import {
  PLATFORM_TERMS_ENFORCEMENT,
  PlatformTermsConfig,
  platformTermsConfigFromEnv,
} from '../domain/platform-terms';
import { validateAcceptPlatformTermsRequest } from '../schemas/vendors.schema';

const SHA = 'a'.repeat(64);
const PUBLISHED: PlatformTermsConfig = {
  current: { version: '2026-12', documentUrl: 'https://legal.example.com/partner-terms/2026-12', documentSha256: SHA },
  enforcement: PLATFORM_TERMS_ENFORCEMENT.ADVISORY,
};
const UNPUBLISHED: PlatformTermsConfig = { current: null, enforcement: PLATFORM_TERMS_ENFORCEMENT.ADVISORY };

function vendor(overrides: Partial<VendorDdbItem> = {}): VendorDdbItem {
  return {
    PK: 'VENDOR#vendor-1',
    SK: 'PROFILE',
    vendorId: 'vendor-1',
    ownerUserId: 'owner-1',
    businessType: 'BUSINESS',
    status: 'ACTIVE',
    operationalStatus: 'ONLINE',
    onboardingStatus: 'COMPLETED',
    currentSection: 'REVIEW_SUBMIT',
    completedSections: [],
    revision: 3,
    detailsAcceptedRevision: 3,
    detailsAcceptedAt: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    entityType: 'Vendor',
    ...overrides,
  } as VendorDdbItem;
}

function request(userId: string, body?: unknown, roles: string[] = ['VENDOR']): LambdaRequest {
  return {
    pathParameters: { vendorId: 'vendor-1' },
    params: { vendorId: 'vendor-1' },
    body,
    context: {
      userContext: { userId, roles, permissions: [] },
      authContext: { userId, identityId: `sub-${userId}`, roles, permissions: [], claims: {} },
    },
  } as unknown as LambdaRequest;
}

describe('Phase 8.4 G-09 platform terms', () => {
  let repository: jest.Mocked<VendorsRepository>;
  let config: PlatformTermsConfig;
  let service: VendorsService;

  beforeEach(() => {
    config = PUBLISHED;
    repository = {
      getVendorById: jest.fn().mockResolvedValue(vendor()),
      listOwnersByUserId: jest.fn().mockResolvedValue([{ vendorId: 'vendor-1', userId: 'owner-1' }]),
      getVendorsByIds: jest.fn().mockResolvedValue([vendor()]),
      transactVendorProfile: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<VendorsRepository>;
    service = new VendorsService(
      repository,
      { listByVendor: jest.fn().mockResolvedValue([]) } as unknown as CommunitiesRepository,
      { listMembershipsByUserId: jest.fn().mockResolvedValue([]) } as unknown as StaffRepository,
      undefined,
      { getCapabilities: jest.fn().mockResolvedValue(null) } as unknown as CapabilitiesRepository,
      { buildInitialCapabilities: jest.fn() },
      undefined,
      () => config,
    );
  });

  describe('configuration', () => {
    it('is notConfigured unless version and an https document URL are both supplied', () => {
      expect(platformTermsConfigFromEnv({})).toEqual(UNPUBLISHED);
      expect(platformTermsConfigFromEnv({ PLATFORM_TERMS_CURRENT_VERSION: 'v1' }).current).toBeNull();
      expect(platformTermsConfigFromEnv({
        PLATFORM_TERMS_CURRENT_VERSION: 'v1',
        PLATFORM_TERMS_DOCUMENT_URL: 'http://insecure.example.com/terms',
      }).current).toBeNull();
      expect(platformTermsConfigFromEnv({
        PLATFORM_TERMS_CURRENT_VERSION: 'v1',
        PLATFORM_TERMS_DOCUMENT_URL: 'https://legal.example.com/terms',
        PLATFORM_TERMS_DOCUMENT_SHA256: 'not-a-hash',
      }).current).toBeNull();
    });

    it('never enforces when unpublished, even if enforcement is requested', () => {
      expect(platformTermsConfigFromEnv({ PLATFORM_TERMS_ENFORCEMENT: 'required' }).enforcement).toBe('advisory');
      expect(platformTermsConfigFromEnv({
        PLATFORM_TERMS_CURRENT_VERSION: 'v1',
        PLATFORM_TERMS_DOCUMENT_URL: 'https://legal.example.com/terms',
        PLATFORM_TERMS_ENFORCEMENT: 'required',
      })).toMatchObject({ current: { version: 'v1' }, enforcement: 'required' });
    });
  });

  it('P84-G09-01 reports notConfigured without fabricating terms content', async () => {
    config = UNPUBLISHED;
    await expect(service.getPlatformTerms(request('owner-1'))).resolves.toEqual({
      status: 'notConfigured', enforcement: 'advisory', current: null, accepted: null,
    });
    await expect(service.acceptPlatformTerms(request('owner-1', { version: 'v1' })))
      .rejects.toMatchObject({ statusCode: 409, code: 'PLATFORM_TERMS_NOT_CONFIGURED' });
  });

  it('P84-G09-02 owner accepts the published version with an immutable audit row', async () => {
    const result = await service.acceptPlatformTerms(request('owner-1', { version: '2026-12', documentSha256: SHA }));
    expect(result).toMatchObject({ status: 'accepted', accepted: { version: '2026-12' } });
    const write = repository.transactVendorProfile.mock.calls[0][0];
    expect(write.expectedUpdatedAt).toBe('2026-12-01T00:00:00.000Z');
    expect(write.profile).toMatchObject({ platformTermsAcceptedVersion: '2026-12', platformTermsAcceptedBy: 'owner-1', revision: 3 });
    expect(write.puts).toEqual([expect.objectContaining({
      condition: 'not_exists',
      item: expect.objectContaining({ SK: 'PLATFORM_TERMS_ACCEPTANCE#2026-12', entityType: 'PlatformTermsAcceptance', documentSha256: SHA }),
    })]);
  });

  it('P84-G09-03 rejects a stale version or document hash', async () => {
    await expect(service.acceptPlatformTerms(request('owner-1', { version: '2026-06', documentSha256: SHA })))
      .rejects.toMatchObject({ statusCode: 409, code: 'PLATFORM_TERMS_VERSION_MISMATCH' });
    await expect(service.acceptPlatformTerms(request('owner-1', { version: '2026-12', documentSha256: 'b'.repeat(64) })))
      .rejects.toMatchObject({ code: 'PLATFORM_TERMS_VERSION_MISMATCH' });
    await expect(service.acceptPlatformTerms(request('owner-1', { version: '2026-12' })))
      .rejects.toMatchObject({ code: 'PLATFORM_TERMS_VERSION_MISMATCH' });
    expect(repository.transactVendorProfile).not.toHaveBeenCalled();
  });

  it('P84-G09-04 only the owner can accept; admins may read but not accept', async () => {
    await expect(service.acceptPlatformTerms(request('admin-1', { version: '2026-12', documentSha256: SHA }, ['ADMIN'])))
      .rejects.toThrow(ForbiddenError);
    await expect(service.getPlatformTerms(request('admin-1', undefined, ['ADMIN'])))
      .resolves.toMatchObject({ status: 'acceptanceRequired' });
    await expect(service.getPlatformTerms(request('stranger-1'))).rejects.toThrow(ForbiddenError);
  });

  it('P84-G09-05 repeat acceptance is a no-op and a raced acceptance resolves to success', async () => {
    repository.getVendorById.mockResolvedValueOnce(vendor({ platformTermsAcceptedVersion: '2026-12' }));
    await expect(service.acceptPlatformTerms(request('owner-1', { version: '2026-12', documentSha256: SHA })))
      .resolves.toMatchObject({ status: 'accepted' });
    expect(repository.transactVendorProfile).not.toHaveBeenCalled();

    repository.transactVendorProfile.mockRejectedValueOnce(new ConditionalWriteConflictError('race'));
    repository.getVendorById
      .mockResolvedValueOnce(vendor())
      .mockResolvedValueOnce(vendor({ platformTermsAcceptedVersion: '2026-12' }));
    await expect(service.acceptPlatformTerms(request('owner-1', { version: '2026-12', documentSha256: SHA })))
      .resolves.toMatchObject({ status: 'accepted' });
  });

  it('P84-G09-06 required enforcement gates the dashboard via nextAction; advisory does not', async () => {
    await expect(service.getMyVendor(request('owner-1'))).resolves.toMatchObject({
      nextAction: 'OPEN_VENDOR_DASHBOARD',
      platformTerms: { status: 'acceptanceRequired', enforcement: 'advisory' },
    });
    config = { ...PUBLISHED, enforcement: PLATFORM_TERMS_ENFORCEMENT.REQUIRED };
    await expect(service.getMyVendor(request('owner-1'))).resolves.toMatchObject({ nextAction: 'ACCEPT_PLATFORM_TERMS' });
    repository.getVendorsByIds.mockResolvedValue([vendor({ platformTermsAcceptedVersion: '2026-12' })]);
    await expect(service.getMyVendor(request('owner-1'))).resolves.toMatchObject({ nextAction: 'OPEN_VENDOR_DASHBOARD' });
  });

  it('validates the acceptance body strictly', () => {
    expect(() => validateAcceptPlatformTermsRequest({ body: { version: 'v1', extra: true } } as unknown as LambdaRequest)).toThrow();
    expect(() => validateAcceptPlatformTermsRequest({ body: { version: '' } } as unknown as LambdaRequest)).toThrow();
    expect(validateAcceptPlatformTermsRequest({ body: { version: 'v1' } } as unknown as LambdaRequest)).toEqual({ version: 'v1' });
  });
});
