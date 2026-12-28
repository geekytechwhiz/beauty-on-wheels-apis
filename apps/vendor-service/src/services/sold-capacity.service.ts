import {
  BaseError,
  ConditionalWriteConflictError,
  ValidationError,
} from '@api-hub/utils';
import { createChildLogger, createLogger } from '@api-hub/observability';

import {
  CAPACITY_HOLDING_STATUSES,
  CAPACITY_RESERVATION_KIND,
  CapacityCommitmentDdbItem,
  DailyWindow,
  claimedPeriodQuantityOf,
  commitmentCoversPreferredDays,
  commitmentPeriodSupply,
  dailyWindowsOverlap,
  isHoldExpired,
  packageScopeOfferingId,
  planReservationConsumesDailySlots,
  reservationKindOf,
  visitFitsDailyWindow,
  windowServesDate,
} from '../domain/capacity-commitment';
import { isWorkforceCommitment } from '../domain/commitment-supply';
import {
  CapacityProposalsRepository,
  getCapacityProposalsRepository,
} from '../repositories/capacity-proposals.repository';
import { DayOfWeek } from '../types/api-types';

const baseLogger = createLogger({
  service: 'vendor-service',
  redactPII: true,
});

export interface ReservePlanCapacityInput {
  vendorId: string;
  communityId: string;
  offeringId: string;
  /**
   * Plan lifetime visit-slot demand (`planVisitSlotDemand`). Compared to
   * period supply (`quantity * serviceDays`), never to a single day's quantity.
   */
  demandQuantity: number;
  planId: string;
  /** Checkout payment id when creating a temporary hold. */
  paymentId?: string;
  /** ISO expiry for holds; required when kind is hold. */
  expiresAt?: string;
  /**
   * hold = unpaid checkout (default for holdPlanCapacity).
   * sold = durable reservation after payment (confirm / legacy reserve).
   */
  kind?: 'hold' | 'sold';
  /**
   * Plan visit-window clock preference. When present, the commitment daily
   * window must overlap this interval.
   */
  dailyWindow?: DailyWindow;
  /**
   * Plan preferred weekdays (full DayOfWeek names). When present, the
   * commitment must be able to serve at least one of them.
   */
  preferredDays?: DayOfWeek[];
}

export interface ReservePlanCapacityResult {
  commitmentId: string;
  quantity: number;
  reservedSoldQuantity: number;
  remainingSoldCapacity: number;
  claimedPeriodQuantity?: number;
  periodSupply?: number;
  kind: 'hold' | 'sold';
  expiresAt?: string;
}

export interface ReleasePlanCapacityInput {
  planId: string;
}

export interface ReserveVisitCapacityInput {
  vendorId: string;
  communityId: string;
  offeringId: string;
  planId: string;
  visitId: string;
  date: string;
  startTime: string;
  endTime: string;
  /** Visit slot-units for this occurrence (not plan lifetime demand). */
  demandQuantity: number;
}

export interface ReserveVisitCapacityResult {
  commitmentId: string;
  date: string;
  quantity: number;
  reservedSoldQuantity: number;
  remainingSoldCapacity: number;
}

export interface ReleaseVisitCapacityInput {
  visitId: string;
}

interface PeriodCommitmentRejection {
  commitmentId: string;
  reason:
    | 'status_not_capacity_holding'
    | 'sales_blocked'
    | 'daily_window_no_overlap'
    | 'preferred_days_not_covered'
    | 'insufficient_period_capacity';
  message: string;
}

interface PeriodCommitmentSelection {
  commitment: CapacityCommitmentDdbItem | null;
  /** Only commitments scoped to the requested community + offering. */
  rejections: PeriodCommitmentRejection[];
}

