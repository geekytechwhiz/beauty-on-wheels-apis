import { buildEventPayload, buildSupply } from '../testing/supply-fixtures.test-helper';
import { canonicalJson, supplyChecksum, supplyFromEventPayload, supplySemanticIssues } from './supply-snapshot';

describe('supply snapshot', () => {
  it('P2-T02 strips event-only metadata and keeps the full supply contract', () => {
    const supply = buildSupply();
    const payload = { ...buildEventPayload(supply, { changeRequestId: 'cr-1' }), meta: { correlationId: 'c-1' } };
    expect(supplyFromEventPayload(payload as never)).toEqual(supply);
  });

  it('P2-T03 checksums are independent of key order but sensitive to content', () => {
    const supply = buildSupply();
    const reordered = Object.fromEntries(Object.entries(supply).reverse()) as typeof supply;
    expect(supplyChecksum(reordered)).toBe(supplyChecksum(supply));
    expect(supplyChecksum({ ...supply, operationalBufferPercent: 11 })).not.toBe(supplyChecksum(supply));
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: undefined }] })).toBe('{"a":[2,{"d":1}],"b":1}');
  });

  it('P2-T04 rejects supply the schema cannot catch', () => {
    expect(supplySemanticIssues(buildSupply())).toEqual([]);
    const issues = supplySemanticIssues(
      buildSupply({
        timezone: 'Mars/Olympus',
        effectiveFrom: '2027-03-01',
        effectiveTo: '2027-02-01',
        crewIds: ['crew-a', 'crew-a'],
        workingIntervals: [{ startTime: '18:00', endTime: '09:00' }],
        crewSchedules: [{ crewId: 'crew-z' }],
        primaryOfferingId: 'offering-x',
      }),
    );
    expect(issues).toEqual(
      expect.arrayContaining([
        'timezone is not a supported IANA zone',
        'effectiveFrom must not be after effectiveTo',
        'crewIds must be unique',
        'crewSchedules references unknown crew crew-z',
        'workingIntervals must end after it starts (overnight intervals are not supported)',
        'supportedOfferingIds must include primaryOfferingId',
      ]),
    );
  });
});
