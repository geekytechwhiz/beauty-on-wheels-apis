import type { StaffDdbItem, VendorDdbItem } from '../types/repository.types';
import { getCrewRepository, type CrewRepository } from '../repositories/crew.repository';
import { getStaffRepository, type StaffRepository } from '../repositories/staff.repository';
import { getVendorsRepository, type VendorsRepository } from '../repositories/vendors.repository';

export interface NotificationRecipients {
  vendorId: string;
  /** Application user ids of the people who manage this vendor. */
  managerUserIds: string[];
  /** Active members with a linked account, per active crew. */
  crews: Array<{ crewId: string; staff: Array<{ staffId: string; userId: string }> }>;
}

/** Who to tell about a vendor's work. Ids only: no names, phone numbers or email addresses. */
export class NotificationRecipientsService {
  constructor(
    private readonly vendors: Pick<VendorsRepository, 'getVendorById'> = getVendorsRepository(),
    private readonly crews: Pick<CrewRepository, 'listAllCrews'> = getCrewRepository(),
    private readonly staff: Pick<StaffRepository, 'listAllStaff'> = getStaffRepository(),
  ) {}

  /** A vendor that is not active has no recipients. */
  async get(vendorId: string): Promise<NotificationRecipients> {
    const vendor: VendorDdbItem | null = await this.vendors.getVendorById(vendorId);
    if (vendor?.status !== 'ACTIVE') return { vendorId, managerUserIds: [], crews: [] };
    const [crews, staff] = await Promise.all([this.crews.listAllCrews(vendorId), this.staff.listAllStaff(vendorId)]);
    const reachable = new Map(
      staff
        .filter((member): member is StaffDdbItem & { userId: string } => member.status === 'ACTIVE' && Boolean(member.userId))
        .map((member) => [member.staffId, member.userId]),
    );
    return {
      vendorId,
      managerUserIds: vendor.ownerUserId ? [vendor.ownerUserId] : [],
      crews: crews
        .filter((crew) => crew.vendorId === vendorId && crew.status === 'ACTIVE')
        .map((crew) => ({
          crewId: crew.crewId,
          staff: (crew.staffIds ?? []).flatMap((staffId) => {
            const userId = reachable.get(staffId);
            return userId ? [{ staffId, userId }] : [];
          }),
        })),
    };
  }
}

let service: NotificationRecipientsService | undefined;

export function getNotificationRecipientsService(): NotificationRecipientsService {
  service ??= new NotificationRecipientsService();
  return service;
}
