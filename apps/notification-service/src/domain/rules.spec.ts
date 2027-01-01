import { closuresForEvent, clockRule, NOTIFICATION_RULES, rulesForEvent, THREAD, type NotificationPlan } from './rules';
import { findTemplate, renderTemplate } from './templates';

const NOW = new Date('2027-01-05T03:00:00.000Z'); // 08:30 on 5 January in Kochi
const occurredAt = NOW.toISOString();
const visit = { visitId: 'visit-1', planId: 'plan-1', customerId: 'customer-1', vendorId: 'vendor-secret', aggregateVersion: 4, occurredAt };
const issue = {
  issueId: 'issue-1', vendorId: 'vendor-secret', visitId: 'visit-1', planId: 'plan-1', customerId: 'customer-1',
  issueType: 'accessProblem', reporterUserId: 'crew-user', reporterRole: 'crew', aggregateVersion: 1, occurredAt, blocksVisit: false,
};
const crewChanged = { ...visit, cause: 'manager', changeGroupId: 'group-1', serviceDate: '2027-01-06', previousCrewId: 'crew-a', crewId: 'crew-b' };
const activated = {
  planId: 'plan-1', customerId: 'customer-1', vendorId: 'vendor-secret', offeringId: 'o', capacityEngine: 'v2',
  checkoutAttemptId: 'a', paidBillingCycles: [1], visitCount: 4, activatedAt: occurredAt,
};
const billing = { planId: 'plan-1', customerId: 'customer-1', occurredAt, billingCycle: 2 };
const proposal = { proposalId: 'proposal-1', vendorId: 'vendor-1', aggregateVersion: 2, occurredAt, responseDeadline: '2027-01-08T12:00:00.000Z' };
const availability = { vendorId: 'vendor-1', staffId: 'staff-1', date: '2027-01-06', status: 'unavailable', aggregateVersion: 2, occurredAt };
const shortfall = {
  conflictId: 'conflict-1', capacityPoolId: 'pool', vendorId: 'vendor-1', communityId: 'c', teamId: 't', date: '2027-01-06',
  shortfallMinutes: 45, affectedVisits: 2, detectedAt: occurredAt,
};
const quality = {
  caseId: 'case-1', aggregateVersion: 1, incidentGroup: 'vehicleDamage', severity: 'critical', planId: 'plan-1', visitId: 'visit-1',
  customerId: 'customer-1', vendorId: 'vendor-1', occurredAt, origin: 'live',
};

/** What an event leads to, per rule code. */
function outcome(eventType: string, payload: object): Record<string, NotificationPlan | string | undefined> {
  return Object.fromEntries(rulesForEvent(eventType).map((rule) => [rule.ruleCode, rule.plan?.(payload, NOW)]));
}
const planOf = (eventType: string, payload: object, ruleCode: string) => outcome(eventType, payload)[ruleCode] as NotificationPlan;

