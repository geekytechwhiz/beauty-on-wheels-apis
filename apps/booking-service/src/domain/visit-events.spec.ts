import {
  PackageVisitCancelledPayloadSchema,
  PackageVisitCrewAssignmentChangedPayloadSchema,
  PackageVisitRescheduledPayloadSchema,
  PackageVisitStartedPayloadSchema,
  VisitIssueReportedPayloadSchema,
  VisitIssueUpdatedPayloadSchema,
} from '@api-hub/event-platform';

import type { PackageVisitRecord } from '../types/package-visit.types';
import { applyOpsAction, createIssueRecord } from './vendor-issue';
import { visitLifecycleOutbox } from './visit-events';
import { issueReportedOutbox, issueUpdatedOutbox } from './visit-issue-events';

const NOW = '2027-01-05T03:00:00.000Z';

const visit: PackageVisitRecord = {
  visitId: 'visit-1',
  planId: 'plan-1',
  customerId: 'customer-1',
  vendorId: 'vendor-1',
  serviceId: 'wash',
  serviceName: 'Wash',
  sequence: 1,
  ordinal: 1,
  status: 'SCHEDULED',
  visitWindowId: 'morning',
  scheduleStartDate: '2027-01-06',
  scheduleEndDate: '2027-01-06',
  registrationNumber: 'KL07AB1234',
  parkingBay: 'B-12',
  crewAssignment: { crewId: 'crew-a', assignedAt: NOW, assignedBy: 'owner-1' },
  durationMinutes: 30,
  scheduleHistory: [],
  entitlementConsumed: false,
  version: 3,
  createdAt: NOW,
  updatedAt: NOW,
};
const after = (patch: Partial<PackageVisitRecord>): PackageVisitRecord => ({ ...visit, ...patch, version: 4 });

describe('visit lifecycle events', () => {
  const saved = process.env.BOOKING_LIFECYCLE_EVENTS_ENABLED;
  beforeEach(() => { process.env.BOOKING_LIFECYCLE_EVENTS_ENABLED = 'true'; });
  afterAll(() => {
    if (saved === undefined) delete process.env.BOOKING_LIFECYCLE_EVENTS_ENABLED;
    else process.env.BOOKING_LIFECYCLE_EVENTS_ENABLED = saved;
  });

  it('writes nothing while the switch is off', () => {
    delete process.env.BOOKING_LIFECYCLE_EVENTS_ENABLED;
    expect(visitLifecycleOutbox(visit, after({ status: 'IN_PROGRESS' }))).toEqual([]);
  });

  it('reports a start with ids only', () => {
    const [item, ...rest] = visitLifecycleOutbox(visit, after({ status: 'IN_PROGRESS' }));
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ change: 'started', eventId: 'PackageVisit.Started:visit-1:4' });
    expect(PackageVisitStartedPayloadSchema.parse(item.payload)).toMatchObject({ visitId: 'visit-1', aggregateVersion: 4 });
    expect(JSON.stringify(item)).not.toMatch(/KL07|B-12/);
  });

  it('is silent when a second crew member joins a started visit', () => {
    const started = { ...visit, status: 'IN_PROGRESS' as const };
    expect(visitLifecycleOutbox(started, { ...started, version: 4 })).toEqual([]);
  });

  it('reports a cancellation with the date and crew the visit had', () => {
    const next = after({ status: 'CANCELLED', scheduleStartDate: undefined, scheduleEndDate: undefined, crewAssignment: undefined });
    const [item] = visitLifecycleOutbox(visit, next, { cancelledBy: 'customer' });
    expect(PackageVisitCancelledPayloadSchema.parse(item.payload)).toMatchObject({
      requestedBy: 'customer', previousServiceDate: '2027-01-06', previousCrewId: 'crew-a',
    });
  });

  it('reports a move to another day and names an unchanged crew once', () => {
    const items = visitLifecycleOutbox(visit, after({ scheduleStartDate: '2027-01-08', scheduleEndDate: '2027-01-08' }));
    expect(items.map((item) => item.change)).toEqual(['rescheduled']);
    expect(PackageVisitRescheduledPayloadSchema.parse(items[0].payload)).toMatchObject({
      previousServiceDate: '2027-01-06', serviceDate: '2027-01-08', previousCrewId: 'crew-a', crewId: 'crew-a',
    });
  });

  it('reports a move and a new crew as two events in one save', () => {
    const next = after({ scheduleStartDate: '2027-01-08', crewAssignment: { crewId: 'crew-b', assignedAt: NOW, assignedBy: 'owner-1' } });
    const items = visitLifecycleOutbox(visit, next, { crewCause: 'transfer', changeGroupId: 'operation-1' });
    expect(items.map((item) => item.change)).toEqual(['rescheduled', 'crewAssignmentChanged']);
    expect(new Set(items.map((item) => item.SK)).size).toBe(2);
    expect(PackageVisitCrewAssignmentChangedPayloadSchema.parse(items[1].payload)).toMatchObject({
      cause: 'transfer', changeGroupId: 'operation-1', previousCrewId: 'crew-a', crewId: 'crew-b',
    });
  });

  it('does not call the first schedule of a visit a reschedule', () => {
    const unscheduled = { ...visit, status: 'UNSCHEDULED' as const, scheduleStartDate: undefined, crewAssignment: undefined };
    const items = visitLifecycleOutbox(unscheduled, after({}), { crewCause: 'automatic' });
    expect(items.map((item) => [item.change, (item.payload as { cause?: string }).cause])).toEqual([['crewAssignmentChanged', 'automatic']]);
  });

  it('is silent when a block or a claim changes neither date nor crew', () => {
    expect(visitLifecycleOutbox(visit, after({ status: 'BLOCKED' }))).toEqual([]);
    expect(visitLifecycleOutbox({ ...visit, status: 'BLOCKED' }, after({}))).toEqual([]);
  });

  describe('issues', () => {
    const reporter = { userId: 'crew-user', role: 'CREW' as const };
    const issue = createIssueRecord({
      issueId: 'issue-1', vendorId: 'vendor-1', visitId: 'visit-1', type: 'ACCESS_PROBLEM',
      description: 'Gate code 4411 does not work', actor: reporter, nowIso: NOW,
    });

    it('never copies what the crew wrote', () => {
      const [item] = issueReportedOutbox(issue, visit);
      expect(VisitIssueReportedPayloadSchema.parse(item.payload)).toMatchObject({
        issueType: 'accessProblem', customerId: 'customer-1', planId: 'plan-1', reporterRole: 'crew', blocksVisit: false,
      });
      expect(JSON.stringify(item)).not.toContain('4411');
      expect(item.SK.startsWith('ISSUE#')).toBe(false);
    });

    it.each([
      ['request-action', { note: 'Call the gate' }, 'actionRequested'],
      ['resolve', { outcome: 'Access restored' }, 'resolved'],
    ] as const)('reports %s to consumers', (action, input, change) => {
      const next = applyOpsAction(issue, action, input, { userId: 'admin-1', role: 'ADMIN' }, NOW).issue;
      const [item] = issueUpdatedOutbox(next, visit);
      expect(VisitIssueUpdatedPayloadSchema.parse(item.payload)).toMatchObject({ change, reporterUserId: 'crew-user', aggregateVersion: 2 });
      expect(JSON.stringify(item)).not.toMatch(/admin-1|Call the gate|Access restored/);
    });
  });
});
