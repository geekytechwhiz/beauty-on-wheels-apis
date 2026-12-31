/**
 * Read-state rules for one inbox.
 *
 * Every write to an inbox (new item, mark read, read-all) is conditional on `version`, so
 * they are serialised per inbox. `sequence` is issued under that condition: an item created
 * after a read-all always has a sequence above `readThroughSequence` and stays unread.
 */
export interface InboxMeta {
  sequence: number;
  unreadCount: number;
  /** Items at or below this sequence were read by a read-all. */
  readThroughSequence: number;
  readThroughAt?: string;
  version: number;
}

export interface ReadableItem {
  sequence: number;
  readAt?: string;
}

export const EMPTY_INBOX_META: InboxMeta = {
  sequence: 0,
  unreadCount: 0,
  readThroughSequence: 0,
  version: 0,
};

export function isUnread(item: ReadableItem, meta: InboxMeta): boolean {
  return !item.readAt && item.sequence > meta.readThroughSequence;
}

export function effectiveReadAt(item: ReadableItem, meta: InboxMeta): string | undefined {
  if (item.readAt) return item.readAt;
  return item.sequence <= meta.readThroughSequence ? meta.readThroughAt : undefined;
}

export function afterCreate(meta: InboxMeta): InboxMeta {
  return {
    ...meta,
    sequence: meta.sequence + 1,
    unreadCount: meta.unreadCount + 1,
    version: meta.version + 1,
  };
}

/** Undefined when the item is already read, so a repeat never decrements twice. */
export function afterMarkRead(item: ReadableItem, meta: InboxMeta): InboxMeta | undefined {
  if (!isUnread(item, meta)) return undefined;
  return { ...meta, unreadCount: Math.max(0, meta.unreadCount - 1), version: meta.version + 1 };
}

/** Undefined when there is nothing newer than the previous read-all. */
export function afterReadAll(meta: InboxMeta, now: string): InboxMeta | undefined {
  if (meta.sequence === meta.readThroughSequence) return undefined;
  return {
    ...meta,
    unreadCount: 0,
    readThroughSequence: meta.sequence,
    readThroughAt: now,
    version: meta.version + 1,
  };
}
