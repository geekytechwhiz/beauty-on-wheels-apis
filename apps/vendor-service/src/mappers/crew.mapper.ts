import { createHash } from 'crypto';

import {
  Crew,
  CrewMember,
  CrewStatus,
  CreateCrewRequest,
} from '../types/api-types';
import { CrewDdbItem, StaffDdbItem } from '../types/repository.types';
import {
  CREW_ENTITY_TYPE,
  VendorKeyBuilder,
} from '../utils/constants/vendor-key-builder';

/** One per vendor by construction, so repeating the creation cannot add a second default team. */
export function defaultTeamId(vendorId: string): string {
  return `TM-${createHash('sha256').update(`defaultTeam|${vendorId}`).digest('hex').slice(0, 16).toUpperCase()}`;
}

export class CrewMapper {
  /** Every vendor starts with one team without members. */
  static defaultTeam(vendorId: string, createdAt: string): CrewDdbItem {
    const crewId = defaultTeamId(vendorId);
    return {
      PK: VendorKeyBuilder.vendorPk(vendorId),
      SK: VendorKeyBuilder.crewSk(crewId),
      crewId,
      vendorId,
      name: 'Default team',
      vanLabel: 'Not assigned',
      staffIds: [],
      members: [],
      isDefault: true,
      status: 'ACTIVE',
      revision: 1,
      createdAt,
      updatedAt: createdAt,
      entityType: CREW_ENTITY_TYPE,
    };
  }

  static toDomain(
    item: CrewDdbItem,
    staffById: Map<string, StaffDdbItem>,
  ): Crew {
    return {
      crewId: item.crewId,
      vendorId: item.vendorId,
      name: item.name,
      vanLabel: item.vanLabel,
      staffIds: item.staffIds,
      members: item.staffIds.map((staffId) => CrewMapper.toMember(staffId, staffById.get(staffId))),
      status: item.status,
      isDefault: item.isDefault === true,
      ...(item.equipmentIds ? { equipmentIds: item.equipmentIds } : {}),
      ...(item.planningVisitLimit !== undefined
        ? { planningVisitLimit: item.planningVisitLimit }
        : {}),
      revision: item.revision,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }

  static toMember(staffId: string, staff?: StaffDdbItem): CrewMember {
    if (!staff) {
      return { staffId, status: 'INACTIVE' };
    }
    return {
      staffId,
      name: staff.name,
      status: staff.status,
    };
  }

  static toDdbItem(
    request: CreateCrewRequest & { status?: CrewStatus },
    vendorId: string,
    crewId: string,
  ): CrewDdbItem {
    const timestamp = new Date().toISOString();
    return {
      PK: VendorKeyBuilder.vendorPk(vendorId),
      SK: VendorKeyBuilder.crewSk(crewId),
      crewId,
      vendorId,
      name: request.name,
      vanLabel: request.vanLabel,
      staffIds: request.staffIds,
      members: request.staffIds.map((staffId) => ({ staffId, effectiveFrom: timestamp.slice(0, 10), effectiveTo: null })),
      ...(request.equipmentIds ? { equipmentIds: request.equipmentIds } : {}),
      status: request.status ?? 'ACTIVE',
      revision: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
      entityType: CREW_ENTITY_TYPE,
    };
  }
}
