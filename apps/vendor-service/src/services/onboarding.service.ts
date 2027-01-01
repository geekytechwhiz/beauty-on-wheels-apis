import { ConditionalWriteConflictError, ConflictError, LambdaRequest, NotFoundError, ValidationError } from '@api-hub/utils';
import { randomUUID } from 'crypto';

import { resolveCoverageApprovalStatus } from '../domain/community';
import { ONBOARDING_SECTION_ORDER, ONBOARDING_STATUS } from '../domain/onboarding';
import { toChangeRequestView, withoutChangeRequest } from '../domain/vendor-review';
import { computeStateFromAggregate, toVendorAggregate, VendorAggregate } from '../domain/vendor-aggregate';
import { evaluateOperationalRequirements } from '../domain/operational-requirements';
import { PlatformTermsConfig, platformTermsConfigFromEnv } from '../domain/platform-terms';
import { CapabilitiesMapper } from '../mappers/capabilities.mapper';
import { BankDetailsMapper } from '../mappers/bank-and-branches.mapper';
import { DocumentsMapper } from '../mappers/documents.mapper';
import { OwnerMapper } from '../mappers/owner.mapper';
import { getVendorsRepository, VendorsRepository } from '../repositories/vendors.repository';
import { OnboardingResponse } from '../types/api-types';
import { VendorDdbItem } from '../types/repository.types';
import { assertVendorAccess, getVendorId } from '../utils/helpers';
import { generateVendorEmailVerificationOtp, hashVendorEmailVerificationToken, hasValidRegisteredEmail, VENDOR_EMAIL_VERIFICATION_EXPIRY_MINUTES } from '../domain/email-verification';

export class OnboardingService {
  constructor(
    private readonly vendors: VendorsRepository = getVendorsRepository(),
    private readonly platformTermsConfig: () => PlatformTermsConfig = () => platformTermsConfigFromEnv(),
  ) {}

  private async requireAccessibleVendor(request: LambdaRequest): Promise<VendorDdbItem> {
    const vendor = await this.vendors.getVendorById(getVendorId(request));
    if (!vendor) throw new NotFoundError('Vendor not found');
    assertVendorAccess(request, vendor);
    return vendor;
  }

  private async aggregate(vendorId: string): Promise<VendorAggregate> {
    return toVendorAggregate(await this.vendors.queryVendorItems(vendorId));
  }

  private response(aggregate: VendorAggregate): OnboardingResponse {
    const profile = aggregate.profile;
    if (!profile) throw new NotFoundError('Vendor not found');
    const computed = computeStateFromAggregate(aggregate);
    const persistedCompleted = profile.completedSections ?? computed.completedSections;
    const completed = profile.onboardingStatus === ONBOARDING_STATUS.PENDING_REVIEW ||
      profile.onboardingStatus === ONBOARDING_STATUS.AWAITING_EMAIL_VERIFICATION
      ? computed.completedSections : persistedCompleted;
    const incomplete = ONBOARDING_SECTION_ORDER.filter((section) => !completed.includes(section));
    const changeRequest = toChangeRequestView(profile, aggregate);
    return {
      vendorId: profile.vendorId,
      status: profile.onboardingStatus,
      currentSection: profile.currentSection,
      completedSections: completed,
      applicationId: profile.applicationId,
      revision: profile.revision ?? 0,
      lastVisitedStep: profile.lastVisitedStep,
      requiredSections: ONBOARDING_SECTION_ORDER,
      incompleteSections: incomplete,
      recommendedNextStep: incomplete[0],
      ...(changeRequest ? { changeRequest } : {}),
      sections: {
        BUSINESS_INFO: profile.businessName ? {
          businessType: profile.businessType ?? 'BUSINESS', businessName: profile.businessName,
          contactName: profile.contactName ?? '', phoneNumber: profile.phoneNumber ?? '', email: profile.email,
          description: profile.description, gstNumber: profile.gstNumber, panNumber: profile.panNumber,
          profileImageUrl: profile.profileImageUrl,
        } : undefined,
        OWNER_DETAILS: aggregate.owner ? OwnerMapper.toDomain(aggregate.owner) : undefined,
        DOCUMENTS: aggregate.documents.map((document) => DocumentsMapper.toDomain(document)),
        BANK_DETAILS: aggregate.bank ? BankDetailsMapper.toDomain(aggregate.bank) : undefined,
        COMMUNITIES: aggregate.communities.length > 0
          ? aggregate.communities.map((item) => ({
            communityId: item.communityId,
            approvalStatus: resolveCoverageApprovalStatus(item),
          }))
          : (profile.communityIds ?? []).map((communityId) => ({ communityId })),
        CAPABILITIES: aggregate.capabilities
          ? {
            vehicleTypes: aggregate.capabilities.vehicleTypes,
            serviceIds: CapabilitiesMapper.toDomain(aggregate.capabilities).serviceIds,
            packageIds: CapabilitiesMapper.toDomain(aggregate.capabilities).packageIds,
            washMethods: aggregate.capabilities.washMethods ?? [],
          }
          : undefined,
        OPERATING_PREFERENCES: aggregate.operatingPreferences
          ? { serviceWindowIds: aggregate.operatingPreferences.serviceWindowIds }
          : undefined,
        INDICATIVE_CAPACITY: aggregate.indicativeCapacity
          ? {
            activeCrewCount: aggregate.indicativeCapacity.activeCrewCount,
            indicativeVisitsPerWeek: aggregate.indicativeCapacity.indicativeVisitsPerWeek,
            capacityKind: 'indicative' as const,
          }
          : undefined,
        BASELINE_CAPACITY: aggregate.baselineCapacity.length > 0
          ? aggregate.baselineCapacity.map((entry) => ({
            communityId: entry.communityId,
            estimatedCrews: entry.estimatedCrews,
            estimatedVisitsPerDay: entry.estimatedVisitsPerDay,
            serviceWindowNotes: entry.serviceWindowNotes,
            notes: entry.notes,
          }))
          : undefined,
      } as OnboardingResponse['sections'],
    };
  }

