/* eslint-disable @typescript-eslint/no-unused-vars */
import { LambdaRequest } from '@api-hub/utils';
import {
  BaseError,
  ConflictError,
  ConditionalWriteConflictError,
  NotFoundError,
  ValidationError,
  isConditionalWriteConflictAtIndex,
  EntityIdGenerator,
} from '@api-hub/utils';
import { civilDateInTimezone } from '@api-hub/event-platform';
import { createLogger, createChildLogger } from '@api-hub/observability';

import {
  StaffRepository,
  getStaffRepository,
  StaffPageResult,
  type StaffMembershipItem,
} from '../repositories/staff.repository';
import {
  VendorsRepository,
  getVendorsRepository,
} from '../repositories/vendors.repository';
import { normalizeIndianMobile } from '../domain/indian-mobile';
import { CAPACITY_BUSINESS_TIMEZONE } from '../domain/capacity-commitment';
import { teamMembers } from '../domain/workforce';
import { VENDOR_CAPABILITY, VendorCapability } from '../domain/vendor-self';
import { StaffMapper } from '../mappers/staff.mapper';
import { WorkforceRepository, getWorkforceRepository } from '../repositories/workforce.repository';
import { publishStaffAccountProvisioningRequested } from '../events/publish-staff-account-provisioning';
import {
  CreateStaffRequest,
  Staff,
  StaffListResponse,
  StaffStatus,
  UpdateStaffRequest,
} from '../types/api-types';
import { VendorDdbItem } from '../types/repository.types';
import {
  assertActiveVendorRoute,
  assertVendorAction,
  decodeCursor,
  encodeCursor,
  getAuthenticatedUserId,
  getPathParam,
  getVendorId,
  isAdminCaller,
  isVendorOwner,
  parseLimit,
} from '../utils/helpers';

const baseLogger = createLogger({
  service: 'staff-service',
  redactPII: true,
});

const VALID_STAFF_STATUSES: StaffStatus[] = ['ACTIVE', 'INACTIVE'];

export class StaffService {
  private readonly logger = createChildLogger(baseLogger, {
    service: 'StaffService',
  });

  constructor(
    private readonly repository: StaffRepository = getStaffRepository(),
    private readonly vendorsRepository: VendorsRepository = getVendorsRepository(),
    private readonly workforce: Pick<WorkforceRepository, 'loadState'> = getWorkforceRepository(),
  ) {}

  private async requireVendorAction(
    request: LambdaRequest,
    vendorId: string,
    action: VendorCapability,
  ): Promise<VendorDdbItem> {
    assertActiveVendorRoute(request);
    const userId = getAuthenticatedUserId(request);
    const item = await this.vendorsRepository.getVendorById(vendorId);
    if (!item) {
      throw new NotFoundError('Vendor not found');
    }
    if (!isVendorOwner(item, userId) && !isAdminCaller(request)) {
      const memberships = await this.repository.listMembershipsByUserId(userId);
      const membership = memberships.find((entry) => entry.vendorId === vendorId);
      assertVendorAction(request, item, action, membership);
    }
    return item;
  }

  private async assertPhoneAvailable(vendorId: string, phoneNumber: string, staffId?: string) {
    const existing = await this.repository.findStaffByPhone(vendorId, phoneNumber);
    if (existing && existing.staffId !== staffId && existing.status !== 'INACTIVE') {
      throw new ConflictError('A staff member with this mobile number already exists');
    }
  }

  /** Refuses people with current or planned team work. Returns the vendor lock the answer is valid for. */
  private async assertNotOnActiveCrew(vendorId: string, staffId: string): Promise<number> {
    const { teams, ledgerVersion } = await this.workforce.loadState(vendorId);
    const today = civilDateInTimezone(new Date(), CAPACITY_BUSINESS_TIMEZONE);
    const blocking = teams.filter((crew) => crew.status === 'ACTIVE' && teamMembers(crew).some((member) =>
      member.staffId === staffId && (member.effectiveTo === null || member.effectiveTo >= today)));
    if (blocking.length > 0) {
      throw new ConflictError(
        'Remove this staff member from active crews before deactivating them',
      );
    }
    return ledgerVersion;
  }

  private toListResponse(result: StaffPageResult): StaffListResponse {
    const nextCursor = encodeCursor(result.lastEvaluatedKey);

    return {
      data: result.items.map((item) => StaffMapper.toDomain(item)),
      pagination: {
        nextCursor,
        hasMore: Boolean(result.lastEvaluatedKey),
      },
    };
  }

