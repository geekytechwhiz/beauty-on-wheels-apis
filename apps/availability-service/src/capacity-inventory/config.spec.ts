import { loadCapacityInventoryConfig, parseInventoryMode, parseReservationMode } from './config';

describe('capacity inventory configuration', () => {
  it('P2-T31 defaults to shadow and refuses authoritative mode in Phase 2', () => {
    expect(parseInventoryMode(undefined)).toBe('shadow');
    expect(parseInventoryMode('legacy')).toBe('legacy');
    expect(() => parseInventoryMode('authoritative')).toThrow('not permitted until Phase 3');
    expect(() => parseInventoryMode('Shadow')).toThrow('Unknown CAPACITY_INVENTORY_MODE');
  });

  it('uses a six-month horizon and validates numeric settings', () => {
    const config = loadCapacityInventoryConfig({});
    expect(config.horizonMonths).toBe(6);
    expect(config.maxFutureStartDays).toBe(7);
    expect(config.blockBoundaries).toEqual([]);
    expect(() => loadCapacityInventoryConfig({ CAPACITY_HORIZON_MONTHS: '0' })).toThrow('Invalid capacity inventory');
    expect(loadCapacityInventoryConfig({ CAPACITY_BLOCK_SEGMENT_BOUNDARIES: '15:00,12:00' }).blockBoundaries).toEqual([
      '12:00',
      '15:00',
    ]);
  });

  it('P3-T01 reservations default to disabled and nonProduction is refused outside allow-listed stages', () => {
    const defaults = loadCapacityInventoryConfig({});
    expect(defaults.reservationMode).toBe('disabled');
    expect(defaults.reservationHoldSeconds).toBe(900);
    expect(parseReservationMode('nonProduction', 'dev')).toBe('nonProduction');
    for (const stage of ['prod', 'production', 'preprod', '', 'staging']) {
      expect(() => parseReservationMode('nonProduction', stage)).toThrow('not permitted on stage');
    }
    expect(() => parseReservationMode('live', 'dev')).toThrow('Unknown CAPACITY_RESERVATION_MODE');
    expect(() => parseReservationMode('authoritative', 'dev')).toThrow('Unknown CAPACITY_RESERVATION_MODE');
    expect(() => loadCapacityInventoryConfig({ CAPACITY_RESERVATION_MODE: 'nonProduction', CAPACITY_DEPLOYMENT_STAGE: 'prod' })).toThrow();
  });
});
