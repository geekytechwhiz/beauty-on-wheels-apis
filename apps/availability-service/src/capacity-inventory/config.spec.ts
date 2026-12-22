import { loadCapacityInventoryConfig, parseInventoryMode } from './config';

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
});
