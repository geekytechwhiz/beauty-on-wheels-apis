import { PACKAGE_VISIT_STATUS, PackageVisitRecord } from '../types/package-visit.types';
import { VISIT_ENTITLEMENT_STATUS } from '../types/plan-checkout.types';
import { isV2Visit } from './v2-visit-rules';

/** Operational actions a client may offer for a package visit. */
export const VISIT_ACTION = {
  UNASSIGN: 'unassign',
  REASSIGN: 'reassign',
  RESCHEDULE: 'reschedule',
} as const;
export type VisitAction = (typeof VISIT_ACTION)[keyof typeof VISIT_ACTION];

/** Stable reason codes for an action that is not currently available. */
export const VISIT_ACTION_REASON = {
  VISIT_TERMINAL: 'visitTerminal',
  VISIT_NOT_SCHEDULED: 'visitNotScheduled',
  VISIT_IN_PROGRESS: 'visitInProgress',
  VISIT_BLOCKED: 'visitBlocked',
  VISIT_UNASSIGNED: 'visitUnassigned',
  PERMISSION_REQUIRED: 'permissionRequired',
  ENTITLEMENT_UNPAID: 'entitlementUnpaid',
  ENTITLEMENT_RELEASED: 'entitlementReleased',
  TRANSFER_PENDING: 'transferPending',
} as const;
export type VisitActionReason = (typeof VISIT_ACTION_REASON)[keyof typeof VISIT_ACTION_REASON];

export interface VisitActionState {
  allowed: boolean;
  reasonCode?: VisitActionReason;
}

/**
 * Advisory snapshot for UI. It is never authorization: every mutation re-reads the
 * visit, re-resolves the actor and re-applies the same rules before writing.
 */
export type VisitActionEligibility = Partial<Record<VisitAction, VisitActionState>>;

export type VisitActionActor = { kind: 'manager' };

const TERMINAL = new Set<string>([
  PACKAGE_VISIT_STATUS.COMPLETED,
  PACKAGE_VISIT_STATUS.CANCELLED,
  PACKAGE_VISIT_STATUS.MISSED,
]);

const allow: VisitActionState = { allowed: true };
const block = (reasonCode: VisitActionReason): VisitActionState => ({ allowed: false, reasonCode });

/** `null` when the visit's entitlement allows delivery; otherwise the reason it does not. */
export function entitlementBlocker(visit: Pick<PackageVisitRecord, 'capacityEngine' | 'entitlementStatus'>): VisitActionReason | null {
  if (!isV2Visit(visit)) return null;
  if (visit.entitlementStatus === VISIT_ENTITLEMENT_STATUS.PAID) return null;
  if (visit.entitlementStatus === VISIT_ENTITLEMENT_STATUS.RELEASED) return VISIT_ACTION_REASON.ENTITLEMENT_RELEASED;
  return VISIT_ACTION_REASON.ENTITLEMENT_UNPAID;
}

function managerActions(visit: PackageVisitRecord): VisitActionEligibility {
  const assigned = Boolean(visit.crewAssignment?.crewId);
  const statusBlocker = (): VisitActionReason | null => {
    if (TERMINAL.has(visit.status)) return VISIT_ACTION_REASON.VISIT_TERMINAL;
    if (visit.status === PACKAGE_VISIT_STATUS.IN_PROGRESS) return VISIT_ACTION_REASON.VISIT_IN_PROGRESS;
    if (visit.status === PACKAGE_VISIT_STATUS.BLOCKED) return VISIT_ACTION_REASON.VISIT_BLOCKED;
    if (visit.pendingTransfer) return VISIT_ACTION_REASON.TRANSFER_PENDING;
    return null;
  };
  const status = statusBlocker();
  const entitlement = entitlementBlocker(visit);
  const gate = (extra: VisitActionReason | null): VisitActionState => {
    const reason = status ?? entitlement ?? extra;
    return reason ? block(reason) : allow;
  };
  const scheduled = visit.status === PACKAGE_VISIT_STATUS.SCHEDULED;
  return {
    unassign: status ? block(status) : assigned && scheduled ? allow : block(VISIT_ACTION_REASON.VISIT_UNASSIGNED),
    reassign: gate(!scheduled ? VISIT_ACTION_REASON.VISIT_NOT_SCHEDULED : assigned ? null : VISIT_ACTION_REASON.VISIT_UNASSIGNED),
    reschedule: gate(scheduled ? null : VISIT_ACTION_REASON.VISIT_NOT_SCHEDULED),
  };
}

export function evaluateVisitActions(visit: PackageVisitRecord, _actor: VisitActionActor, _now: Date): VisitActionEligibility {
  return managerActions(visit);
}
