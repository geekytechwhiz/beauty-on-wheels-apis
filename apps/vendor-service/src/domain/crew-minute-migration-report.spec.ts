import { CapacityCommitmentDdbItem } from './capacity-commitment';
import { buildCrewMinuteMigrationReport, classifyCommitmentForMigration } from './crew-minute-migration-report';

function commitment(overrides: Partial<CapacityCommitmentDdbItem> = {}): CapacityCommitmentDdbItem {
  return {
    PK: 'VENDOR#vendor-1',
    SK: 'CAPACITY_COMMITMENT#cmt_1',
    commitmentId: 'cmt_1',
    proposalId: 'cpr_1',
    vendorId: 'vendor-1',
    communityId: 'com-1',
    scope: { offeringId: 'pkg_wash', label: 'Car wash' },
    window: {
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      dailyWindow: { startTime: '09:00', endTime: '18:00' },
      daysOfWeek: ['MONDAY'],
    },
    quantity: 12,
    rate: { amountMinor: 1000, currency: 'INR' },
    status: 'ACTIVE',
    reservedSoldQuantity: 0,
    claimedPeriodQuantity: 0,
    createdBy: 'admin-1',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    entityType: 'CapacityCommitment',
    ...overrides,
  };
}

describe('crew-minute migration report (dry run)', () => {
  it('flags active legacy rows for review and keeps the legacy quantity as-is (no ×30)', () => {
    const row = classifyCommitmentForMigration(commitment({ claimedPeriodQuantity: 3 }));

    expect(row.classification).toBe('requiresOperationalReview');
    expect(row.reasons).toEqual([
      'legacyQuantityNotConvertible',
      'noCrewsAssigned',
      'noTimezone',
      'hasSoldObligations',
    ]);
    expect(row.legacy.quantity).toBe(12);
    expect(row.legacy.dailyWindowMinutes).toBe(540);
    expect(row).not.toHaveProperty('capacityTerms');
  });

  it('reports missing offering and implicit every-day windows', () => {
    const row = classifyCommitmentForMigration(commitment({
      scope: { label: 'Legacy' } as CapacityCommitmentDdbItem['scope'],
      window: { startDate: '2026-11-01', endDate: '2026-11-30', dailyWindow: { startTime: '09:00', endTime: '12:00' } },
    }));

    expect(row.reasons).toEqual(expect.arrayContaining(['missingOfferingId', 'everyDayImplicit']));
    expect(row.legacy.daysOfWeek).toBeNull();
  });

  it('marks crew-minute and non-holding rows without review reasons', () => {
    const report = buildCrewMinuteMigrationReport(
      [
        commitment({ commitmentId: 'cmt_v2', schemaVersion: 2 } as Partial<CapacityCommitmentDdbItem>),
        commitment({ commitmentId: 'cmt_cancelled', status: 'CANCELLED' }),
        commitment({ commitmentId: 'cmt_legacy' }),
      ],
      new Date('2026-12-22T00:00:00.000Z'),
    );

    expect(report.dryRun).toBe(true);
    expect(report.totals).toEqual({ commitments: 3, crewMinute: 1, inactive: 1, requiresOperationalReview: 1 });
    expect(report.rows.find((row) => row.commitmentId === 'cmt_v2')?.reasons).toEqual([]);
  });
});
