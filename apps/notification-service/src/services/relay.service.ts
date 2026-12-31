import { createLogger } from '@api-hub/observability';

import { DUE_SHARD_COUNT } from '../domain/constants';
import { SqsDispatchQueue, type DispatchQueue } from '../integrations/dispatch.queue';
import { getDispatchRepository, type DispatchRepository } from '../repositories/dispatch.repository';

const logger = createLogger({ service: 'notification-relay-service', redactPII: true });

const PAGE_SIZE = 100;
const MAX_PAGES_PER_SHARD = 10;

/**
 * Moves due pushes from the table to the queue. It sends before it marks, so a crash repeats a
 * message rather than losing one; delivery is idempotent per device.
 */
export class RelayService {
  constructor(
    private readonly dispatch: DispatchRepository = getDispatchRepository(),
    private readonly queue: DispatchQueue = new SqsDispatchQueue(),
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async relayDue(): Promise<{ queued: number; oldestDueAt?: string }> {
    const now = this.clock().toISOString();
    let queued = 0;
    let oldestDueAt: string | undefined;
    for (let shard = 0; shard < DUE_SHARD_COUNT; shard += 1) {
      for (let page = 0; page < MAX_PAGES_PER_SHARD; page += 1) {
        const due = await this.dispatch.dueOutbox(shard, now, PAGE_SIZE);
        if (due.length === 0) break;
        if (!oldestDueAt || due[0].dueAt < oldestDueAt) oldestDueAt = due[0].dueAt;
        const moved = await this.queueAll(due.map((row) => row.notificationId), now);
        queued += moved;
        // Nothing moved: the index is lagging or the queue refused. The next tick continues.
        if (moved === 0 || due.length < PAGE_SIZE) break;
      }
    }
    logger.info({ event: 'relay_completed', queued, oldestDueAt });
    return { queued, oldestDueAt };
  }

  /** Avoids waiting for the next tick. A failure is only logged because the tick will retry. */
  async relayNow(notificationId: string): Promise<void> {
    try {
      await this.queueAll([notificationId], this.clock().toISOString());
    } catch (error) {
      logger.warn({
        event: 'relay_now_deferred',
        notificationId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async queueAll(notificationIds: string[], now: string): Promise<number> {
    const accepted = await this.queue.enqueue(notificationIds);
    const marked = await Promise.all(accepted.map((id) => this.dispatch.markQueued(id, now)));
    return marked.filter(Boolean).length;
  }
}