describe('rule registry', () => {
  it('covers the 30 agreed rules and the switched plan, each event at most once per rule', () => {
    const expected = [
      ...Array.from({ length: 13 }, (_, index) => `C${String(index + 1).padStart(2, '0')}`),
      ...Array.from({ length: 10 }, (_, index) => `M${String(index + 1).padStart(2, '0')}`),
      ...Array.from({ length: 8 }, (_, index) => `S${String(index + 1).padStart(2, '0')}`),
    ];
    expect([...new Set(NOTIFICATION_RULES.map((rule) => rule.ruleCode))].sort()).toEqual(expected);
    const pairs = NOTIFICATION_RULES.map((rule) => `${rule.ruleCode}:${rule.eventType}`);
    expect(new Set(pairs).size).toBe(pairs.length);
  });

  it('has copy for every rule', () => {
    for (const rule of NOTIFICATION_RULES) expect(findTemplate(rule.templateCode, undefined).title).toBeTruthy();
  });

  it.each([
    ['C01', 'CustomerPlan.Activated', activated, 'customerPlan'],
    ['C02', 'CustomerPlan.Activated', activated, 'customerUpcomingWashes'],
    ['C02', 'CustomerPlan.Activated', { ...activated, capacityEngine: 'legacy', firstServiceDate: '2027-01-08' }, 'customerUpcomingWashes'],
    ['C04', 'PackageVisit.Started', visit, 'customerVisit'],
    ['C05', 'PackageVisit.Completed', { ...visit, completedAt: occurredAt }, 'customerVisitReview'],
    ['C06', 'PackageVisit.Rescheduled', { ...visit, previousServiceDate: '2027-01-06', serviceDate: '2027-01-08' }, 'customerVisit'],
    ['C07', 'PackageVisit.Cancelled', { ...visit, requestedBy: 'vendor' }, 'customerVisit'],
    ['C08', 'VisitIssue.Reported', issue, 'customerVisit'],
    ['C09', 'CustomerPlan.RenewalDue', { ...billing, cycleStartDate: '2027-01-08', payBy: '2027-01-10T18:30:00.000Z' }, 'customerPlan'],
    ['C10', 'CustomerPlan.Renewed', { ...billing, paymentId: 'payment-1' }, 'customerPlan'],
    ['C11', 'CustomerPlan.PaymentFailed', { ...billing, paymentId: 'payment-1' }, 'customerPlanPayment'],
    ['C12', 'CustomerPlan.Cancelled', { ...activated, requestedAt: occurredAt }, 'customerPlan'],
    ['C13', 'CustomerPlan.SwitchPaymentDue', { planId: 'plan-1', customerId: 'customer-1', requestedAt: occurredAt, startsOn: '2027-01-28', occurredAt }, 'customerPlan'],
    ['M01', 'CapacityProposal.Sent', proposal, 'managerProposal'],
    ['M03', 'VendorCommitmentActivated', { vendorId: 'vendor-1', commitmentId: 'commitment-1' }, 'managerCommitment'],
    ['M06', 'StaffAvailability.Changed', availability, 'managerWorkforce'],
    ['M08', 'CapacityShortfallDetected', shortfall, 'managerCapacity'],
    ['M10', 'VisitIssue.Reported', issue, 'managerIssue'],
    ['M10', 'QualityCase.Opened', quality, 'managerVisit'],
    ['S05', 'PackageVisit.CrewAssignmentChanged', crewChanged, 'crewSchedule'],
    ['S06', 'PackageVisit.CrewAssignmentChanged', crewChanged, 'crewSchedule'],
    ['S08', 'VisitIssue.Updated', { ...issue, change: 'actionRequested' }, 'crewIssue'],
  ])('%s on %s renders and opens %s', (ruleCode, eventType, payload, routeKey) => {
    const plan = planOf(eventType, payload, ruleCode);
    expect(plan.target.routeKey).toBe(routeKey);
    const rule = rulesForEvent(eventType).find((item) => item.ruleCode === ruleCode);
    const content = renderTemplate(findTemplate(plan.templateCode ?? rule?.templateCode ?? '', undefined), plan.variables);
    expect(content.body).not.toContain('{{');
    if (plan.recipient.kind === 'customer') expect(JSON.stringify([plan, content])).not.toMatch(/vendor-secret|crew-/);
  });
});

describe('when a rule stays silent', () => {
  it.each([
    ['a legacy plan has no dated washes yet', 'CustomerPlan.Activated', { ...activated, capacityEngine: 'legacy' }, { C02: 'notApplicable' }],
    ['the issue is not about reaching the car', 'VisitIssue.Reported', { ...issue, issueType: 'vehicleDamage' }, { C08: 'notApplicable' }],
    ['the manager raised the issue', 'VisitIssue.Reported', { ...issue, reporterRole: 'vendorOwner' }, { M10: 'notApplicable' }],
    ['a quality case is replayed', 'QualityCase.Opened', { ...quality, origin: 'backfill' }, { M10: 'replay' }],
    ['the renewal window has closed', 'CustomerPlan.RenewalDue', { ...billing, payBy: '2027-01-04T18:30:00.000Z' }, { C09: 'notActionable' }],
    ['the proposal has expired', 'CapacityProposal.Sent', { ...proposal, responseDeadline: '2027-01-04T12:00:00.000Z' }, { M01: 'notActionable' }],
    ['a person is available', 'StaffAvailability.Changed', { ...availability, status: 'available' }, { M06: 'notApplicable' }],
    ['the shortage is in the past', 'CapacityShortfallDetected', { ...shortfall, date: '2027-01-04' }, { M08: 'notActionable' }],
    [
      'the default crew rule gave out new work', 'PackageVisit.CrewAssignmentChanged',
      { ...crewChanged, cause: 'automatic', previousCrewId: undefined }, { S05: 'consolidated', S06: 'notApplicable' },
    ],
    ['the crew change is in the past', 'PackageVisit.CrewAssignmentChanged', { ...crewChanged, serviceDate: '2027-01-04' }, { S05: 'notActionable', S06: 'notActionable' }],
    ['an issue was only triaged', 'VisitIssue.Updated', { ...issue, change: 'triaged' }, { S08: 'notApplicable' }],
  ])('%s', (_name, eventType, payload, expected) => {
    expect(outcome(eventType, payload)).toMatchObject(expected);
  });

  it('has no rule for a weekday change, which is not a visit reschedule', () => {
    expect(rulesForEvent('CustomerPlan.ScheduleChanged')).toEqual([]);
  });
});

