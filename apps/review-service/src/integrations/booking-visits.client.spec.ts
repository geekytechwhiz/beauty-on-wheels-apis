import { visitFacts } from '../testing/fixtures';
import { BookingVisitsClient, type Invoke } from './booking-visits.client';

describe('BookingVisitsClient', () => {
  const answer = (value: unknown, functionError?: string): Invoke => async () => ({ functionError, payload: JSON.stringify(value) });
  const get = (invoke: Invoke) => new BookingVisitsClient(invoke).getVisit('plan-1', 'visit-1');
  /** Booking's own spelling. */
  const wire = (overrides: object = {}) => ({ ...visitFacts(), validationStatus: 'PENDING_REVIEW', ...overrides });
  const unavailable = { code: 'SOURCE_UNAVAILABLE', statusCode: 502 };

  beforeEach(() => { process.env.BOOKING_VISIT_SNAPSHOT_FUNCTION = 'snapshot'; });
  afterEach(() => { delete process.env.BOOKING_VISIT_SNAPSHOT_FUNCTION; });

  it('returns the visit', async () => {
    await expect(get(answer({ data: wire() }))).resolves.toMatchObject({ visitId: 'visit-1', paid: true, validationStatus: 'pendingReview' });
  });

  it('returns null only when Booking says the visit does not exist', async () => {
    await expect(get(answer({ error: { code: 'NOT_FOUND', statusCode: 404 } }))).resolves.toBeNull();
  });

  it.each([
    ['another error', answer({ error: { code: 'INTERNAL', statusCode: 500 } })],
    ['a crash', answer({ errorMessage: 'boom' }, 'Unhandled')],
    ['a broken answer', answer({ data: { visitId: 'visit-1' } })],
    ['an answer about another visit', answer({ data: wire({ visitId: 'visit-2' }) })],
    ['an unknown completion check', answer({ data: wire({ validationStatus: 'ESCALATED' }) })],
    ['a timeout', (async () => { throw new Error('timeout'); }) as Invoke],
  ])('fails closed on %s', async (_name, invoke) => {
    await expect(get(invoke)).rejects.toMatchObject(unavailable);
  });

  it('fails closed when the function is not configured', async () => {
    delete process.env.BOOKING_VISIT_SNAPSHOT_FUNCTION;
    await expect(get(answer({ data: wire() }))).rejects.toMatchObject(unavailable);
  });
});
