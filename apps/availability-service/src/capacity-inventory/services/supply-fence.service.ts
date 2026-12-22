import { randomUUID } from 'node:crypto';

import { createLogger } from '@api-hub/observability';
import { ConditionalWriteConflictError } from '@api-hub/utils';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { daysBetweenInclusive, eachDate, isCivilDateString } from '../domain/calendar';
import { CONFLICT_KIND } from '../domain/constants';
import { checksumOf, sha256 } from '../domain/manifest';
import { SUPPLY_FENCE_STATUS } from '../domain/reservation-constants';
import { CAPACITY_ERROR, capacityError } from '../domain/reservation-errors';
import type { CapacityPool } from '../domain/records';
import type { ReservationAllocation, SupplyChangeFence } from '../domain/reservation-records';
import {
  getCapacityReservationRepository,
  type CapacityReservationRepository,
} from '../repositories/capacity-reservation.repository';
import { IDEMPOTENCY_SCOPE, optionalText, requiredText } from './allocation-planning.service';
import { CapacityConflictRecorder } from './capacity-conflicts';
import { systemClock, type Clock } from './capacity-generation.service';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';

const logger = createLogger({ service: 'availability-supply-fence', redactPII: true });

const MAX_REPORTED_ALLOCATIONS = 200;

export interface FenceImpact {
  affectedAllocations: number;
  affectedCrewMinutes: number;
  affectedReservationIds: string[];
  truncated: boolean;
}

export interface FenceResult {
  fence: SupplyChangeFence;
  impact: FenceImpact;
}

/**
 * Supply-change fence: Vendor acquires it before applying a supply reduction so
 * no new hold can land while the change is assessed and applied. Every hold
 * transaction checks the pool fence fields, so the fence takes effect atomically;
 * holds already committed are reported in the impact (they own minutes the
 * change must respect). Fences expire on their own; a worker clears stuck ones.
 */
export class SupplyFenceService {
  private readonly conflicts: CapacityConflictRecorder;

  constructor(
    private readonly repository: CapacityReservationRepository = getCapacityReservationRepository(),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly clock: Clock = systemClock,
    private readonly newId: () => string = randomUUID,
  ) {
    this.conflicts = new CapacityConflictRecorder(repository);
  }

