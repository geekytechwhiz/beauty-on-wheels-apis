import { LambdaRequest } from '@api-hub/utils';

import { evaluateOperationalRequirements } from './operational-requirements';
import { PLATFORM_TERMS_ENFORCEMENT, PlatformTermsConfig } from './platform-terms';
import { OnboardingService } from '../services/onboarding.service';
import { VendorsRepository } from '../repositories/vendors.repository';
import { CommunitiesRepository } from '../repositories/communities.repository';
import { VendorCommunityDdbItem, VendorDdbItem } from '../types/repository.types';

const NO_TERMS: PlatformTermsConfig = { current: null, enforcement: PLATFORM_TERMS_ENFORCEMENT.ADVISORY };
const TERMS_REQUIRED: PlatformTermsConfig = {
  current: { version: 'v2', documentUrl: 'https://legal.example.com/terms/v2' },
  enforcement: PLATFORM_TERMS_ENFORCEMENT.REQUIRED,
};

function profile(overrides: Partial<VendorDdbItem> = {}): VendorDdbItem {
  return {
    PK: 'VENDOR#vendor-1',
    SK: 'PROFILE',
    vendorId: 'vendor-1',
    ownerUserId: 'owner-1',
    status: 'ACTIVE',
    operationalStatus: 'ONLINE',
    onboardingStatus: 'COMPLETED',
    currentSection: 'REVIEW_SUBMIT',
    revision: 2,
    detailsAcceptedRevision: 2,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    entityType: 'Vendor',
    ...overrides,
  } as VendorDdbItem;
}

const staff = (staffId: string, status = 'ACTIVE') => ({ entityType: 'Staff', staffId, status });
const crew = (crewId: string, staffIds: string[], status = 'ACTIVE') => ({ entityType: 'Crew', crewId, vendorId: 'vendor-1', staffIds, status });
const approvedCommunity = { communityId: 'c-1', approvalStatus: 'APPROVED' } as VendorCommunityDdbItem;

function statuses(view: ReturnType<typeof evaluateOperationalRequirements>) {
  return Object.fromEntries(view.requirements.map((item) => [item.code, item.status]));
}

describe('Phase 8.4 G-15 operational requirements', () => {
  it('P84-G15-01 a pending application only exposes vendor and platform review steps', () => {
    const view = evaluateOperationalRequirements({
      profile: profile({ status: 'PENDING_VERIFICATION', onboardingStatus: 'IN_PROGRESS' }),
      communities: [],
      partitionItems: [],
      platformTerms: NO_TERMS,
    });
    expect(view.operationallyReady).toBe(false);
    expect(statuses(view)).toEqual({
      applicationSubmitted: 'pending',
      vendorApproved: 'pending',
      detailsAccepted: 'notApplicable',
      platformTermsAccepted: 'notApplicable',
      communityCoverageApproved: 'notApplicable',
      eligibleCrew: 'notApplicable',
      activeCapacityCommitment: 'notApplicable',
    });
  });

  it('P84-G15-02 an approved vendor sees exactly what is missing; a crew needs an active member', () => {
    const view = evaluateOperationalRequirements({
      profile: profile({ detailsAcceptedRevision: 1 }),
      communities: [approvedCommunity],
      partitionItems: [staff('s-1', 'INACTIVE'), staff('s-2', 'INACTIVE'), crew('crew-1', ['s-1', 's-2'])],
      platformTerms: NO_TERMS,
    });
    expect(statuses(view)).toMatchObject({
      detailsAccepted: 'pending',
      communityCoverageApproved: 'complete',
      eligibleCrew: 'pending',
      activeCapacityCommitment: 'pending',
    });
    expect(view.requirements.find((item) => item.code === 'eligibleCrew')).toMatchObject({ blocksDashboard: false, actor: 'vendor' });
  });

  it('P84-G15-03 fully set up vendor is operationally ready; sales-blocked commitments do not count', () => {
    const items = [
      staff('s-1'), staff('s-2'), crew('crew-1', ['s-1', 's-2']),
      { entityType: 'CapacityCommitment', status: 'ACTIVE' },
    ];
    const ready = evaluateOperationalRequirements({ profile: profile(), communities: [approvedCommunity], partitionItems: items, platformTerms: NO_TERMS });
    expect(ready.operationallyReady).toBe(true);

    const blocked = evaluateOperationalRequirements({
      profile: profile(),
      communities: [approvedCommunity],
      partitionItems: [...items.slice(0, 3), { entityType: 'CapacityCommitment', status: 'ACTIVE', salesBlocked: true }],
      platformTerms: NO_TERMS,
    });
    expect(statuses(blocked).activeCapacityCommitment).toBe('pending');
  });

  it('P84-G15-04 platform terms gate the dashboard only when published and enforced', () => {
    const view = evaluateOperationalRequirements({ profile: profile(), communities: [], partitionItems: [], platformTerms: TERMS_REQUIRED });
    expect(view.requirements.find((item) => item.code === 'platformTermsAccepted')).toMatchObject({ status: 'pending', blocksDashboard: true });
    const accepted = evaluateOperationalRequirements({
      profile: profile({ platformTermsAcceptedVersion: 'v2' }), communities: [], partitionItems: [], platformTerms: TERMS_REQUIRED,
    });
    expect(statuses(accepted).platformTermsAccepted).toBe('complete');
  });

  it('P84-G15-05 suspended accounts show post-approval steps as blocked', () => {
    const view = evaluateOperationalRequirements({ profile: profile({ status: 'SUSPENDED' }), communities: [], partitionItems: [], platformTerms: NO_TERMS });
    expect(statuses(view)).toMatchObject({ vendorApproved: 'blocked', detailsAccepted: 'blocked', eligibleCrew: 'blocked' });
  });

  it('P84-G15-06 GET onboarding returns requirements from the single partition read', async () => {
    const items = [profile(), staff('s-1'), staff('s-2'), crew('crew-1', ['s-1', 's-2'])];
    const vendors = {
      getVendorById: jest.fn().mockResolvedValue(profile()),
      queryVendorItems: jest.fn().mockResolvedValue(items),
    } as unknown as VendorsRepository;
    const service = new OnboardingService(vendors, {} as CommunitiesRepository, () => NO_TERMS);
    const result = await service.getvendoronboarding({
      pathParameters: { vendorId: 'vendor-1' },
      params: { vendorId: 'vendor-1' },
      context: {
        userContext: { userId: 'owner-1', roles: ['VENDOR'], permissions: [] },
        authContext: { userId: 'owner-1', identityId: 'sub', roles: ['VENDOR'], permissions: [], claims: {} },
      },
    } as unknown as LambdaRequest);
    expect(vendors.queryVendorItems).toHaveBeenCalledTimes(1);
    expect(result.operationalRequirements?.requirements.find((item) => item.code === 'eligibleCrew')?.status).toBe('complete');
  });
});
