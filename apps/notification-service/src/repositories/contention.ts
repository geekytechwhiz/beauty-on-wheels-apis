import { ConditionalWriteConflictError, ConflictError } from '@api-hub/utils';

const MAX_ATTEMPTS = 8;
const BASE_DELAY_MS = 15;

/** Another writer changed the record first, or holds a transaction on it. Safe to re-read and retry. */
export function isContention(error: unknown): boolean {
  if (error instanceof ConditionalWriteConflictError) return true;
  const candidate = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> } | undefined;
  if (candidate?.name === 'ConditionalCheckFailedException' || candidate?.name === 'TransactionConflictException') {
    return true;
  }
  return (
    candidate?.name === 'TransactionCanceledException' &&
    (candidate.CancellationReasons ?? []).some((reason) => reason.Code === 'TransactionConflict')
  );
}

/** Runs a read-decide-write step until it commits without contention. */
export async function withOptimisticRetry<T>(step: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await step();
    } catch (error) {
      if (!isContention(error)) throw error;
      if (attempt >= MAX_ATTEMPTS) {
        throw new ConflictError('The record is being updated. Please retry.');
      }
      const ceiling = BASE_DELAY_MS * 2 ** attempt;
      await new Promise((resolve) => setTimeout(resolve, ceiling / 2 + Math.random() * (ceiling / 2)));
    }
  }
}

export function epochSeconds(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

export function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 24 * 60 * 60 * 1000).toISOString();
}
