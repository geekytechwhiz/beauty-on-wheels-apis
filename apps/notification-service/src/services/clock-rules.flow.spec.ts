import { describeWithDynamo, notificationTable } from '../testing/notification-table.test-helper';

import { randomUUID } from 'crypto';

import { dailySchedules, DAILY_SCHEDULES, dueRuns } from '../domain/schedule';
import { zonedInstant } from '../domain/civil-time';
import { customerScope, managerScope, staffScope, type InboxScope } from '../domain/keys';
import type { AgendaVisit, StaffDay } from '../integrations/internal-lambda.client';
import { InboxRepository } from '../repositories/inbox.repository';
import { ScheduleRepository } from '../repositories/schedule.repository';
import { ClockRulesService } from './clock-rules.service';
import { IngestService } from './ingest.service';
import { RecipientDirectory } from './recipient-directory.service';

const TODAY = '2027-01-05';
const TOMORROW = '2027-01-06';
const local = (clock: string, date = TODAY) => zonedInstant(date, clock);

describe('daily schedule', () => {
  const due = (now: Date) => dueRuns(DAILY_SCHEDULES, now).map((run) => `${run.ruleCode} ${run.date}`);

  it('converts Kochi wall-clock time', () => {
    expect(local('19:00').toISOString()).toBe('2027-01-05T13:30:00.000Z');
    expect(local('00:15').toISOString()).toBe('2027-01-04T18:45:00.000Z');
  });

  it.each([
    ['15:59', []],
    ['16:00', [`S01 ${TOMORROW}`]],
    ['18:00', [`S02 ${TOMORROW}`]],
    ['18:30', [`S02 ${TOMORROW}`, `M07 ${TOMORROW}`, `M09 ${TOMORROW}`]],
    ['05:30', [`S07 ${TODAY}`, `M05 ${TODAY}`, `S04 ${TODAY}`]],
    ['12:00', []],
  ])('at %s', (clock, expected) => {
    expect(due(local(clock))).toEqual(expected);
  });

  it('takes valid overrides and reports the rest', () => {
    const { schedules, rejected } = dailySchedules('C03=18:15, M05=25:00, C99=10:00');
    expect(schedules.find((item) => item.ruleCode === 'C03')?.at).toBe('18:15');
    expect(schedules.find((item) => item.ruleCode === 'M05')?.at).toBe('05:30');
    expect(rejected).toEqual(['M05=25:00', 'C99=10:00']);
  });
});