/**
 * SALES CAPACITY — PERIOD ELIGIBILITY + DATED VISIT DEBITS
 * --------------------------------------------------------
 * Units (see capacity-commitment.ts):
 * - Commitment `quantity`: slot-units **per service-window day**
 * - Plan `demandQuantity` at payment: slot-units over the **plan period**
 * - Visit `demandQuantity` at schedule: slot-units for **one occurrence**
 *
 * Lifecycle:
 * 1. holdPlanCapacity at payment initiate — claims period supply
 *    (`claimedPeriodQuantity`), writes plan pointer with consumesDailySlots=false.
 * 2. confirmPlanCapacity at payment success — converts hold→sold; no daily debit.
 * 3. reserveVisitCapacity when a visit gets a date — debits CommitmentDaySold.
 * 4. releaseVisitCapacity on cancel/reschedule-away; releasePlanCapacity on
 *    fail/cancel/expire/refund of the plan (releases period claim).
 *
 * Selection at payment: ACTIVE (etc.) commitment for vendor+community whose
 * scope.offeringId matches and `periodSupply - claimedPeriodQuantity >= demand`.
 * Selection at visit: same filters plus windowServesDate + visitFitsDailyWindow,
 * with day remaining >= visit demand.
 */
export class SoldCapacityService {
  private readonly logger = createChildLogger(baseLogger, {
    service: 'SoldCapacityService',
  });

  constructor(
    private readonly repository: CapacityProposalsRepository = getCapacityProposalsRepository(),
  ) {}

  /** Temporary checkout hold (period eligibility). Idempotent per planId. */
  async holdPlanCapacity(input: ReservePlanCapacityInput): Promise<ReservePlanCapacityResult> {
    if (!input.expiresAt?.trim()) {
      throw new ValidationError('expiresAt is required for a capacity hold');
    }
    return this.placePeriodClaim({
      ...input,
      kind: CAPACITY_RESERVATION_KIND.HOLD,
      expiresAt: input.expiresAt.trim(),
    });
  }

  /**
   * Converts a valid hold to sold, or places a sold period claim when the hold is
   * missing/expired (reacquire). Idempotent when already sold.
   */
  async confirmPlanCapacity(input: ReservePlanCapacityInput): Promise<ReservePlanCapacityResult> {
    const planId = input.planId.trim();
    const existing = await this.repository.getSoldCapacityReservation(planId);
    if (existing) {
      if (existing.vendorId !== input.vendorId.trim()) {
        throw new BaseError('Plan reservation belongs to another vendor', 409, 'CAPACITY_UNAVAILABLE');
      }
      if (reservationKindOf(existing) === CAPACITY_RESERVATION_KIND.SOLD) {
        return this.loadReservationResult(existing.vendorId, existing.commitmentId, CAPACITY_RESERVATION_KIND.SOLD);
      }
      if (!isHoldExpired(existing)) {
        try {
          await this.repository.confirmCapacityHold({
            planId,
            expectedCommitmentId: existing.commitmentId,
            expectedQuantity: existing.quantity,
          });
          return this.loadReservationResult(
            existing.vendorId,
            existing.commitmentId,
            CAPACITY_RESERVATION_KIND.SOLD,
          );
        } catch (error) {
          if (error instanceof ConditionalWriteConflictError) {
            const raced = await this.repository.getSoldCapacityReservation(planId);
            if (raced && reservationKindOf(raced) === CAPACITY_RESERVATION_KIND.SOLD) {
              return this.loadReservationResult(
                raced.vendorId,
                raced.commitmentId,
                CAPACITY_RESERVATION_KIND.SOLD,
              );
            }
          } else {
            throw error;
          }
        }
      }
      await this.releasePlanCapacity({ planId });
    }

    return this.placePeriodClaim({
      ...input,
      kind: CAPACITY_RESERVATION_KIND.SOLD,
      expiresAt: undefined,
    });
  }

  /** Legacy entry used by older booking deploys: durable sold period claim. */
  async reservePlanCapacity(input: ReservePlanCapacityInput): Promise<ReservePlanCapacityResult> {
    return this.confirmPlanCapacity(input);
  }