  async getvendoronboarding(request: LambdaRequest): Promise<OnboardingResponse> {
    const vendor = await this.requireAccessibleVendor(request);
    const items = await this.vendors.queryVendorItems(vendor.vendorId);
    const aggregate = toVendorAggregate(items);
    const response = this.response(aggregate);
    return {
      ...response,
      operationalRequirements: evaluateOperationalRequirements({
        profile: aggregate.profile!,
        communities: aggregate.communities,
        partitionItems: items as ReadonlyArray<{ entityType?: string }>,
        platformTerms: this.platformTermsConfig(),
      }),
    };
  }

  private assertDraftMutable(profile: VendorDdbItem): void {
    if (profile.onboardingStatus === ONBOARDING_STATUS.DRAFT || profile.onboardingStatus === ONBOARDING_STATUS.IN_PROGRESS || profile.onboardingStatus === ONBOARDING_STATUS.CHANGES_REQUESTED) return;
    throw new ConflictError(`Onboarding cannot be changed while status is ${profile.onboardingStatus}`);
  }

  async submitvendorforreview(request: LambdaRequest): Promise<OnboardingResponse> {
    const profile = await this.requireAccessibleVendor(request);
    if (profile.onboardingStatus === ONBOARDING_STATUS.PENDING_REVIEW || profile.onboardingStatus === ONBOARDING_STATUS.AWAITING_EMAIL_VERIFICATION) return this.response(await this.aggregate(profile.vendorId));
    this.assertDraftMutable(profile);
    const aggregate = await this.aggregate(profile.vendorId);
    const computed = computeStateFromAggregate(aggregate);
    if (computed.completedSections.length !== ONBOARDING_SECTION_ORDER.length) {
      const missing = ONBOARDING_SECTION_ORDER.filter((item) => !computed.completedSections.includes(item));
      throw new ValidationError(`Vendor onboarding is incomplete: ${missing.join(', ')}`);
    }
    const revision = profile.revision ?? 0;
    const now = new Date();
    if (!profile.emailVerifiedAt && !hasValidRegisteredEmail(profile.email)) throw new ValidationError('A verified business email is required before submission');
    const token = !profile.emailVerifiedAt ? generateVendorEmailVerificationOtp(profile.vendorId) : undefined;
    const next: VendorDdbItem = {
      ...withoutChangeRequest(profile),
      onboardingStatus: profile.emailVerifiedAt ? ONBOARDING_STATUS.PENDING_REVIEW : ONBOARDING_STATUS.AWAITING_EMAIL_VERIFICATION,
      completedSections: computed.completedSections, currentSection: computed.currentSection,
      revision: revision + 1, updatedAt: now.toISOString(),
      ...(token ? {
        emailVerificationRequestId: randomUUID(), emailVerificationOtp: token,
        emailVerificationTokenHash: hashVendorEmailVerificationToken(token), emailVerificationEmail: profile.email,
        emailVerificationExpiryMinutes: VENDOR_EMAIL_VERIFICATION_EXPIRY_MINUTES,
        emailVerificationRequestedAt: now.toISOString(),
        emailVerificationExpiresAt: new Date(now.getTime() + VENDOR_EMAIL_VERIFICATION_EXPIRY_MINUTES * 60_000).toISOString(),
        emailVerificationDispatchPending: true,
      } : {}),
    };
    aggregate.profile = next;
    try { await this.vendors.transactVendorProfile({ profile: next, expectedRevision: revision }); }
    catch (error) { if (error instanceof ConditionalWriteConflictError) throw new ConflictError('Onboarding has changed; reload before submitting'); throw error; }
    return this.response(aggregate);
  }
}

let service: OnboardingService;
export function getOnboardingService() { if (!service) service = new OnboardingService(); return service; }
