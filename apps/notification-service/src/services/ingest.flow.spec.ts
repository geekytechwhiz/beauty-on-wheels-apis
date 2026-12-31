import { describeWithDynamo, notificationTable } from '../testing/notification-table.test-helper';

import { randomUUID } from 'crypto';

import { customerScope, managerScope, staffScope, type InboxScope } from '../domain/keys';
import { DependencyUnavailableError } from '../integrations/internal-http.client';
import { DispatchRepository } from '../repositories/dispatch.repository';
import { InboxRepository } from '../repositories/inbox.repository';
import { ScheduleRepository } from '../repositories/schedule.repository';
import { IngestService } from './ingest.service';
import { RecipientDirectory } from './recipient-directory.service';

const START = '2027-01-05T03:00:00.000Z';
const HOUR = 60 * 60 * 1000;

const inbox = new InboxRepository();
const dispatch = new DispatchRepository();
const schedules = new ScheduleRepository();

describeWithDynamo('events to inboxes (DynamoDB Local)', () => {
  const saved = { ...process.env };
  let now: Date;
  let ids: { customer: string; vendor: string; owner: string; visit: string; plan: string };
  let recipients: { get: jest.Mock };
  let agenda: { list: jest.Mock };
  let relayed: string[];

  const service = () =>
    new IngestService(inbox, { relayNow: async (id) => { relayed.push(id); } }, () => now, new RecipientDirectory(recipients, agenda), schedules);
  const ingest = (eventType: string, payload: object, timestamp = now.toISOString()) =>
    service().ingest({ eventId: randomUUID(), eventType, timestamp, payload });
  const items = async (scope: InboxScope) =>
    (await inbox.list(scope, {}, { limit: 50, now: now.toISOString() })).items.map(({ ruleCode, state }) => `${ruleCode} ${state}`);
  const visit = (aggregateVersion: number, over = {}) => ({
    visitId: ids.visit, planId: ids.plan, customerId: ids.customer, vendorId: ids.vendor, aggregateVersion, occurredAt: now.toISOString(), ...over,
  });
  const issue = (aggregateVersion: number, over = {}) => ({
    issueId: `issue-${ids.visit}`, vendorId: ids.vendor, visitId: ids.visit, planId: ids.plan, customerId: ids.customer,
    issueType: 'accessProblem', reporterUserId: 'user-1', reporterRole: 'crew', aggregateVersion, occurredAt: now.toISOString(), ...over,
  });

  beforeAll(() => notificationTable.create());
  afterAll(async () => { process.env = saved; await notificationTable.drop(); });
  beforeEach(() => {
    Object.assign(process.env, {
      NOTIFICATIONS_INGEST_ENABLED: 'true',
      NOTIFICATIONS_SCHEDULER_ENABLED: 'true',
      NOTIFICATIONS_SHADOW_MODE: 'false',
      NOTIFICATIONS_ENABLED_RULES: 'C01,C02,C04,C05,C06,C07,C08,C09,C10,C11,C12,M01,M02,M03,M06,M08,M10,S05,S06,S08',
    });
    now = new Date(START);
    ids = { customer: randomUUID(), vendor: randomUUID(), owner: randomUUID(), visit: randomUUID(), plan: randomUUID() };
    relayed = [];
    recipients = {
      get: jest.fn(async (vendorId: string) => ({
        vendorId,
        managerUserIds: [ids.owner],
        crews: [
          { crewId: 'crew-a', staff: [{ staffId: 'staff-1', userId: 'user-1' }, { staffId: 'staff-2', userId: 'user-2' }] },
          { crewId: 'crew-b', staff: [{ staffId: 'staff-2', userId: 'user-2' }] },
        ],
      })),
    };
    agenda = { list: jest.fn().mockResolvedValue([]) };
  });

  it('confirms a purchase with one push and lists the schedule beside it', async () => {
    const results = await ingest('CustomerPlan.Activated', {
      planId: ids.plan, customerId: ids.customer, vendorId: ids.vendor, capacityEngine: 'v2', visitCount: 4, activatedAt: START,
    });
    expect(results.map((result) => result.decision)).toEqual(['created', 'created']);
    expect(await items(customerScope(ids.customer))).toEqual(['C02 active', 'C01 active']);
    expect(relayed).toHaveLength(1);
  });

  it('replaces the started notice when the wash is complete, and drops its unsent push', async () => {
    const [started] = await ingest('PackageVisit.Started', visit(4));
    await ingest('PackageVisit.Completed', visit(5, { completedAt: START }));
    expect(await items(customerScope(ids.customer))).toEqual(['C05 active', 'C04 superseded']);
    expect(await dispatch.getOutbox((started as { notificationId: string }).notificationId)).toMatchObject({ status: 'completed', outcome: 'superseded' });
    expect((await inbox.getMeta(customerScope(ids.customer)))?.unreadCount).toBe(2);
  });

  it('does not announce a start that arrives after the completion', async () => {
    await ingest('PackageVisit.Completed', visit(5, { completedAt: START }));
    expect(await ingest('PackageVisit.Started', visit(4))).toEqual([{ decision: 'suppressed', reason: 'superseded' }]);
  });

  it('keeps one active notice when both arrive together', async () => {
    await Promise.all([ingest('PackageVisit.Completed', visit(5, { completedAt: START })), ingest('PackageVisit.Started', visit(4))]);
    const list = await items(customerScope(ids.customer));
    expect(list.filter((item) => item.endsWith(' active'))).toEqual(['C05 active']);
  });

  it('asks for help and tells the manager, then stops asking when the issue is resolved', async () => {
    await ingest('VisitIssue.Reported', issue(1, { blocksVisit: false }));
    expect(await items(customerScope(ids.customer))).toEqual(['C08 active']);
    expect(await items(managerScope(ids.owner, ids.vendor))).toEqual(['M10 active']);
    await inbox.markAllRead(managerScope(ids.owner, ids.vendor), START);
    expect(await items(managerScope(ids.owner, ids.vendor))).toEqual(['M10 active']);

    await ingest('VisitIssue.Updated', issue(2, { change: 'resolved' }));
    await ingest('VisitIssue.Updated', issue(2, { change: 'resolved' }));
    expect(await items(customerScope(ids.customer))).toEqual(['C08 resolved']);
    expect(await items(managerScope(ids.owner, ids.vendor))).toEqual(['M10 resolved']);
    expect(await items(staffScope('user-1', ids.vendor, 'staff-1'))).toContain('S08 active');
  });

  it('never asks about an issue whose resolution arrived first', async () => {
    await ingest('VisitIssue.Updated', issue(2, { change: 'resolved' }));
    expect(await ingest('VisitIssue.Reported', issue(1, { blocksVisit: false }))).toEqual([
      { decision: 'suppressed', reason: 'resolved' },
      { decision: 'suppressed', reason: 'resolved' },
    ]);
  });

  it('tells every active member of the crew that changed, and nobody else', async () => {
    const change = visit(6, { cause: 'transfer', changeGroupId: randomUUID(), serviceDate: '2027-01-06', previousCrewId: 'crew-gone', crewId: 'crew-a' });
    const results = await ingest('PackageVisit.CrewAssignmentChanged', change);
    expect(results).toEqual([
      expect.objectContaining({ decision: 'created' }),
      expect.objectContaining({ decision: 'created' }),
      { decision: 'suppressed', reason: 'noRecipient' },
    ]);
    expect(recipients.get).toHaveBeenCalledWith(ids.vendor);
    const again = await ingest('PackageVisit.CrewAssignmentChanged', { ...change, visitId: randomUUID() });
    expect(again.slice(0, 2).map((result) => result.decision)).toEqual(['duplicate', 'duplicate']);
  });

  it('continues after a failure without repeating anyone', async () => {
    const change = visit(6, { cause: 'transfer', changeGroupId: randomUUID(), serviceDate: '2027-01-06', previousCrewId: 'crew-b', crewId: 'crew-a' });
    recipients.get
      .mockImplementationOnce(recipients.get.getMockImplementation() as never)
      .mockRejectedValueOnce(new DependencyUnavailableError('Vendor recipients'));
    const event = () => ingest('PackageVisit.CrewAssignmentChanged', change);
    // The new crew is told, then the lookup for the previous crew fails.
    await expect(event()).rejects.toThrow('Vendor recipients is unavailable');
    await event();
    expect(await items(staffScope('user-1', ids.vendor, 'staff-1'))).toEqual(['S05 active']);
    expect((await items(staffScope('user-2', ids.vendor, 'staff-2'))).sort()).toEqual(['S05 active', 'S06 active']);
  });

  it('tells the manager about an unavailable person only when their crew has work that day', async () => {
    const declared = (aggregateVersion: number, status = 'unavailable') => ({
      vendorId: ids.vendor, staffId: 'staff-1', date: '2027-01-06', status, aggregateVersion, occurredAt: now.toISOString(),
    });
    expect(await ingest('StaffAvailability.Changed', declared(1))).toEqual([{ decision: 'suppressed', reason: 'notApplicable' }]);
    agenda.list.mockResolvedValue([{ visitId: 'v', crewId: 'crew-a' }]);
    await ingest('StaffAvailability.Changed', declared(2));
    expect(agenda.list).toHaveBeenLastCalledWith('2027-01-06', ids.vendor);
    expect(await items(managerScope(ids.owner, ids.vendor))).toEqual(['M06 active']);
    await ingest('StaffAvailability.Changed', declared(3, 'available'));
    expect(await items(managerScope(ids.owner, ids.vendor))).toEqual(['M06 resolved']);
  });

  it('plans one reminder a day before a proposal expires', async () => {
    const proposal = { proposalId: randomUUID(), vendorId: ids.vendor, aggregateVersion: 1, occurredAt: START, responseDeadline: '2027-01-08T12:00:00.000Z' };
    await ingest('CapacityProposal.Sent', proposal);
    await ingest('CapacityProposal.Sent', proposal);
    const intents = (await notificationTable.rows('NotificationIntent')).filter((row) => (row.payload as { proposalId: string }).proposalId === proposal.proposalId);
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({ ruleCode: 'M02', dueAt: '2027-01-07T12:00:00.000Z', status: 'pending' });
    expect(await items(managerScope(ids.owner, ids.vendor))).toEqual(['M01 active']);
  });

  it('does not notify anyone about an old event delivered again', async () => {
    expect(await ingest('PackageVisit.Started', visit(4), new Date(now.getTime() - 73 * HOUR).toISOString())).toEqual([
      { decision: 'suppressed', reason: 'replay' },
    ]);
  });

  it('writes nothing in shadow mode, not even an ending', async () => {
    await ingest('VisitIssue.Reported', issue(1, { blocksVisit: false }));
    process.env.NOTIFICATIONS_SHADOW_MODE = 'true';
    await ingest('VisitIssue.Updated', issue(2, { change: 'resolved' }));
    expect(await items(managerScope(ids.owner, ids.vendor))).toEqual(['M10 active']);
  });
});