  async listvendorstaff(request: LambdaRequest): Promise<StaffListResponse> {
    const userId = getAuthenticatedUserId(request);
    const vendorId = getVendorId(request);
    const status = request.params?.status as string | undefined;
    const limit = parseLimit(request.params?.limit);
    const lastEvaluatedKey = decodeCursor(request.params?.cursor);

    this.logger.info({
      event: 'listvendorstaff_start',
      userId,
      vendorId,
      status,
      limit,
    });

    try {
      await this.requireVendorAction(request, vendorId, VENDOR_CAPABILITY.STAFF_VIEW);

      if (status && !VALID_STAFF_STATUSES.includes(status as StaffStatus)) {
        throw new ValidationError(
          `Invalid status. Supported values: ${VALID_STAFF_STATUSES.join(', ')}`,
        );
      }

      const result = await this.repository.listStaff({
        vendorId,
        status: status as StaffStatus | undefined,
        limit,
        lastEvaluatedKey,
      });

      const response = this.toListResponse(result);

      this.logger.info({
        event: 'listvendorstaff_success',
        userId,
        vendorId,
        count: response.data?.length ?? 0,
        hasMore: response.pagination?.hasMore,
      });

      return response;
    } catch (error: any) {
      this.logger.error({
        event: 'listvendorstaff_failed',
        userId,
        vendorId,
        error: error.message,
      });
      throw error;
    }
  }

  async createvendorstaff(request: LambdaRequest): Promise<Staff> {
    const userId = request.context.authContext?.userId ?? request.context.userContext?.identityId;
    const vendorId = getVendorId(request);
    const body = request.body as CreateStaffRequest;

    this.logger.info({
      event: 'createvendorstaff_start',
      userId,
      vendorId,
      hasPortalIdentity: false,
    });

    try {
      await this.requireVendorAction(request, vendorId, VENDOR_CAPABILITY.STAFF_MANAGE);

      const phoneNumber = normalizeIndianMobile(body.phoneNumber);
      await this.assertPhoneAvailable(vendorId, phoneNumber);
      const staffId = EntityIdGenerator.StaffId();
      const ddbItem = StaffMapper.toDdbItem(
        { ...body, name: body.name.trim(), phoneNumber },
        vendorId,
        staffId,
      );

      try {
        await this.repository.createStaff(ddbItem);
      } catch (err) {
        if (isConditionalWriteConflictAtIndex(err, 0)) {
          throw new NotFoundError('Vendor not found');
        }
        if (isConditionalWriteConflictAtIndex(err, 2)) {
          throw new ConflictError('A staff member with this mobile number already exists');
        }
        if (err instanceof ConditionalWriteConflictError) {
          throw new ConflictError('Staff member already exists');
        }
        throw err;
      }
      // The staff record is the durable intent. EventBridge retries use the
      // membership idempotency key; a failed publish leaves a visible PENDING
      // record for the reconciler instead of claiming a usable login.
      await publishStaffAccountProvisioningRequested({
        vendorId, staffId, phoneNumber, displayName: ddbItem.name,
      }, request.context?.requestId ?? staffId);

      this.logger.info({
        event: 'createvendorstaff_success',
        userId,
        vendorId,
        staffId,
        associatedUserId: ddbItem.userId,
      });

      return StaffMapper.toDomain(ddbItem);
    } catch (error: any) {
      this.logger.error({
        event: 'createvendorstaff_failed',
        userId,
        vendorId,
        error: error.message,
      });
      throw error;
    }
  }

  async getvendorstaff(request: LambdaRequest): Promise<Staff> {
    const userId = getAuthenticatedUserId(request);
    const vendorId = getVendorId(request);
    const staffId = getPathParam(request, 'staffId');

    this.logger.info({
      event: 'getvendorstaff_start',
      userId,
      vendorId,
      staffId,
    });

    try {
      await this.requireVendorAction(request, vendorId, VENDOR_CAPABILITY.STAFF_VIEW);
      const item = await this.repository.getStaff(vendorId, staffId);
      if (!item) {
        throw new NotFoundError('Staff member not found');
      }

      this.logger.info({
        event: 'getvendorstaff_success',
        userId,
        vendorId,
        staffId,
      });

      return StaffMapper.toDomain(item);
    } catch (error: any) {
      this.logger.error({
        event: 'getvendorstaff_failed',
        userId,
        vendorId,
        staffId,
        error: error.message,
      });
      throw error;
    }
  }
  async getStaffByUserId(userId: string): Promise<Omit<StaffMembershipItem, 'PK' | 'SK'>> {
    const memberships = await this.repository.listMembershipsByUserId(userId.trim());
    const membership = memberships.find((item) => item.status === 'ACTIVE') ?? memberships[0];
    if (!membership) {
      throw new NotFoundError('Staff member not found');
    }
    const { PK: _pk, SK: _sk, ...staff } = membership;
    return staff;
  }

