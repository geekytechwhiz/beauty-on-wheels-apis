import {
  awaitingSupply,
  evaluateReadiness,
  evaluateWindowSupply,
  normalizeServiceDay,
  purchasableOn,
  type SalesControlSupply,
  servedVisitWindows,
} from './sales-supply';

const supply = (overrides: Partial<SalesControlSupply> = {}): SalesControlSupply => ({
  commitmentId: 'cmt-1',
  vendorId: 'vendor-1',
  startDate: '2026-01-01',
  endDate: '2026-12-31',
  daysOfWeek: ['SAT', 'SUN'],
  dailyWindow: { startTime: '06:00', endTime: '18:00' },
  ...overrides,
});
const weekend = { visitWindowId: 'weekend', startTime: '06:00', endTime: '10:00', preferredDays: ['SAT', 'SUN'] };
const weekday = { ...weekend, visitWindowId: 'weekday', preferredDays: ['MON', 'TUE', 'WED', 'THU', 'FRI'] };
const services = [{ durationMinutes: 30 }];

describe('sales supply compatibility', () => {
  it('EG-R04 treats MON and MONDAY as the same day', () => {
    expect(normalizeServiceDay('MON')).toBe('MON');
    expect(normalizeServiceDay(' monday ')).toBe('MON');
  });

  it.each(['MOND', 'FUNDAY', '', 1, undefined])('EG-R05 does not recognise %p', (value) => {
    expect(normalizeServiceDay(value)).toBeUndefined();
  });

  it('EG-R01 accepts Saturday-only supply for a flexible weekend window and narrows to Saturday', () => {
    expect(evaluateWindowSupply(weekend, [supply({ daysOfWeek: ['SAT'] })], 30)).toEqual({ visitWindowId: 'weekend', servedDays: ['SAT'] });
  });

  it('EG-R02 rejects Saturday-only supply for a Sunday-only window', () => {
    expect(evaluateWindowSupply({ ...weekend, preferredDays: ['SUN'] }, [supply({ daysOfWeek: ['SAT'] })], 30)).toMatchObject({
      servedDays: [], mismatch: 'incompatibleServiceDays',
    });
  });

  it('EG-R03 rejects weekend supply for a weekday window', () => {
    expect(evaluateWindowSupply(weekday, [supply()], 30).mismatch).toBe('incompatibleServiceDays');
  });

  it('EG-R13 rejects hours that cannot hold one full visit', () => {
    const evening = supply({ dailyWindow: { startTime: '09:45', endTime: '18:00' } });
    expect(evaluateWindowSupply(weekend, [evening], 30).mismatch).toBe('incompatibleServiceWindow');
    expect(evaluateWindowSupply(weekend, [evening], 15).servedDays).toEqual(['SAT', 'SUN']);
  });

  it('only counts a day when the commitment serving that day also has matching hours', () => {
    const linked = [supply({ daysOfWeek: ['SAT'] }), supply({ commitmentId: 'cmt-2', daysOfWeek: ['SUN'], dailyWindow: { startTime: '15:00', endTime: '18:00' } })];
    expect(evaluateWindowSupply(weekend, linked, 30).servedDays).toEqual(['SAT']);
  });

  it('shows customers only windows and days that can be served', () => {
    expect(servedVisitWindows({ includedServices: services, visitWindows: [weekday, weekend] }, [supply({ daysOfWeek: ['SUN'] })])).toEqual([
      { ...weekend, preferredDays: ['SUN'] },
    ]);
  });

  it('leaves packages unchanged for controls saved before supply was recorded', () => {
    expect(servedVisitWindows({ includedServices: services, visitWindows: [weekday] }, undefined)).toEqual([weekday]);
  });

  it.each([
    ['packageNotPublished', { published: null, commitmentIds: ['cmt-1'], supply: [supply()] }],
    ['noVendorCommitment', { published: { includedServices: services, visitWindows: [weekend] }, commitmentIds: [], supply: undefined }],
    ['notEvaluated', { published: { includedServices: services, visitWindows: [weekend] }, commitmentIds: ['cmt-1'], supply: undefined }],
    ['commitmentEnded', { published: { includedServices: services, visitWindows: [weekend] }, commitmentIds: ['cmt-1'], supply: [supply({ endDate: '2026-05-31' })] }],
    ['incompatibleServiceDays', { published: { includedServices: services, visitWindows: [weekday] }, commitmentIds: ['cmt-1'], supply: [supply()] }],
    ['compatible', { published: { includedServices: services, visitWindows: [weekday, weekend] }, commitmentIds: ['cmt-1'], supply: [supply()] }],
  ] as const)('reports readiness %s', (status, input) => {
    expect(evaluateReadiness({ ...input, today: '2026-06-01' } as Parameters<typeof evaluateReadiness>[0]).status).toBe(status);
  });

  it('distinguishes awaiting supply from rows that predate commitment links', () => {
    expect(awaitingSupply({ capacityCommitmentIds: [] })).toBe(true);
    expect(awaitingSupply({})).toBe(false);
  });

  it('EG-P04 applies inclusive civil dates in India time', () => {
    const seasonal = { effectiveFrom: '2027-01-01', effectiveUntil: '2027-01-31' };
    expect(purchasableOn(seasonal, '2026-12-31T18:29:00.000Z')).toBe(false);
    expect(purchasableOn(seasonal, '2026-12-31T18:30:00.000Z')).toBe(true);
    expect(purchasableOn(seasonal, '2027-01-31T18:29:00.000Z')).toBe(true);
    expect(purchasableOn(seasonal, '2027-01-31T18:30:00.000Z')).toBe(false);
  });
});
