import { flags } from '../configs/env.config';
import { NotificationKeys, businessKey, customerScope, managerScope, shardOf, staffScope } from './keys';
import {
  EMPTY_INBOX_META,
  afterCreate,
  afterMarkRead,
  afterReadAll,
  effectiveReadAt,
  isUnread,
} from './inbox-state';
import { CUSTOMER_QUIET_HOURS, isQuiet, nextAllowedAt, safeTimeZone } from './quiet-hours';
import { findTemplate, renderTemplate, type NotificationTemplate } from './templates';

const NOW = '2026-12-29T09:30:00.000Z';

describe('keys', () => {
  it('keeps an id containing # inside its own partition', () => {
    expect(NotificationKeys.inboxPk(customerScope('u1#APP#partner'))).toBe(
      'USER#u1%23APP%23partner#APP#customer#SCOPE#customer',
    );
  });

  it('separates customer, manager and staff inboxes of one user', () => {
    const keys = [
      customerScope('u1'),
      managerScope('u1', 'v1'),
      managerScope('u1', 'v2'),
      staffScope('u1', 'v1', 's1'),
    ].map(NotificationKeys.inboxPk);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('never puts the raw push token in a key', () => {
    expect(NotificationKeys.tokenOwnerPk('customer', 'ExponentPushToken[abc]')).not.toContain('abc]');
  });

  it('sorts inbox items numerically', () => {
    expect(NotificationKeys.inboxItemSk(9) < NotificationKeys.inboxItemSk(10)).toBe(true);
  });

  it('does not confuse adjacent business facts', () => {
    const scope = customerScope('u1');
    expect(businessKey('R', scope, 'a', 'bc')).not.toBe(businessKey('R', scope, 'ab', 'c'));
  });

  it('assigns a stable shard in range', () => {
    const shard = shardOf('n-1', 4);
    expect(shard).toBe(shardOf('n-1', 4));
    expect(shard).toBeGreaterThanOrEqual(0);
    expect(shard).toBeLessThan(4);
  });
});

describe('inbox read state', () => {
  const two = afterCreate(afterCreate(EMPTY_INBOX_META));

  it('counts each created item once', () => {
    expect(two).toMatchObject({ sequence: 2, unreadCount: 2, version: 2 });
  });

  it('decrements once and ignores a repeated read', () => {
    const next = afterMarkRead({ sequence: 1 }, two);
    expect(next).toMatchObject({ unreadCount: 1 });
    expect(afterMarkRead({ sequence: 1, readAt: NOW }, next ?? two)).toBeUndefined();
  });

  it('does not decrement an item already covered by read-all', () => {
    const cleared = afterReadAll(two, NOW);
    expect(cleared).toMatchObject({ unreadCount: 0, readThroughSequence: 2 });
    expect(afterMarkRead({ sequence: 2 }, cleared ?? two)).toBeUndefined();
    expect(effectiveReadAt({ sequence: 2 }, cleared ?? two)).toBe(NOW);
  });

  it('keeps an item created after read-all unread', () => {
    const cleared = afterReadAll(two, NOW) ?? two;
    const later = afterCreate(cleared);
    expect(later.unreadCount).toBe(1);
    expect(isUnread({ sequence: later.sequence }, later)).toBe(true);
  });

  it('treats a repeated read-all as a no-op', () => {
    expect(afterReadAll(afterReadAll(two, NOW) ?? two, NOW)).toBeUndefined();
  });
});

describe('templates', () => {
  const template: NotificationTemplate = {
    templateCode: 't', locale: 'en-IN', version: 1, title: 'Hi', body: 'Window {{window}}', variables: ['window'],
  };

  it('renders declared variables', () => {
    expect(renderTemplate(template, { window: 'Morning' }).body).toBe('Window Morning');
  });

  it('rejects missing, blank and undeclared variables', () => {
    expect(() => renderTemplate(template)).toThrow('Missing variable window');
    expect(() => renderTemplate(template, { window: ' ' })).toThrow('Missing variable window');
    expect(() => renderTemplate(template, { window: 'x', phone: '1' })).toThrow('Unexpected variables: phone');
  });

  it('writes a date in the language of the template', () => {
    const dated = { ...template, body: 'On {{day}}', variables: ['day'] };
    expect(renderTemplate(dated, { day: { date: '2027-01-08' } }).body).toBe('On Fri 8 Jan'.replace('Fri ', 'Fri, '));
    expect(() => renderTemplate(dated, { day: { date: 'soon' } })).toThrow('Missing variable day');
  });

  it('uses a translation for any region of the language', () => {
    const malayalam = { ...template, locale: 'ml-IN' };
    expect(findTemplate('t', 'ml', [template, malayalam]).locale).toBe('ml-IN');
    expect(findTemplate('t', 'ta-IN', [template, malayalam]).locale).toBe('en-IN');
  });

  it('falls back to English when a locale has no reviewed copy', () => {
    expect(findTemplate('planActivated', 'ml-IN').locale).toBe('en-IN');
  });
});

describe('quiet hours', () => {
  const zone = 'Asia/Kolkata';

  it('covers a window that crosses midnight', () => {
    expect(isQuiet(new Date('2026-12-29T15:30:00Z'), zone, CUSTOMER_QUIET_HOURS)).toBe(true); // 21:00
    expect(isQuiet(new Date('2026-12-29T01:29:00Z'), zone, CUSTOMER_QUIET_HOURS)).toBe(true); // 06:59
    expect(isQuiet(new Date('2026-12-29T01:30:00Z'), zone, CUSTOMER_QUIET_HOURS)).toBe(false); // 07:00
  });

  it('defers to the local end of the window', () => {
    expect(nextAllowedAt(new Date('2026-12-29T18:00:30Z'), zone, CUSTOMER_QUIET_HOURS).toISOString()).toBe(
      '2026-12-30T01:30:00.000Z',
    );
  });

  it('leaves an allowed time unchanged', () => {
    const noon = new Date('2026-12-29T06:30:00Z');
    expect(nextAllowedAt(noon, zone, CUSTOMER_QUIET_HOURS)).toBe(noon);
  });

  it('ends outside quiet hours across both clock changes', () => {
    for (const start of ['2027-03-14T04:00:00Z', '2027-11-07T03:00:00Z']) {
      const next = nextAllowedAt(new Date(start), 'America/New_York', CUSTOMER_QUIET_HOURS);
      expect(isQuiet(next, 'America/New_York', CUSTOMER_QUIET_HOURS)).toBe(false);
    }
  });

  it('falls back to the pilot timezone for an unknown zone', () => {
    expect(safeTimeZone('Mars/Base')).toBe('Asia/Kolkata');
    expect(safeTimeZone(undefined)).toBe('Asia/Kolkata');
  });
});

describe('flags', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  it('are all off by default', () => {
    for (const name of Object.keys(process.env)) if (name.startsWith('NOTIFICATIONS_')) delete process.env[name];
    expect([flags.ingestEnabled, flags.shadowMode, flags.pushEnabled, flags.schedulerEnabled]).toEqual([false, false, false, false]);
    expect(flags.isRuleEnabled('C01')).toBe(false);
  });

  it('enable only the listed rules', () => {
    process.env.NOTIFICATIONS_ENABLED_RULES = 'C01, C12';
    expect(flags.isRuleEnabled('C12')).toBe(true);
    expect(flags.isRuleEnabled('C1')).toBe(false);
  });
});
