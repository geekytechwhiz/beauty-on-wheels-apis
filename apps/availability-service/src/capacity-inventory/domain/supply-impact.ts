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
  const proposedByKey = new Map(input.proposed.map((block) => [bucketKey(block), block]));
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

  const storedKeys = new Set<string>();
  for (const bucket of input.stored) {
    storedKeys.add(bucketKey(bucket));
    const entry = touch(bucket.date);
    const proposedSellable = proposedByKey.get(bucketKey(bucket))?.sellableMinutes ?? 0;
    const demand = bucket.heldMinutes + bucket.soldMinutes;
    entry.currentSellableMinutes += bucket.sellableMinutes;
    entry.proposedSellableMinutes += proposedSellable;
    entry.reducedMinutes += Math.max(0, bucket.sellableMinutes - proposedSellable);
    entry.heldMinutes += bucket.heldMinutes;
    entry.soldMinutes += bucket.soldMinutes;
    entry.deficitMinutes += Math.max(0, demand - proposedSellable);
  }
  for (const block of input.proposed) {
    if (storedKeys.has(bucketKey(block))) continue;
    touch(block.date).proposedSellableMinutes += block.sellableMinutes;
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