  async acquire(input: {
    capacityPoolId?: unknown;
    commitmentId?: unknown;
    expectedCommitmentVersion?: unknown;
    affectedCrewIds?: unknown;
    fromDate?: unknown;
    toDate?: unknown;
    idempotencyKey?: unknown;
    correlationId?: unknown;
  }): Promise<FenceResult> {
    const request = {
      capacityPoolId: requiredText(input.capacityPoolId, 'capacityPoolId'),
      commitmentId: requiredText(input.commitmentId, 'commitmentId'),
      expectedCommitmentVersion: input.expectedCommitmentVersion,
      affectedCrewIds: input.affectedCrewIds ?? [],
      fromDate: requiredText(input.fromDate, 'fromDate'),
      toDate: requiredText(input.toDate, 'toDate'),
    };
    if (!Number.isInteger(request.expectedCommitmentVersion) || (request.expectedCommitmentVersion as number) < 1) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'expectedCommitmentVersion must be a positive integer');
    }
    if (!Array.isArray(request.affectedCrewIds) || request.affectedCrewIds.some((crew) => typeof crew !== 'string' || !crew)) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'affectedCrewIds must be a list of crew ids');
    }
    if (!isCivilDateString(request.fromDate) || !isCivilDateString(request.toDate) || request.fromDate > request.toDate) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'fromDate and toDate must be an ordered YYYY-MM-DD range');
    }
    if (daysBetweenInclusive(request.fromDate, request.toDate) > this.config.maxQueryDays * 2) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'Fence range is too long');
    }
    const keyHash = sha256(requiredText(input.idempotencyKey, 'idempotencyKey'));
    const correlationId = optionalText(input.correlationId, 'correlationId');
    const requestChecksum = checksumOf(request);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const replay = await this.repository.getIdempotency(IDEMPOTENCY_SCOPE.SUPPLY_FENCE, keyHash);
      if (replay) {
        if (replay.requestChecksum !== requestChecksum) {
          throw capacityError(CAPACITY_ERROR.IDEMPOTENCY_CONFLICT, 'Idempotency key was used with a different fence request');
        }
        const fence = await this.repository.getFence(request.capacityPoolId, replay.resourceId);
        if (!fence) throw capacityError(CAPACITY_ERROR.RESERVATION_STATE_CONFLICT, 'Fence for idempotency key is missing');
        return { fence, impact: await this.impact(fence) };
      }
      const pool = await this.repository.getPool(request.capacityPoolId);
      if (!pool) throw capacityError(CAPACITY_ERROR.INVENTORY_NOT_READY, `Pool ${request.capacityPoolId} not found`);
      const now = this.clock.now();
      if (pool.supplyFenceId && pool.supplyFenceExpiresAt && pool.supplyFenceExpiresAt >= now.toISOString()) {
        throw capacityError(CAPACITY_ERROR.SUPPLY_CHANGE_IN_PROGRESS, 'Another supply change holds the fence for this pool', {
          fenceId: pool.supplyFenceId,
          expiresAt: pool.supplyFenceExpiresAt,
        });
      }
      const fence: SupplyChangeFence = {
        fenceId: this.newId(),
        capacityPoolId: request.capacityPoolId,
        commitmentId: request.commitmentId,
        expectedCommitmentVersion: request.expectedCommitmentVersion as number,
        affectedCrewIds: [...(request.affectedCrewIds as string[])].sort(),
        fromDate: request.fromDate,
        toDate: request.toDate,
        status: SUPPLY_FENCE_STATUS.ACTIVE,
        requestChecksum,
        ...(correlationId ? { correlationId } : {}),
        expiresAt: new Date(now.getTime() + this.config.supplyFenceSeconds * 1000).toISOString(),
        acquiredAt: now.toISOString(),
        version: 1,
      };
      const nextPool: CapacityPool = {
        ...pool,
        supplyFenceId: fence.fenceId,
        supplyFenceExpiresAt: fence.expiresAt,
        version: pool.version + 1,
        updatedAt: now.toISOString(),
      };
      try {
        await this.repository.transact([
          this.repository.poolPutAction(nextPool, pool.version),
          this.repository.fencePutAction(fence, null),
          this.repository.idempotencyPutAction({
            scope: IDEMPOTENCY_SCOPE.SUPPLY_FENCE,
            keyHash,
            requestChecksum,
            resourceId: fence.fenceId,
            createdAt: fence.acquiredAt,
          }),
        ]);
      } catch (error) {
        if (error instanceof ConditionalWriteConflictError) continue;
        throw error;
      }
      recordCapacityMetric(CAPACITY_METRIC.SUPPLY_FENCE_ACQUIRED);
      logger.info({ event: 'supply_fence_acquired', capacityPoolId: fence.capacityPoolId, fenceId: fence.fenceId, correlationId });
      return { fence, impact: await this.impact(fence) };
    }
    throw capacityError(CAPACITY_ERROR.SUPPLY_CHANGE_IN_PROGRESS, 'Pool changed concurrently; retry the fence');
  }

  async release(input: { capacityPoolId?: unknown; fenceId?: unknown; outcome?: unknown }): Promise<SupplyChangeFence> {
    const capacityPoolId = requiredText(input.capacityPoolId, 'capacityPoolId');
    const fenceId = requiredText(input.fenceId, 'fenceId');
    const outcome = input.outcome;
    if (outcome !== SUPPLY_FENCE_STATUS.APPLIED && outcome !== SUPPLY_FENCE_STATUS.ABORTED) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'outcome must be "applied" or "aborted"');
    }
    const fence = await this.repository.getFence(capacityPoolId, fenceId);
    if (!fence) throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `Fence ${fenceId} not found`);
    if (fence.status !== SUPPLY_FENCE_STATUS.ACTIVE) return fence;
    return this.close(fence, outcome);
  }

  /** Clears fences past their expiry. A fence whose change was applied closes as applied. */
  async recoverExpired(limit: number): Promise<{ closed: number }> {
    const now = this.clock.now().toISOString();
    let closed = 0;
    for (const fence of await this.repository.listExpiredFences(now, limit)) {
      if (fence.status !== SUPPLY_FENCE_STATUS.ACTIVE || fence.expiresAt > now) continue;
      const state = await this.repository.getCommitmentState(fence.commitmentId);
      const applied = (state?.appliedVersion ?? 0) >= fence.expectedCommitmentVersion;
      if (!applied) {
        recordCapacityMetric(CAPACITY_METRIC.SUPPLY_FENCE_STUCK);
        await this.conflicts.open(
          {
            capacityPoolId: fence.capacityPoolId,
            kind: CONFLICT_KIND.STUCK_SUPPLY_FENCE,
            commitmentId: fence.commitmentId,
            commitmentVersion: fence.expectedCommitmentVersion,
            details: { fenceId: fence.fenceId, expiredAt: fence.expiresAt },
          },
          now,
        );
      }
      await this.close(fence, applied ? SUPPLY_FENCE_STATUS.APPLIED : SUPPLY_FENCE_STATUS.EXPIRED);
      closed += 1;
    }
    return { closed };
  }

  private async close(fence: SupplyChangeFence, status: SupplyChangeFence['status']): Promise<SupplyChangeFence> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const now = this.clock.now().toISOString();
      const pool = await this.repository.getPool(fence.capacityPoolId);
      const current = await this.repository.getFence(fence.capacityPoolId, fence.fenceId);
      if (!current || current.status !== SUPPLY_FENCE_STATUS.ACTIVE) return current ?? fence;
      const next: SupplyChangeFence = { ...current, status, releasedAt: now, version: current.version + 1 };
      const actions = [this.repository.fencePutAction(next, current.version)];
      if (pool && pool.supplyFenceId === fence.fenceId) {
        const nextPool: CapacityPool = { ...pool, version: pool.version + 1, updatedAt: now };
        delete nextPool.supplyFenceId;
        delete nextPool.supplyFenceExpiresAt;
        actions.push(this.repository.poolPutAction(nextPool, pool.version));
      }
      try {
        await this.repository.transact(actions);
        logger.info({ event: 'supply_fence_closed', capacityPoolId: fence.capacityPoolId, fenceId: fence.fenceId, status });
        return next;
      } catch (error) {
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
      }
    }
    throw capacityError(CAPACITY_ERROR.SUPPLY_CHANGE_IN_PROGRESS, 'Pool changed concurrently; retry closing the fence');
  }

  /** Committed ownership inside the fence scope, from the owner index (bounded by the range). */
  private async impact(fence: SupplyChangeFence): Promise<FenceImpact> {
    const crews = new Set(fence.affectedCrewIds);
    const owners: ReservationAllocation[] = [];
    for (const date of eachDate(fence.fromDate, fence.toDate)) {
      const found = await this.repository.listOwners(fence.capacityPoolId, date);
      owners.push(...found.filter((owner) => crews.size === 0 || crews.has(owner.crewId)));
    }
    const reservationIds = [...new Set(owners.map((owner) => owner.reservationId))].sort();
    return {
      affectedAllocations: owners.length,
      affectedCrewMinutes: owners.reduce((sum, owner) => sum + owner.crewMinutes, 0),
      affectedReservationIds: reservationIds.slice(0, MAX_REPORTED_ALLOCATIONS),
      truncated: reservationIds.length > MAX_REPORTED_ALLOCATIONS,
    };
  }
}

let service: SupplyFenceService | undefined;

export function getSupplyFenceService(): SupplyFenceService {
  service ??= new SupplyFenceService();
  return service;
}