describe('grouping and identity', () => {
  it('tells each crew once however many visits one action moved', () => {
    const other = { ...crewChanged, visitId: 'visit-2', aggregateVersion: 9 };
    const event = 'PackageVisit.CrewAssignmentChanged';
    expect(planOf(event, other, 'S05').facts).toEqual(planOf(event, crewChanged, 'S05').facts);
    expect(planOf(event, crewChanged, 'S05').recipient).toMatchObject({ crewId: 'crew-b' });
    expect(planOf(event, crewChanged, 'S06').recipient).toMatchObject({ crewId: 'crew-a' });
  });

  it('tells a crew about a new date only when it keeps the visit', () => {
    const moved = { ...visit, previousServiceDate: '2027-01-06', serviceDate: '2027-01-08', previousCrewId: 'crew-a' };
    expect(outcome('PackageVisit.Rescheduled', { ...moved, crewId: 'crew-a' }).S05).toMatchObject({ recipient: { crewId: 'crew-a' } });
    expect(outcome('PackageVisit.Rescheduled', { ...moved, crewId: 'crew-b' }).S05).toBe('notApplicable');
  });

  it('treats a small change of a shortage as the same shortage', () => {
    const facts = (shortfallMinutes: number) => planOf('CapacityShortfallDetected', { ...shortfall, shortfallMinutes }, 'M08').facts;
    expect(facts(50)).toEqual(facts(45));
    expect(facts(90)).not.toEqual(facts(45));
  });

  it('checks that an unavailable person has work before telling the manager', () => {
    expect(planOf('StaffAvailability.Changed', availability, 'M06').requiresWork).toEqual({ vendorId: 'vendor-1', date: '2027-01-06', staffId: 'staff-1' });
  });

  it('decides the proposal reminder from the same proposal thread', () => {
    const reminder = clockRule('M02').plan?.(proposal, NOW) as NotificationPlan;
    expect(reminder.thread).toEqual(planOf('CapacityProposal.Sent', proposal, 'M01').thread);
  });
});

describe('ending a notification', () => {
  it.each([
    ['a resolved issue', 'VisitIssue.Updated', { ...issue, change: 'resolved', aggregateVersion: 3 }, [{ key: THREAD.issue('issue-1'), order: 3 }]],
    ['an issue that still needs work', 'VisitIssue.Updated', { ...issue, change: 'assigned' }, []],
    ['an answered proposal', 'CapacityProposal.Closed', { ...proposal, outcome: 'accepted', aggregateVersion: 3 }, [{ key: THREAD.proposal('proposal-1'), order: 3 }]],
    ['a declared day', 'StaffAvailability.Changed', availability, [{ key: THREAD.availabilityRequest('staff-1', '2027-01-06'), order: NOW.getTime() }]],
    [
      'a moved wash', 'PackageVisit.Rescheduled', { ...visit, previousServiceDate: '2027-01-06' },
      [{ key: THREAD.washDay('customer-1', '2027-01-06'), order: NOW.getTime(), onlySubject: 'visit-1' }],
    ],
    ['a started wash', 'PackageVisit.Started', visit, []],
  ])('%s', (_name, eventType, payload, expected) => {
    expect(closuresForEvent(eventType, payload)).toEqual(expected);
  });
});
