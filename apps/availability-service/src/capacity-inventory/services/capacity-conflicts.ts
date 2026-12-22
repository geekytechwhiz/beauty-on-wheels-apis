import { createHash } from 'node:crypto';

import { ConditionalWriteConflictError } from '@api-hub/utils';

import { CONFLICT_STATUS, type ConflictKind } from '../domain/constants';
import type { CapacityConflict } from '../domain/records';
import type { CapacityInventoryRepository } from '../repositories/capacity-inventory.repository';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';

export interface ConflictInput {
  capacityPoolId: string;
  kind: ConflictKind;
  date?: string;
  crewId?: string;
  blockId?: string;
  commitmentId?: string;
  commitmentVersion?: number;
  details?: Record<string, string | number | boolean>;
}

/** Same subject, same id: repeated detections update one record instead of piling up. */
export function conflictIdFor(input: ConflictInput): string {
  return createHash('sha256')
    .update(
      [input.kind, input.capacityPoolId, input.date ?? '', input.crewId ?? '', input.blockId ?? '', input.commitmentId ?? ''].join('|'),
    )
    .digest('hex')
    .slice(0, 32);
}

function unresolved(conflict: CapacityConflict | null): conflict is CapacityConflict {
  return Boolean(conflict && conflict.status !== CONFLICT_STATUS.RESOLVED);
}

export class CapacityConflictRecorder {
  constructor(private readonly repository: CapacityInventoryRepository) {}

  async open(input: ConflictInput, now: string): Promise<CapacityConflict> {
    const conflictId = conflictIdFor(input);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existing = await this.repository.getConflict(input.capacityPoolId, conflictId);
      const next: CapacityConflict = {
        conflictId,
        capacityPoolId: input.capacityPoolId,
        kind: input.kind,
        // An operator acknowledgement survives repeated detection of the same problem.
        status: unresolved(existing) ? existing.status : CONFLICT_STATUS.OPEN,
        ...(input.date ? { date: input.date } : {}),
        ...(input.crewId ? { crewId: input.crewId } : {}),
        ...(input.blockId ? { blockId: input.blockId } : {}),
        ...(input.commitmentId ? { commitmentId: input.commitmentId } : {}),
        ...(input.commitmentVersion !== undefined ? { commitmentVersion: input.commitmentVersion } : {}),
        details: input.details ?? {},
        occurrences: (existing?.occurrences ?? 0) + 1,
        detectedAt: unresolved(existing) ? existing.detectedAt : now,
        lastSeenAt: now,
        version: (existing?.version ?? 0) + 1,
      };
      try {
        await this.repository.transact([this.repository.conflictPutAction(next, existing ? existing.version : null)]);
        if (!unresolved(existing)) recordCapacityMetric(CAPACITY_METRIC.CONFLICT);
        return next;
      } catch (error) {
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
      }
    }
    throw new Error(`Could not record capacity conflict ${conflictId}`);
  }

  async resolve(capacityPoolId: string, input: Omit<ConflictInput, 'capacityPoolId'>, now: string): Promise<void> {
    const conflictId = conflictIdFor({ ...input, capacityPoolId });
    await this.resolveById(capacityPoolId, conflictId, now);
  }

  async resolveById(capacityPoolId: string, conflictId: string, now: string, resolution?: string): Promise<CapacityConflict | null> {
    const existing = await this.repository.getConflict(capacityPoolId, conflictId);
    if (!unresolved(existing)) return existing;
    const next: CapacityConflict = {
      ...existing,
      status: CONFLICT_STATUS.RESOLVED,
      resolvedAt: now,
      ...(resolution ? { details: { ...existing.details, resolution } } : {}),
      version: existing.version + 1,
    };
    try {
      await this.repository.transact([this.repository.conflictPutAction(next, existing.version)]);
      return next;
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
      return this.repository.getConflict(capacityPoolId, conflictId);
    }
  }

  /** Operator has seen the conflict; it stays listed (and blocking) until the cause is resolved. */
  async acknowledge(capacityPoolId: string, conflictId: string, acknowledgedBy: string, now: string): Promise<CapacityConflict | null> {
    const existing = await this.repository.getConflict(capacityPoolId, conflictId);
    if (!existing || existing.status !== CONFLICT_STATUS.OPEN) return existing;
    const next: CapacityConflict = {
      ...existing,
      status: CONFLICT_STATUS.ACKNOWLEDGED,
      details: { ...existing.details, acknowledgedBy, acknowledgedAt: now },
      version: existing.version + 1,
    };
    try {
      await this.repository.transact([this.repository.conflictPutAction(next, existing.version)]);
      return next;
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
      return this.repository.getConflict(capacityPoolId, conflictId);
    }
  }
}
