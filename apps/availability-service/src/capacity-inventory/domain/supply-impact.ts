import {
  OBLIGATION_COVERAGE,
  SUPPLY_ASSESSMENT_OUTCOME,
  type ObligationCoverage,
  type SupplyAssessmentOutcome,
} from './constants';
import { bucketKey, type CapacityBucket } from './capacity-bucket';
import type { PlannedBlock } from './capacity-plan';

export interface SupplyImpactDate {
  date: string;
  currentSellableMinutes: number;
  proposedSellableMinutes: number;
  reducedMinutes: number;
  heldMinutes: number;
  soldMinutes: number;
  /** Known crew-minute demand that the proposal would leave unsupplied. */
  deficitMinutes: number;
}

export interface SupplyImpactAssessment {
  outcome: SupplyAssessmentOutcome;
  obligationCoverage: ObligationCoverage;
  reducedDates: SupplyImpactDate[];
  totalReducedMinutes: number;
  totalDeficitMinutes: number;
  reasons: string[];
}

/**
 * Compares stored inventory with the inventory a proposed supply would produce.
 *
 * Phase 2 crew-minute balances do not yet include legacy slot sales, community
 * visit bookings or Vendor sold-capacity claims, so a reduction can only be
 * declared safe once those obligations are reconciled. Until then any
 * reduction is `indeterminate` and Vendor keeps using its legacy validator.
 */
export function assessSupplyImpact(input: {
  stored: readonly CapacityBucket[];
  proposed: readonly PlannedBlock[];
  obligationCoverage: ObligationCoverage;
}): SupplyImpactAssessment {
  const perDate = new Map<string, SupplyImpactDate>();
  const touch = (date: string): SupplyImpactDate => {
    let entry = perDate.get(date);
    if (!entry) {
      entry = {
        date,
        currentSellableMinutes: 0,
        proposedSellableMinutes: 0,
        reducedMinutes: 0,
        heldMinutes: 0,
        soldMinutes: 0,
        deficitMinutes: 0,
      };
      perDate.set(date, entry);
    }
    return entry;
  };

  // Members of one team can take over each other's visits, so they are compared as one group per interval.
  const groupOf = (block: { date: string; crewId: string; blockId: string; laneId?: string }) =>
    block.laneId === undefined ? bucketKey(block) : `${block.date}|${block.crewId}|${block.blockId.split('~')[0]}`;
  const groups = new Map<string, { date: string; proposed: number; stored: number; held: number; sold: number }>();
  const group = (block: Parameters<typeof groupOf>[0]) => {
    const key = groupOf(block);
    const entry = groups.get(key) ?? { date: block.date, proposed: 0, stored: 0, held: 0, sold: 0 };
    groups.set(key, entry);
    return entry;
  };
  for (const block of input.proposed) group(block).proposed += block.sellableMinutes;
  for (const bucket of input.stored) {
    const entry = group(bucket);
    entry.stored += bucket.sellableMinutes;
    entry.held += bucket.heldMinutes;
    entry.sold += bucket.soldMinutes;
  }
  for (const item of groups.values()) {
    const entry = touch(item.date);
    entry.currentSellableMinutes += item.stored;
    entry.proposedSellableMinutes += item.proposed;
    entry.reducedMinutes += Math.max(0, item.stored - item.proposed);
    entry.heldMinutes += item.held;
    entry.soldMinutes += item.sold;
    entry.deficitMinutes += Math.max(0, item.held + item.sold - item.proposed);
  }

  const reducedDates = [...perDate.values()]
    .filter((entry) => entry.reducedMinutes > 0)
    .sort((left, right) => (left.date < right.date ? -1 : 1));
  const totalReducedMinutes = reducedDates.reduce((sum, entry) => sum + entry.reducedMinutes, 0);
  const totalDeficitMinutes = [...perDate.values()].reduce((sum, entry) => sum + entry.deficitMinutes, 0);

  const reasons: string[] = [];
  let outcome: SupplyAssessmentOutcome;
  if (totalDeficitMinutes > 0) {
    outcome = SUPPLY_ASSESSMENT_OUTCOME.DEFICIT;
    reasons.push('recordedHeldOrSoldMinutesExceedProposedSupply');
  } else if (totalReducedMinutes === 0) {
    outcome = SUPPLY_ASSESSMENT_OUTCOME.NO_REDUCTION;
  } else if (input.obligationCoverage !== OBLIGATION_COVERAGE.RECONCILED) {
    outcome = SUPPLY_ASSESSMENT_OUTCOME.INDETERMINATE;
    reasons.push('legacyObligationsNotReconciled');
  } else {
    outcome = SUPPLY_ASSESSMENT_OUTCOME.REDUCTION_SAFE;
  }

  return {
    outcome,
    obligationCoverage: input.obligationCoverage,
    reducedDates,
    totalReducedMinutes,
    totalDeficitMinutes,
    reasons,
  };
}
