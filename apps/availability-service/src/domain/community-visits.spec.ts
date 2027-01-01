import { bookableBlock } from './community-visits';

describe('community visit scheduling', () => {
  it('blocks cancelled, past, cutoff, and over-capacity reservations', () => {
    const base = {
      status: 'scheduled' as const,
      startAt: '2026-10-26T00:30:00.000Z',
      endAt: '2026-10-26T03:30:00.000Z',
      bookingCutoffMinutes: 60,
      capacity: 2,
      bookedCount: 1,
      heldCount: 1,
      covered: true,
      vendorActive: true,
      now: new Date('2026-10-25T12:00:00.000Z'),
    };
    expect(bookableBlock(base)).toBe('capacity');
    expect(bookableBlock({ ...base, heldCount: 0, bookedCount: 0, now: new Date('2026-10-25T23:30:00.000Z') })).toBe('cutoff');
    expect(bookableBlock({ ...base, heldCount: 0, status: 'cancelled' })).toBe('cancelled');
    expect(bookableBlock({ ...base, heldCount: 0, now: new Date('2026-10-26T04:00:00.000Z') })).toBe('past');
    expect(bookableBlock({ ...base, heldCount: 0, covered: false })).toBe('coverage');
  });
});