  async releasePlanCapacity(input: ReleasePlanCapacityInput): Promise<void> {
    const planId = input.planId.trim();
    if (!planId) {
      throw new ValidationError('planId is required');
    }
    const reservation = await this.repository.getSoldCapacityReservation(planId);
    if (!reservation) {
      return;
    }
    try {
      await this.repository.releaseSoldCapacity({
        vendorId: reservation.vendorId,
        commitmentId: reservation.commitmentId,
        quantity: reservation.quantity,
        planId,
        consumesDailySlots: planReservationConsumesDailySlots(reservation),
      });
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        const gone = await this.repository.getSoldCapacityReservation(planId);
        if (!gone) return;
        throw new BaseError(
          'Sold capacity release conflict; reload and retry',
          409,
          'CONFLICT',
        );
      }
      throw error;
    }
  }

  /** Reserves visit slot-units against the matching commitment service day. */
  async reserveVisitCapacity(input: ReserveVisitCapacityInput): Promise<ReserveVisitCapacityResult> {
    const vendorId = input.vendorId.trim();
    const communityId = input.communityId.trim();
    const offeringId = input.offeringId.trim();
    const planId = input.planId.trim();
    const visitId = input.visitId.trim();
    const date = input.date.trim();
    const startTime = input.startTime.trim();
    const endTime = input.endTime.trim();
    const demandQuantity = input.demandQuantity;

    if (!vendorId || !communityId || !offeringId || !planId || !visitId || !date) {
      throw new ValidationError(
        'vendorId, communityId, offeringId, planId, visitId, and date are required',
      );
    }
    if (!startTime || !endTime) {
      throw new ValidationError('startTime and endTime are required');
    }
    if (!Number.isInteger(demandQuantity) || demandQuantity < 1) {
      throw new ValidationError('demandQuantity must be a positive integer');
    }

    const existing = await this.repository.getVisitSoldCapacityReservation(visitId);
    if (existing) {
      if (
        existing.date === date
        && existing.quantity === demandQuantity
        && existing.vendorId === vendorId
      ) {
        return this.loadVisitResult(existing.vendorId, existing.commitmentId, existing.date, existing.quantity);
      }
      throw new BaseError(
        'Visit already has a sold-capacity reservation for a different occurrence',
        409,
        'CAPACITY_CONFLICT',
      );
    }

    const planClaim = await this.repository.getSoldCapacityReservation(planId);
    const fulfilmentCommitmentId = planClaim
      && planClaim.vendorId === vendorId
      && reservationKindOf(planClaim) === CAPACITY_RESERVATION_KIND.SOLD
      ? planClaim.commitmentId
      : undefined;
    const { commitment, salesBlockedIds } = await this.selectCommitmentForVisit({
      vendorId,
      communityId,
      offeringId,
      date,
      startTime,
      endTime,
      demandQuantity,
      fulfilmentCommitmentId,
    });
    if (!commitment && fulfilmentCommitmentId) {
      // A paid obligation is never cancelled here; operations must resolve it.
      throw new BaseError(
        `Paid plan capacity cannot be fulfilled on ${date}: its commitment no longer serves this visit`
          + ' and no other commitment has room',
        409,
        'FULFILMENT_CONFLICT',
        [{ code: 'fulfilment_commitment', field: fulfilmentCommitmentId, message: 'paid claim commitment cannot serve this visit' }],
      );
    }
    if (!commitment) {
      throw new BaseError(
        `No accepted capacity commitment has enough remaining visit-slots for this visit`
          + ` (demand=${demandQuantity}, date=${date}, vendor=${vendorId}, community=${communityId}, offering=${offeringId})`,
        409,
        'CAPACITY_UNAVAILABLE',
        salesBlockedIds.length > 0
          ? salesBlockedIds.map((commitmentId) => ({
            code: 'sales_blocked',
            field: commitmentId,
            message: 'sales are blocked after an approved capacity reduction',
          }))
          : undefined,
      );
    }

    try {
      await this.repository.reserveVisitSoldCapacity({
        vendorId,
        commitmentId: commitment.commitmentId,
        commitmentQuantity: commitment.quantity,
        planId,
        visitId,
        date,
        quantity: demandQuantity,
        startTime,
        endTime,
      });
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        const raced = await this.repository.getVisitSoldCapacityReservation(visitId);
        if (
          raced
          && raced.date === date
          && raced.quantity === demandQuantity
          && raced.vendorId === vendorId
        ) {
          return this.loadVisitResult(raced.vendorId, raced.commitmentId, raced.date, raced.quantity);
        }
        throw new BaseError(
          'No accepted capacity commitment has enough remaining visit-slots for this visit',
          409,
          'CAPACITY_UNAVAILABLE',
        );
      }
      throw error;
    }

    return this.loadVisitResult(vendorId, commitment.commitmentId, date, demandQuantity);
  }

  async releaseVisitCapacity(input: ReleaseVisitCapacityInput): Promise<void> {
    const visitId = input.visitId.trim();
    if (!visitId) {
      throw new ValidationError('visitId is required');
    }
    const reservation = await this.repository.getVisitSoldCapacityReservation(visitId);
    if (!reservation) {
      return;
    }
    try {
      await this.repository.releaseVisitSoldCapacity({
        vendorId: reservation.vendorId,
        commitmentId: reservation.commitmentId,
        visitId,
        date: reservation.date,
        quantity: reservation.quantity,
      });
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        const gone = await this.repository.getVisitSoldCapacityReservation(visitId);
        if (!gone) return;
        throw new BaseError(
          'Visit sold capacity release conflict; reload and retry',
          409,
          'CONFLICT',
        );
      }
      throw error;
    }
  }

  private async placePeriodClaim(input: ReservePlanCapacityInput & {
    kind: 'hold' | 'sold';
  }): Promise<ReservePlanCapacityResult> {
    const vendorId = input.vendorId.trim();
    const communityId = input.communityId.trim();
    const offeringId = input.offeringId.trim();
    const planId = input.planId.trim();
    const demandQuantity = input.demandQuantity;
    if (!vendorId || !communityId || !offeringId || !planId) {
      throw new ValidationError('vendorId, communityId, offeringId, and planId are required');
    }
    if (!Number.isInteger(demandQuantity) || demandQuantity < 1) {
      throw new ValidationError('demandQuantity must be a positive integer');
    }

    const existing = await this.repository.getSoldCapacityReservation(planId);
    if (existing) {
      if (existing.vendorId !== vendorId) {
        throw new BaseError('Plan reservation belongs to another vendor', 409, 'CAPACITY_UNAVAILABLE');
      }
      if (
        input.kind === CAPACITY_RESERVATION_KIND.HOLD
        && reservationKindOf(existing) === CAPACITY_RESERVATION_KIND.HOLD
        && isHoldExpired(existing)
      ) {
        await this.releasePlanCapacity({ planId });
      } else {
        return this.loadReservationResult(
          existing.vendorId,
          existing.commitmentId,
          reservationKindOf(existing),
          existing.expiresAt,
        );
      }
    }

    const { commitment, rejections } = await this.selectCommitmentForPeriod({
      vendorId,
      communityId,
      offeringId,
      demandQuantity,
      dailyWindow: input.dailyWindow,
      preferredDays: input.preferredDays,
    });
    if (!commitment) {
      throw periodCapacityUnavailableError(
        { demandQuantity, vendorId, communityId, offeringId },
        rejections,
      );
    }

    const periodSupply = commitmentPeriodSupply(commitment);
    try {
      await this.repository.reserveSoldCapacity({
        vendorId,
        commitmentId: commitment.commitmentId,
        quantity: demandQuantity,
        commitmentQuantity: commitment.quantity,
        periodSupply,
        idempotencyKey: planId,
        planId,
        kind: input.kind,
        consumesDailySlots: false,
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        ...(input.paymentId?.trim() ? { paymentId: input.paymentId.trim() } : {}),
      });
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        const raced = await this.repository.getSoldCapacityReservation(planId);
        if (raced) {
          return this.loadReservationResult(
            raced.vendorId,
            raced.commitmentId,
            reservationKindOf(raced),
            raced.expiresAt,
          );
        }
        throw new BaseError(
          'No accepted capacity commitment has enough remaining period visit-slots for this plan',
          409,
          'CAPACITY_UNAVAILABLE',
        );
      }
      throw error;
    }

    return this.loadReservationResult(
      vendorId,
      commitment.commitmentId,
      input.kind,
      input.expiresAt,
    );
  }

  private async loadReservationResult(
    vendorId: string,
    commitmentId: string,
    kind: 'hold' | 'sold',
    expiresAt?: string,
  ): Promise<ReservePlanCapacityResult> {
    const commitment = await this.repository.getCommitment(vendorId, commitmentId);
    if (!commitment) {
      throw new BaseError('Capacity commitment not found for existing reservation', 500, 'INTERNAL_ERROR');
    }
    return {
      ...toResult(commitment),
      kind,
      ...(expiresAt ? { expiresAt } : {}),
    };
  }

  private async loadVisitResult(
    vendorId: string,
    commitmentId: string,
    date: string,
    quantity: number,
  ): Promise<ReserveVisitCapacityResult> {
    const commitment = await this.repository.getCommitment(vendorId, commitmentId);
    if (!commitment) {
      throw new BaseError('Capacity commitment not found after visit reserve', 500, 'INTERNAL_ERROR');
    }
    const day = await this.repository.getCommitmentDaySold(vendorId, commitmentId, date);
    const reservedSoldQuantity = day?.reservedSoldQuantity ?? quantity;
    return {
      commitmentId,
      date,
      quantity: commitment.quantity,
      reservedSoldQuantity,
      remainingSoldCapacity: commitment.quantity - reservedSoldQuantity,
    };
  }

  private async selectCommitmentForPeriod(input: {
    vendorId: string;
    communityId: string;
    offeringId: string;
    demandQuantity: number;
    dailyWindow?: DailyWindow;
    preferredDays?: DayOfWeek[];
  }): Promise<PeriodCommitmentSelection> {
    const rejections: PeriodCommitmentRejection[] = [];
    this.logger.info({
      event: 'period_capacity_selection_started',
      vendorId: input.vendorId,
      communityId: input.communityId,
      offeringId: input.offeringId,
      demandQuantity: input.demandQuantity,
      requestedDailyWindow: input.dailyWindow,
      preferredDays: input.preferredDays,
    });

    let commitments: CapacityCommitmentDdbItem[];
    try {
      commitments = countedPerVisit(await this.repository.listCommitments(input.vendorId));
    } catch (error) {
      this.logger.error({
        event: 'period_capacity_commitments_load_failed',
        vendorId: input.vendorId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    this.logger.info({
      event: 'period_capacity_commitments_loaded',
      vendorId: input.vendorId,
      commitmentCount: commitments.length,
      commitmentIds: commitments.map((item) => item.commitmentId),
    });

    for (const item of commitments) {
      this.logger.info({
        event: 'period_capacity_commitment_evaluation_started',
        commitmentId: item.commitmentId,
        status: item.status,
        communityId: item.communityId,
        scope: item.scope,
        window: item.window,
        quantity: item.quantity,
        claimedPeriodQuantity: item.claimedPeriodQuantity ?? 0,
      });

      const hasHoldingStatus = CAPACITY_HOLDING_STATUSES.includes(item.status);
      this.logger.info({
        event: 'period_capacity_status_evaluated',
        commitmentId: item.commitmentId,
        status: item.status,
        holdingStatuses: CAPACITY_HOLDING_STATUSES,
        hasHoldingStatus,
      });
      if (!hasHoldingStatus) {
        this.logger.info({
          event: 'period_capacity_commitment_rejected',
          commitmentId: item.commitmentId,
          reason: 'status_not_capacity_holding',
        });
        if (
          item.communityId === input.communityId
          && packageScopeOfferingId(item.scope) === input.offeringId
        ) {
          rejections.push({
            commitmentId: item.commitmentId,
            reason: 'status_not_capacity_holding',
            message: `status is ${item.status}, not an accepted/active status`,
          });
        }
        continue;
      }

      if (item.salesBlocked === true) {
        this.logger.info({
          event: 'period_capacity_commitment_rejected',
          commitmentId: item.commitmentId,
          reason: 'sales_blocked',
        });
        if (
          item.communityId === input.communityId
          && packageScopeOfferingId(item.scope) === input.offeringId
        ) {
          rejections.push({
            commitmentId: item.commitmentId,
            reason: 'sales_blocked',
            message: 'sales are blocked after an approved capacity reduction',
          });
        }
        continue;
      }

      const communityMatches = item.communityId === input.communityId;
      this.logger.info({
        event: 'period_capacity_community_evaluated',
        commitmentId: item.commitmentId,
        commitmentCommunityId: item.communityId,
        requestedCommunityId: input.communityId,
        communityMatches,
      });
      if (!communityMatches) {
        this.logger.info({
          event: 'period_capacity_commitment_rejected',
          commitmentId: item.commitmentId,
          reason: 'community_mismatch',
        });
        continue;
      }

      const commitmentOfferingId = packageScopeOfferingId(item.scope);
      const offeringMatches = commitmentOfferingId === input.offeringId;
      this.logger.info({
        event: 'period_capacity_offering_evaluated',
        commitmentId: item.commitmentId,
        commitmentOfferingId,
        requestedOfferingId: input.offeringId,
        offeringMatches,
        hasLegacyServiceScopeCode: Boolean(item.scope?.serviceScopeCode),
      });
      if (!offeringMatches) {
        this.logger.info({
          event: 'period_capacity_commitment_rejected',
          commitmentId: item.commitmentId,
          reason: commitmentOfferingId ? 'offering_mismatch' : 'missing_offering_scope',
        });
        continue;
      }

      const dailyWindowOverlaps = input.dailyWindow
        ? dailyWindowsOverlap(item.window.dailyWindow, input.dailyWindow)
        : true;
      this.logger.info({
        event: 'period_capacity_daily_window_evaluated',
        commitmentId: item.commitmentId,
        commitmentDailyWindow: item.window.dailyWindow,
        requestedDailyWindow: input.dailyWindow,
        dailyWindowOverlaps,
      });
      if (!dailyWindowOverlaps) {
        this.logger.info({
          event: 'period_capacity_commitment_rejected',
          commitmentId: item.commitmentId,
          reason: 'daily_window_no_overlap',
        });
        rejections.push({
          commitmentId: item.commitmentId,
          reason: 'daily_window_no_overlap',
          message: `serves ${item.window.dailyWindow.startTime}-${item.window.dailyWindow.endTime}`
            + ` but the plan visit window is ${input.dailyWindow?.startTime}-${input.dailyWindow?.endTime}`,
        });
        continue;
      }

      const coversPreferredDays = commitmentCoversPreferredDays(
        item.window,
        input.preferredDays,
      );
      this.logger.info({
        event: 'period_capacity_preferred_days_evaluated',
        commitmentId: item.commitmentId,
        commitmentDaysOfWeek: item.window.daysOfWeek,
        requestedPreferredDays: input.preferredDays,
        coversPreferredDays,
      });
      if (!coversPreferredDays) {
        this.logger.info({
          event: 'period_capacity_commitment_rejected',
          commitmentId: item.commitmentId,
          reason: 'preferred_days_not_covered',
        });
        rejections.push({
          commitmentId: item.commitmentId,
          reason: 'preferred_days_not_covered',
          message: `serves ${(item.window.daysOfWeek ?? []).join(', ')}`
            + ` but the plan visit window needs ${(input.preferredDays ?? []).join(', ')}`,
        });
        continue;
      }

      const periodSupply = commitmentPeriodSupply(item);
      const claimedPeriodQuantity = claimedPeriodQuantityOf(item);
      const remainingPeriodSupply = periodSupply - claimedPeriodQuantity;
      const hasSufficientPeriodCapacity = remainingPeriodSupply >= input.demandQuantity;
      this.logger.info({
        event: 'period_capacity_availability_evaluated',
        commitmentId: item.commitmentId,
        dailyQuantity: item.quantity,
        serviceWindow: item.window,
        periodSupply,
        claimedPeriodQuantity,
        remainingPeriodSupply,
        demandQuantity: input.demandQuantity,
        hasSufficientPeriodCapacity,
      });
      if (!hasSufficientPeriodCapacity) {
        this.logger.info({
          event: 'period_capacity_commitment_rejected',
          commitmentId: item.commitmentId,
          reason: 'insufficient_period_capacity',
        });
        rejections.push({
          commitmentId: item.commitmentId,
          reason: 'insufficient_period_capacity',
          message: `has ${Math.max(remainingPeriodSupply, 0)} of ${periodSupply} period visit-slots left`
            + ` but the plan needs ${input.demandQuantity}`,
        });
        continue;
      }

      this.logger.info({
        event: 'period_capacity_commitment_selected',
        commitmentId: item.commitmentId,
        periodSupply,
        claimedPeriodQuantity,
        remainingPeriodSupply,
        demandQuantity: input.demandQuantity,
      });
      return { commitment: item, rejections };
    }

    this.logger.warn({
      event: 'period_capacity_selection_exhausted',
      vendorId: input.vendorId,
      communityId: input.communityId,
      offeringId: input.offeringId,
      demandQuantity: input.demandQuantity,
      requestedDailyWindow: input.dailyWindow,
      preferredDays: input.preferredDays,
      evaluatedCommitmentCount: commitments.length,
      reason: 'no_commitment_satisfied_all_period_capacity_criteria',
      rejections,
    });
    return { commitment: null, rejections };
  }

  /**
   * Picks the commitment that serves a visit. A sales block stops new sales only:
   * the commitment a plan's paid (SOLD) claim already sits on keeps serving that
   * plan's visits, and is tried first so fulfilment stays on the purchased supply.
   */
  private async selectCommitmentForVisit(input: {
    vendorId: string;
    communityId: string;
    offeringId: string;
    date: string;
    startTime: string;
    endTime: string;
    demandQuantity: number;
    fulfilmentCommitmentId?: string;
  }): Promise<{ commitment: CapacityCommitmentDdbItem | null; salesBlockedIds: string[] }> {
    const listed = countedPerVisit(await this.repository.listCommitments(input.vendorId));
    const commitments = input.fulfilmentCommitmentId
      ? [
        ...listed.filter((item) => item.commitmentId === input.fulfilmentCommitmentId),
        ...listed.filter((item) => item.commitmentId !== input.fulfilmentCommitmentId),
      ]
      : listed;
    const salesBlockedIds: string[] = [];
    for (const item of commitments) {
      if (!CAPACITY_HOLDING_STATUSES.includes(item.status)) continue;
      if (item.communityId !== input.communityId) continue;
      if (packageScopeOfferingId(item.scope) !== input.offeringId) continue;
      if (item.salesBlocked === true && item.commitmentId !== input.fulfilmentCommitmentId) {
        salesBlockedIds.push(item.commitmentId);
        continue;
      }
      if (!windowServesDate(item.window, input.date)) continue;
      if (!visitFitsDailyWindow(item.window.dailyWindow, input.startTime, input.endTime)) continue;
      if (item.quantity < input.demandQuantity) continue;
      const day = await this.repository.getCommitmentDaySold(
        input.vendorId,
        item.commitmentId,
        input.date,
      );
      const reserved = day?.reservedSoldQuantity ?? 0;
      if (item.quantity - reserved >= input.demandQuantity) {
        return { commitment: item, salesBlockedIds };
      }
    }
    return { commitment: null, salesBlockedIds };
  }
}

function periodCapacityUnavailableError(
  context: { demandQuantity: number; vendorId: string; communityId: string; offeringId: string },
  rejections: PeriodCommitmentRejection[],
): BaseError {
  const scope = `(demand=${context.demandQuantity}, vendor=${context.vendorId},`
    + ` community=${context.communityId}, offering=${context.offeringId})`;
  if (rejections.length === 0) {
    return new BaseError(
      `Vendor has no accepted capacity commitment for this community and offering ${scope}`,
      409,
      'CAPACITY_UNAVAILABLE',
    );
  }
  const reasons = rejections.map((r) => `${r.commitmentId} ${r.message}`).join('; ');
  return new BaseError(
    `No accepted capacity commitment can serve this plan ${scope}: ${reasons}`,
    409,
    'CAPACITY_UNAVAILABLE',
    rejections.map((r) => ({ code: r.reason, field: r.commitmentId, message: r.message })),
  );
}

/** Workforce-based commitments are sold only through Availability inventory, never by visit count. */
function countedPerVisit(commitments: CapacityCommitmentDdbItem[]): CapacityCommitmentDdbItem[] {
  return commitments.filter((item) => !isWorkforceCommitment(item));
}

function toResult(commitment: CapacityCommitmentDdbItem) {
  const periodSupply = commitmentPeriodSupply(commitment);
  const claimed = claimedPeriodQuantityOf(commitment);
  return {
    commitmentId: commitment.commitmentId,
    quantity: commitment.quantity,
    reservedSoldQuantity: commitment.reservedSoldQuantity,
    /** Period remaining (periodSupply − claimed), not a single day's leftover. */
    remainingSoldCapacity: periodSupply - claimed,
    claimedPeriodQuantity: claimed,
    periodSupply,
  };
}

let service: SoldCapacityService;

export function getSoldCapacityService(): SoldCapacityService {
  if (!service) {
    service = new SoldCapacityService();
  }
  return service;
}
