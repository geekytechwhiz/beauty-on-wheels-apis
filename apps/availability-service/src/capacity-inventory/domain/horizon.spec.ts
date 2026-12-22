import { addCalendarMonths, eachMonth, isCivilDateString } from './calendar';
import { generationRange, inventoryHorizon } from './horizon';

describe('inventory horizon', () => {
  it('P2-T25 covers six calendar months from the latest allowed start date', () => {
    expect(inventoryHorizon('2027-01-10', { horizonMonths: 6, maxFutureStartDays: 7 })).toEqual({
      from: '2027-01-10',
      to: '2027-07-16',
    });
    expect(inventoryHorizon('2027-01-10', { horizonMonths: 6, maxFutureStartDays: 0 })).toEqual({
      from: '2027-01-10',
      to: '2027-07-09',
    });
  });

  it('P2-T26 respects month-end and leap years instead of a fixed day count', () => {
    expect(addCalendarMonths('2027-08-31', 6)).toBe('2028-02-29');
    expect(addCalendarMonths('2027-08-31', 1)).toBe('2027-09-30');
    expect(inventoryHorizon('2027-08-31', { horizonMonths: 6, maxFutureStartDays: 0 }).to).toBe('2028-02-28');
  });

  it('P2-T27 extends the generation range to the previous coverage so shrunk dates are zeroed', () => {
    expect(generationRange('2027-01-10', { horizonMonths: 1, maxFutureStartDays: 0 }, '2027-03-01')).toEqual({
      from: '2027-01-10',
      to: '2027-03-01',
    });
    expect(generationRange('2027-01-10', { horizonMonths: 1, maxFutureStartDays: 0 }, undefined).to).toBe('2027-02-09');
  });

  it('enumerates months and validates civil dates', () => {
    expect(eachMonth('2027-01-30', '2027-03-01')).toEqual(['2027-01', '2027-02', '2027-03']);
    expect(isCivilDateString('2027-02-29')).toBe(false);
    expect(isCivilDateString('2028-02-29')).toBe(true);
  });
});