describeWithDynamo('clock rules (DynamoDB Local)', () => {
  const saved = { ...process.env };
  const inbox = new InboxRepository();
  const schedules = new ScheduleRepository();
  let now: Date;
  let vendor: string;
  let customer: string;
  let day: string;
  let visits: AgendaVisit[];
  let staff: StaffDay[];
  let agenda: { list: jest.Mock };
  let availability: { list: jest.Mock };
  let recipients: { get: jest.Mock };
  let year = 2030;

  const visit = (over: Partial<AgendaVisit> = {}): AgendaVisit => ({
    visitId: randomUUID(), planId: 'plan', customerId: customer, vendorId: vendor, communityId: 'community-1', crewId: 'crew-a',
    requiredWorkers: 1, windowId: 'morning', windowStart: '08:00', timezone: 'Asia/Kolkata', ...over,
  });
  const ingest = () => new IngestService(inbox, { relayNow: async () => undefined }, () => now, new RecipientDirectory(recipients, agenda), schedules);
  const tick = () => new ClockRulesService(schedules, ingest(), agenda, availability, () => now).tick();
  const texts = async (scope: InboxScope) =>
    (await inbox.list(scope, {}, { limit: 50, now: now.toISOString() })).items.map(({ ruleCode, state, body }) => ({ ruleCode, state, body }));
  const manager = () => managerScope('owner', vendor);
  const member = (id: string) => staffScope(`user-${id}`, vendor, id);
  const enable = (rules: string) => { process.env.NOTIFICATIONS_ENABLED_RULES = rules; };
  const at = (clock: string, date = day) => { now = zonedInstant(date, clock); };
  const nextDay = () => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

  beforeAll(() => notificationTable.create());
  afterAll(async () => { process.env = saved; await notificationTable.drop(); });
  beforeEach(() => {
    // Runs are kept per rule and date, so every test has its own date.
    year += 1;
    day = `${year}-03-10`;
    Object.assign(process.env, { NOTIFICATIONS_INGEST_ENABLED: 'true', NOTIFICATIONS_SHADOW_MODE: 'false', NOTIFICATIONS_SCHEDULE: '' });
    vendor = randomUUID();
    customer = randomUUID();
    visits = [];
    staff = [
      { staffId: 'staff-1', status: 'notConfirmed', crewIds: ['crew-a'] },
      { staffId: 'staff-2', status: 'available', crewIds: ['crew-a', 'crew-b'] },
      { staffId: 'staff-3', status: 'notConfirmed', crewIds: ['crew-idle'] },
      { staffId: 'staff-4', status: 'unavailable', crewIds: ['crew-a'] },
    ];
    agenda = { list: jest.fn(async () => visits) };
    availability = { list: jest.fn(async () => staff) };
    recipients = {
      get: jest.fn(async (vendorId: string) => ({
        vendorId,
        managerUserIds: ['owner'],
        crews: ['crew-a', 'crew-b', 'crew-idle'].map((crewId) => ({
          crewId,
          staff: staff.filter((item) => item.crewIds.includes(crewId)).map(({ staffId }) => ({ staffId, userId: `user-${staffId}` })),
        })),
      })),
    };
  });

  it('reminds a customer once for all cars, and not again on the next tick', async () => {
    enable('C03');
    const single = randomUUID();
    visits = [visit(), visit(), visit({ customerId: single, windowId: 'night' })];
    at('19:00');
    expect(await tick()).toEqual({ created: 2, failed: 0 });
    at('19:05');
    expect(await tick()).toEqual({ created: 0, failed: 0 });
    expect(await texts(customerScope(customer))).toEqual([
      { ruleCode: 'C03', state: 'active', body: '2 washes are scheduled for tomorrow. Please make sure we can reach your cars.' },
    ]);
    expect((await texts(customerScope(single)))[0].body).toBe("Your car is scheduled for a wash during tomorrow's Night window.");
    expect(agenda.list).toHaveBeenCalledTimes(1);
    expect(agenda.list).toHaveBeenCalledWith(nextDay());
  });

  it('ends the reminder when its only wash moves, but not when another wash remains', async () => {
    enable('C03,C06');
    const both = randomUUID();
    const alone = visit();
    const first = visit({ customerId: both });
    visits = [alone, first, visit({ customerId: both })];
    at('19:00');
    await tick();
    at('19:30');
    for (const moved of [alone, first]) {
      await ingest().ingest({
        eventId: randomUUID(), eventType: 'PackageVisit.Rescheduled', timestamp: now.toISOString(),
        payload: {
          visitId: moved.visitId, planId: 'plan', customerId: moved.customerId, vendorId: vendor, aggregateVersion: 3,
          occurredAt: now.toISOString(), previousServiceDate: nextDay(), serviceDate: `${year}-03-20`,
        },
      });
    }
    const states = async (id: string) => (await texts(customerScope(id))).map(({ ruleCode, state }) => `${ruleCode} ${state}`);
    expect(await states(customer)).toEqual(['C06 active', 'C03 resolved']);
    expect(await states(both)).toEqual(['C06 active', 'C03 active']);
  });

  it('sends the manager one summary, one notice per short crew and one for unassigned washes', async () => {
    enable('M04,M07,M09');
    visits = [
      visit({ requiredWorkers: 3 }), visit({ requiredWorkers: 3 }), visit({ crewId: 'crew-b', windowId: 'night', communityId: 'community-2' }),
      visit({ crewId: undefined, windowId: undefined }),
    ];
    at('19:00');
    await tick();
    const received = await texts(manager());
    expect(received.map((item) => item.ruleCode).sort()).toEqual(['M04', 'M07', 'M09']);
    expect(received.find((item) => item.ruleCode === 'M04')?.body).toBe(
      'Washes: 4 (Morning 2, Night 1, Weekend 0). Communities: 2. Crews: 2. Without a crew: 1. People not confirmed: 1.',
    );
    expect(received.find((item) => item.ruleCode === 'M09')?.body).toContain('still need a crew: 1.');
  });

  it('asks only people with work who have not answered, and stops when they answer', async () => {
    enable('S01,S02');
    visits = [visit()];
    at('16:00');
    expect((await tick()).created).toBe(1);
    expect((await texts(member('staff-1')))[0]).toMatchObject({ ruleCode: 'S01', state: 'active' });
    at('17:00');
    await ingest().ingest({
      eventId: randomUUID(), eventType: 'StaffAvailability.Changed', timestamp: now.toISOString(),
      payload: { vendorId: vendor, staffId: 'staff-1', date: nextDay(), status: 'available', aggregateVersion: 1, occurredAt: now.toISOString() },
    });
    staff[0].status = 'available';
    at('18:00');
    expect((await tick()).created).toBe(0);
    expect((await texts(member('staff-1')))[0]).toMatchObject({ ruleCode: 'S01', state: 'resolved' });
  });

  it("counts a person's work once across their crews and skips the unavailable", async () => {
    enable('S03,S04');
    visits = [visit(), visit(), visit({ crewId: 'crew-b' })];
    at('19:00');
    await tick();
    expect((await texts(member('staff-2')))[0].body).toContain('your crew: 3.');
    expect((await texts(member('staff-1')))[0].body).toContain('your crew: 2.');
    expect(await texts(member('staff-3'))).toEqual([]);
    expect(await texts(member('staff-4'))).toEqual([]);
  });

  it('sends the window reminder from the crews as they are half an hour before', async () => {
    enable('S07');
    visits = [visit({ crewId: undefined }), visit({ windowStart: undefined })];
    at('22:00');
    expect(await tick()).toEqual({ created: 0, failed: 0 });
    visits = [visit({ crewId: 'crew-b' })];
    at('07:29', nextDay());
    expect((await tick()).created).toBe(0);
    at('07:30', nextDay());
    expect((await tick()).created).toBe(1);
    expect((await tick()).created).toBe(0);
    expect(await texts(member('staff-2'))).toEqual([{ ruleCode: 'S07', state: 'active', body: 'Washes in your Morning window: 1.' }]);
  });

  it('drops a window reminder whose window has started', async () => {
    enable('S07');
    visits = [visit()];
    at('22:00');
    await tick();
    at('08:01', nextDay());
    expect(await tick()).toEqual({ created: 0, failed: 0 });
    const intent = (await notificationTable.rows('NotificationIntent')).find((row) => (row.payload as { vendorId: string }).vendorId === vendor);
    expect(intent).toMatchObject({ status: 'completed', outcome: 'expired' });
    expect(intent).not.toHaveProperty('GSI1PK');
  });

  it('reminds about a proposal a day before the deadline, unless it was answered', async () => {
    enable('M01,M02');
    const send = async (eventType: string, payload: object) =>
      ingest().ingest({ eventId: randomUUID(), eventType, timestamp: now.toISOString(), payload });
    const proposal = () => ({
      proposalId: randomUUID(), vendorId: vendor, aggregateVersion: 1, occurredAt: now.toISOString(), responseDeadline: local('12:00', `${year}-03-13`).toISOString(),
    });
    at('09:00');
    await send('CapacityProposal.Sent', proposal());
    const answered = proposal();
    await send('CapacityProposal.Sent', answered);
    await send('CapacityProposal.Closed', { ...answered, responseDeadline: undefined, aggregateVersion: 2, outcome: 'accepted' });
    at('12:00', `${year}-03-12`);
    expect(await tick()).toEqual({ created: 1, failed: 0 });
    expect((await texts(manager())).map(({ ruleCode, state }) => `${ruleCode} ${state}`)).toEqual(['M02 active', 'M01 resolved', 'M01 superseded']);
  });

  it('retries only what failed when one vendor cannot be read', async () => {
    enable('M04');
    const other = randomUUID();
    visits = [visit(), visit({ vendorId: other })];
    availability.list.mockRejectedValueOnce(new Error('down'));
    at('19:00');
    expect(await tick()).toEqual({ created: 1, failed: 1 });
    at('19:05');
    expect(await tick()).toEqual({ created: 1, failed: 0 });
    expect(await texts(manager())).toHaveLength(1);
    expect(await texts(managerScope('owner', other))).toHaveLength(1);
  });

  it('lets one of two overlapping ticks do the run, and skips a run that is too late', async () => {
    enable('C03');
    visits = [visit()];
    at('19:00');
    const [a, b] = await Promise.all([tick(), tick()]);
    expect(a.created + b.created).toBe(1);
    year += 1;
    day = `${year}-03-10`;
    at('21:00');
    expect(await tick()).toEqual({ created: 0, failed: 0 });
  });
});
