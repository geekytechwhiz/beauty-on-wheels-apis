import { describeWithDynamo, vendorTable } from '../testing/vendor-table.test-helper';

/* eslint-disable mvrx/no-direct-dynamodb -- test of a script that owns its client */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { defaultTeamId } from '../mappers/crew.mapper';
import { VendorKeyBuilder } from '../utils/constants/vendor-key-builder';
import { rollbackMigration, runMigration } from './migrate-workforce-capacity';

const AT = '2026-10-01T00:00:00.000Z';
const NOW = new Date('2026-12-26T08:00:00.000Z');

const vendor = (vendorId: string) => ({ PK: VendorKeyBuilder.vendorPk(vendorId), SK: 'PROFILE', vendorId, status: 'ACTIVE', createdAt: AT, entityType: 'Vendor' });
const person = (vendorId: string, staffId: string, status = 'ACTIVE') => ({
  PK: VendorKeyBuilder.vendorPk(vendorId), SK: VendorKeyBuilder.staffSk(staffId), vendorId, staffId, status, entityType: 'Staff',
});
const crew = (vendorId: string, crewId: string, staffIds: string[], createdAt = AT, extra: object = {}) => ({
  PK: VendorKeyBuilder.vendorPk(vendorId), SK: VendorKeyBuilder.crewSk(crewId), vendorId, crewId, name: crewId, vanLabel: 'Van', staffIds,
  status: 'ACTIVE', revision: 4, createdAt, updatedAt: createdAt, entityType: 'Crew', ...extra,
});
const commitment = (vendorId: string, commitmentId: string, communityId: string, crewIds: string[] | null) => ({
  PK: VendorKeyBuilder.vendorPk(vendorId), SK: VendorKeyBuilder.capacityCommitmentSk(commitmentId), vendorId, commitmentId, communityId,
  scope: { offeringId: 'pkg_1', label: 'Package' }, status: 'ACTIVE', quantity: 4, entityType: 'CapacityCommitment',
  window: { startDate: '2026-11-01', endDate: '2027-06-30', dailyWindow: { startTime: '06:00', endTime: '09:00' }, daysOfWeek: ['MONDAY'] },
  ...(crewIds ? {
    schemaVersion: 2, commitmentVersion: 1, capacityPoolId: `pool-${communityId}`,
    capacityTerms: {
      capacityUnit: 'crewMinute', timezone: 'Asia/Kolkata', workingDays: ['MONDAY'], workingIntervals: [{ startTime: '06:00', endTime: '09:00' }],
      breakIntervals: [], supportedOfferingIds: ['pkg_1'], operationalBufferPercent: 10, crewIds,
    },
  } : {}),
});

describeWithDynamo('migrate-workforce-capacity', () => {
  let doc: DynamoDBDocumentClient;
  let table: string;
  const run = (apply: boolean) => runMigration({ doc, table, apply, now: NOW });

  beforeAll(async () => {
    await vendorTable.create();
    table = process.env.DYNAMODB_TABLE_NAME!;
    doc = DynamoDBDocumentClient.from(new DynamoDBClient({ endpoint: process.env.AWS_ENDPOINT_URL_DYNAMODB, region: process.env.AWS_REGION }));
    await vendorTable.put(
      vendor('empty'),
      vendor('one'), person('one', 's1'), person('one', 's2'), crew('one', 'CR-1', ['s1', 's2']), commitment('one', 'cmt_1', 'c1', ['CR-1']),
      vendor('messy'), person('messy', 'm1'), person('messy', 'm2', 'INACTIVE'),
      crew('messy', 'CR-B', ['m1', 'm2'], '2026-10-05T00:00:00.000Z'), crew('messy', 'CR-A', ['m1'], '2026-10-02T00:00:00.000Z'), crew('messy', 'CR-E', []),
      commitment('messy', 'cmt_a', 'c1', ['CR-A']), commitment('messy', 'cmt_b', 'c2', ['CR-B']),
      commitment('messy', 'cmt_two', 'c3', ['CR-A', 'CR-B']), commitment('messy', 'cmt_old', 'c4', null),
    );
  });
  afterAll(async () => {
    doc.destroy();
    await vendorTable.drop();
  });

  it('reports without writing, applies once, and can be rolled back', async () => {
    const before = await vendorTable.rows();
    const dry = await run(false);
    expect(await vendorTable.rows()).toEqual(before);
    expect(dry.summary).toMatchObject({
      vendors: 3, defaultTeamsToCreate: 1, teamsToMarkDefault: 2, teamsToGetMemberPeriods: 4, commitmentsToReissue: 3, applied: 0, failed: 0,
      exceptions: { unknownOrInactiveMember: 1, teamWithoutActiveMembers: 1, commitmentWithSeveralCrews: 1, commitmentWithoutCrewTerms: 1 },
    });
    // One person in two crews that are committed to two communities at the same hours.
    expect(dry.vendors.find((plan) => plan.vendorId === 'messy')!.exceptions)
      .toEqual(expect.arrayContaining([expect.objectContaining({ code: 'existingDoubleBooking', staffIds: ['m1'] })]));
    expect(dry.vendors.find((plan) => plan.vendorId === 'one')!.reissueCandidates).toEqual([{
      commitmentId: 'cmt_1', teamId: 'CR-1', communityId: 'c1', offeringId: 'pkg_1', daysOfWeek: ['MONDAY'], startTime: '06:00', endTime: '09:00',
      effectiveFrom: '2026-11-01', effectiveTo: '2027-06-30',
    }]);

    const applied = await run(true);
    expect(applied.summary).toMatchObject({ applied: 5, failed: 0 });
    const teams = await vendorTable.rows('Crew');
    expect(teams.find((team) => team.vendorId === 'empty')).toMatchObject({ crewId: defaultTeamId('empty'), isDefault: true, members: [] });
    expect(teams.filter((team) => team.vendorId === 'messy' && team.isDefault).map((team) => team.crewId)).toEqual(['CR-E']);
    expect(teams.find((team) => team.crewId === 'CR-1')).toMatchObject({
      isDefault: true, revision: 5, members: [{ staffId: 's1', effectiveFrom: '2026-10-01', effectiveTo: null }, { staffId: 's2', effectiveFrom: '2026-10-01', effectiveTo: null }],
    });
    const commitments = await vendorTable.rows('CapacityCommitment');
    expect(commitments).toEqual(before.filter((row) => row.entityType === 'CapacityCommitment'));

    expect((await run(true)).summary).toMatchObject({ defaultTeamsToCreate: 0, teamsToMarkDefault: 0, teamsToGetMemberPeriods: 0, applied: 0 });

    // A team edited after the migration keeps its data.
    await vendorTable.put({ ...teams.find((team) => team.crewId === 'CR-B')!, name: 'Renamed', revision: 9 });
    const undone = await rollbackMigration({ doc, table, applied: applied.applied });
    expect(undone).toMatchObject({ rolledBack: 4, failed: [{ teamId: 'CR-B' }] });
    const after = await vendorTable.rows('Crew');
    expect(after.find((team) => team.vendorId === 'empty')).toBeUndefined();
    expect(after.find((team) => team.crewId === 'CR-1')).not.toHaveProperty('members');
    expect(after.find((team) => team.crewId === 'CR-B')).toMatchObject({ name: 'Renamed', revision: 9 });
  });
});