  async updatevendorstaff(request: LambdaRequest): Promise<Staff> {
    const userId = getAuthenticatedUserId(request);
    const vendorId = getVendorId(request);
    const staffId = getPathParam(request, 'staffId');
    const body = request.body as UpdateStaffRequest;

    this.logger.info({
      event: 'updatevendorstaff_start',
      userId,
      vendorId,
      staffId,
    });

    try {
      await this.requireVendorAction(request, vendorId, VENDOR_CAPABILITY.STAFF_MANAGE);
      const existing = await this.repository.getStaff(vendorId, staffId);
      if (!existing) {
        throw new NotFoundError('Staff member not found');
      }

      const updates: UpdateStaffRequest = {
        ...body,
        ...(body.name !== undefined ? { name: body.name.trim() } : {}),
      };
      const updated = StaffMapper.applyUpdate(existing, updates);

      try {
        await this.repository.updateStaff(updated);
      } catch (err) {
        if (err instanceof ConditionalWriteConflictError) {
          throw new ConflictError('Staff update conflict');
        }
        throw err;
      }

      this.logger.info({
        event: 'updatevendorstaff_success',
        userId,
        vendorId,
        staffId,
      });

      return StaffMapper.toDomain(updated);
    } catch (error: any) {
      this.logger.error({
        event: 'updatevendorstaff_failed',
        userId,
        vendorId,
        staffId,
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Phase 8.4 G-10: reactivates an INACTIVE staff member on the same record, keeping
   * the phone lock and history. Crews are never restored; the manager re-adds the
   * person to crews explicitly. Idempotent for an already ACTIVE member.
   */
  async reactivatevendorstaff(request: LambdaRequest): Promise<Staff & { crewMembershipRestored: false }> {
    const userId = getAuthenticatedUserId(request);
    const vendorId = getVendorId(request);
    const staffId = getPathParam(request, 'staffId');
    await this.requireVendorAction(request, vendorId, VENDOR_CAPABILITY.STAFF_MANAGE);
    const existing = await this.repository.getStaff(vendorId, staffId);
    if (!existing) throw new NotFoundError('Staff member not found');
    if (existing.status === 'ACTIVE') {
      return { ...StaffMapper.toDomain(existing), crewMembershipRestored: false };
    }
    let reactivated;
    try {
      reactivated = await this.repository.reactivateStaff(existing);
    } catch (err) {
      if (isConditionalWriteConflictAtIndex(err, 1)) {
        throw new BaseError('Another staff member now uses this mobile number', 409, STAFF_REACTIVATION_ERROR.PHONE_IN_USE);
      }
      if (existing.userId && isConditionalWriteConflictAtIndex(err, 3)) {
        throw new BaseError('This person is already active at another vendor', 409, STAFF_REACTIVATION_ERROR.ACTIVE_ELSEWHERE);
      }
      if (err instanceof ConditionalWriteConflictError) {
        const latest = await this.repository.getStaff(vendorId, staffId);
        if (latest?.status === 'ACTIVE') return { ...StaffMapper.toDomain(latest), crewMembershipRestored: false };
        throw new ConflictError('Staff reactivation conflict');
      }
      throw err;
    }
    if (!reactivated.userId) {
      // Provisioning completes only for ACTIVE staff, so a request dropped while inactive is re-sent.
      await publishStaffAccountProvisioningRequested({
        vendorId, staffId, phoneNumber: reactivated.phoneNumber, displayName: reactivated.name,
      }, request.context?.correlationId ?? staffId);
    }
    this.logger.info({ event: 'reactivatevendorstaff_success', userId, vendorId, staffId, crewMembershipRestored: false });
    return { ...StaffMapper.toDomain(reactivated), crewMembershipRestored: false };
  }

  async deactivatevendorstaff(request: LambdaRequest): Promise<void> {
    const userId = getAuthenticatedUserId(request);
    const vendorId = getVendorId(request);
    const staffId = getPathParam(request, 'staffId');

    this.logger.info({
      event: 'deactivatevendorstaff_start',
      userId,
      vendorId,
      staffId,
    });

    try {
      await this.requireVendorAction(request, vendorId, VENDOR_CAPABILITY.STAFF_MANAGE);
      const existing = await this.repository.getStaff(vendorId, staffId);
      if (!existing) {
        throw new NotFoundError('Staff member not found');
      }

      try {
        if (existing.status !== 'INACTIVE') {
          await this.repository.deactivateStaff(existing, await this.assertNotOnActiveCrew(vendorId, staffId));
        }
      } catch (err) {
        if (isConditionalWriteConflictAtIndex(err, 0)) {
          throw new ConflictError('The vendor workforce changed meanwhile; retry');
        }
        if (err instanceof ConditionalWriteConflictError) {
          throw new NotFoundError('Staff member not found');
        }
        throw err;
      }

      this.logger.info({
        event: 'deactivatevendorstaff_success',
        userId,
        vendorId,
        staffId,
      });
    } catch (error: any) {
      this.logger.error({
        event: 'deactivatevendorstaff_failed',
        userId,
        vendorId,
        staffId,
        error: error.message,
      });
      throw error;
    }
  }
}

export const STAFF_REACTIVATION_ERROR = {
  PHONE_IN_USE: 'STAFF_PHONE_IN_USE',
  ACTIVE_ELSEWHERE: 'STAFF_ACTIVE_ELSEWHERE',
} as const;

let service: StaffService;

export function getStaffService() {
  if (!service) {
    service = new StaffService();
  }

  return service;
}
