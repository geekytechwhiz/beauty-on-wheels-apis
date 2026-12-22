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
        status: CONFLICT_STATUS.OPEN,
        ...(input.date ? { date: input.date } : {}),
        ...(input.crewId ? { crewId: input.crewId } : {}),
        ...(input.blockId ? { blockId: input.blockId } : {}),
        ...(input.commitmentId ? { commitmentId: input.commitmentId } : {}),
        ...(input.commitmentVersion !== undefined ? { commitmentVersion: input.commitmentVersion } : {}),
        details: input.details ?? {},
        occurrences: (existing?.occurrences ?? 0) + 1,
        detectedAt: existing && existing.status === CONFLICT_STATUS.OPEN ? existing.detectedAt : now,
        lastSeenAt: now,
        version: (existing?.version ?? 0) + 1,
      };
      try {
        await this.repository.transact([this.repository.conflictPutAction(next, existing ? existing.version : null)]);
        if (!existing || existing.status !== CONFLICT_STATUS.OPEN) recordCapacityMetric(CAPACITY_METRIC.CONFLICT);
        return next;
      } catch (error) {
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
      }
    }
    throw new Error(`Could not record capacity conflict ${conflictId}`);
  }

  async resolve(capacityPoolId: string, input: Omit<ConflictInput, 'capacityPoolId'>, now: string): Promise<void> {
    const conflictId = conflictIdFor({ ...input, capacityPoolId });
    const existing = await this.repository.getConflict(capacityPoolId, conflictId);
    if (!existing || existing.status !== CONFLICT_STATUS.OPEN) return;
    try {
      await this.repository.transact([
        this.repository.conflictPutAction(
          { ...existing, status: CONFLICT_STATUS.RESOLVED, resolvedAt: now, version: existing.version + 1 },
          existing.version,
        ),
      ]);
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
    }
  }
}
