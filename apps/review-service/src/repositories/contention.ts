import { ConditionalWriteConflictError, ConflictError } from '@api-hub/utils';

const MAX_ATTEMPTS = 10;
const BASE_DELAY_MS = 15;
const MAX_DELAY_MS = 800;

/** Another writer changed a record first, or holds a transaction on it. Safe to re-read and retry. */
export function isContention(error: unknown): boolean {
  if (error instanceof ConditionalWriteConflictError) return true;
  const candidate = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> } | undefined;
  if (candidate?.name === 'TransactionConflictException') return true;
  return (
    candidate?.name === 'TransactionCanceledException' &&
    (candidate.CancellationReasons ?? []).some((reason) => reason.Code === 'TransactionConflict')
  );
}

/**
 * Runs a read-decide-write step until it commits without contention. The step must read
 * everything it decides on, so a retry sees what the other writer did.
 */
export async function withOptimisticRetry<T>(step: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await step();
    } catch (error) {
      if (!isContention(error)) throw error;
      if (attempt >= MAX_ATTEMPTS) throw new ConflictError('The record is being updated. Please retry.');
      const ceiling = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS);
      await new Promise((resolve) => setTimeout(resolve, ceiling / 2 + Math.random() * (ceiling / 2)));
    }
  }
}
