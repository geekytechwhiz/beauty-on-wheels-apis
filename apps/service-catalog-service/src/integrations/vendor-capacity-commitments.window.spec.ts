import { parseCapacityCommitmentFacts } from './vendor-capacity-commitments';

const payload = (window: Record<string, unknown>) => ({
  data: { commitments: [{
    commitmentId: 'cmt-1', vendorId: 'vendor-1', communityId: 'community-1', status: 'ACTIVE', quantity: 4, holdsCapacity: true,
    scope: { offeringId: 'pkg_1', label: 'Wash' },
    window: { startDate: '2027-01-01', endDate: '2027-06-30', ...window },
  }] },
});

describe('capacity commitment service window', () => {
  it('normalizes Vendor weekday names and keeps daily hours', () => {
    const [fact] = parseCapacityCommitmentFacts(payload({ daysOfWeek: ['SATURDAY', 'SUNDAY'], dailyWindow: { startTime: '06:00', endTime: '10:00' } }), ['cmt-1']);
    expect(fact.window).toMatchObject({ daysOfWeek: ['SAT', 'SUN'], dailyWindow: { startTime: '06:00', endTime: '10:00' } });
  });

  it('treats a missing or empty day list as every day', () => {
    expect(parseCapacityCommitmentFacts(payload({}), ['cmt-1'])[0].window.daysOfWeek).toBeUndefined();
    expect(parseCapacityCommitmentFacts(payload({ daysOfWeek: [] }), ['cmt-1'])[0].window.daysOfWeek).toBeUndefined();
  });

  it.each([{ daysOfWeek: ['SATURDAY', 'FUNDAY'] }, { daysOfWeek: 'SATURDAY' }, { dailyWindow: { startTime: '10:00', endTime: '06:00' } }])(
    'fails closed on unreadable supply %p',
    (window) => {
      expect(() => parseCapacityCommitmentFacts(payload(window), ['cmt-1'])).toThrow('service window');
    },
  );
});
