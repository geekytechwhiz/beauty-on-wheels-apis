import { createHash } from 'node:crypto';

import {
  isSupportedCommitmentTimezone,
  VendorCommitmentSupplySchema,
  type VendorCommitmentEventPayload,
  type VendorCommitmentSupply,
} from '@api-hub/event-platform';

/**
 * Upstream Vendor Service commitment status values. They belong to the Vendor
 * contract (not Availability's wire format), so they are compared, never re-emitted.
 */
export const VENDOR_COMMITMENT_STATUS = {
  ACTIVE: 'ACTIVE',
  CHANGE_PENDING: 'CHANGE_PENDING',
  REDUCED: 'REDUCED',
  CANCELLED: 'CANCELLED',
} as const;

const EVENT_ONLY_FIELDS = [
  'previousCommitmentVersion',
  'changeKinds',
  'changeRequestId',
  'actorId',
  'occurredAt',
] as const;

/** The supply snapshot carried by an event: the payload without event-only metadata. */
export function supplyFromEventPayload(payload: VendorCommitmentEventPayload): VendorCommitmentSupply {
  const copy: Record<string, unknown> = { ...payload };
  for (const field of EVENT_ONLY_FIELDS) delete copy[field];
  delete copy['meta'];
  return VendorCommitmentSupplySchema.parse(copy);
}

/** JSON with object keys sorted at every depth; array order is significant. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function supplyChecksum(supply: VendorCommitmentSupply): string {
  return createHash('sha256').update(canonicalJson(supply)).digest('hex');
}

export function isCancelledSupply(supply: Pick<VendorCommitmentSupply, 'status'>): boolean {
  return supply.status === VENDOR_COMMITMENT_STATUS.CANCELLED;
}

function isCivilDate(value: string): boolean {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * Checks the schema cannot express. A snapshot that fails here is never turned
 * into inventory: the event is dead-lettered and the commitment needs operator review.
 */
export function supplySemanticIssues(supply: VendorCommitmentSupply): string[] {
  const issues: string[] = [];
  if (!isSupportedCommitmentTimezone(supply.timezone)) issues.push('timezone is not a supported IANA zone');
  if (!isCivilDate(supply.effectiveFrom) || !isCivilDate(supply.effectiveTo)) {
    issues.push('effective dates must be real calendar dates');
  } else if (supply.effectiveFrom > supply.effectiveTo) {
    issues.push('effectiveFrom must not be after effectiveTo');
  }
  if (new Set(supply.crewIds).size !== supply.crewIds.length) issues.push('crewIds must be unique');
  const crews = new Set(supply.crewIds);
  const intervalSets: Array<{ label: string; intervals: ReadonlyArray<{ startTime: string; endTime: string }> }> = [
    { label: 'workingIntervals', intervals: supply.workingIntervals },
    { label: 'breakIntervals', intervals: supply.breakIntervals },
  ];
  for (const schedule of supply.crewSchedules) {
    if (!crews.has(schedule.crewId)) issues.push(`crewSchedules references unknown crew ${schedule.crewId}`);
    intervalSets.push({ label: 'crewSchedules.workingIntervals', intervals: schedule.workingIntervals ?? [] });
    intervalSets.push({ label: 'crewSchedules.breakIntervals', intervals: schedule.breakIntervals ?? [] });
  }
  for (const exception of supply.exceptions) {
    if (!isCivilDate(exception.date)) issues.push(`exception date ${exception.date} is invalid`);
    for (const crewId of exception.crewIds ?? []) {
      if (!crews.has(crewId)) issues.push(`exception references unknown crew ${crewId}`);
    }
    intervalSets.push({ label: 'exceptions.workingIntervals', intervals: exception.workingIntervals });
    intervalSets.push({ label: 'exceptions.breakIntervals', intervals: exception.breakIntervals ?? [] });
  }
  for (const set of intervalSets) {
    for (const interval of set.intervals) {
      if (interval.startTime >= interval.endTime) {
        issues.push(`${set.label} must end after it starts (overnight intervals are not supported)`);
      }
    }
  }
  if (!supply.supportedOfferingIds.includes(supply.primaryOfferingId)) {
    issues.push('supportedOfferingIds must include primaryOfferingId');
  }
  if (supply.workforce) {
    if (supply.crewIds.length !== 1 || supply.crewIds[0] !== supply.workforce.teamId) {
      issues.push('workforce supply must name its team as the only crew');
    }
    for (const member of supply.workforce.members) {
      if (member.effectiveTo !== null && member.effectiveTo < member.effectiveFrom) {
        issues.push(`membership of ${member.memberId} ends before it starts`);
      }
    }
  }
  return issues;
}
