import {
  TEAM_CONFLICT,
  coverageIntervals,
  findOccupancyConflicts,
  findTeamChangeConflicts,
  type OverlapState,
  type OverlapTeam,
  type TeamOccupancy,
} from './team-overlap';
import { DEFAULT_WORKFORCE_SETTINGS, type TeamMember } from './workforce';
import type { DayOfWeek } from '../types/api-types';

const TODAY = '2027-01-04'; // Monday
const WEEKDAYS: DayOfWeek[] = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'];

function occupancy(id: string, overrides: Partial<TeamOccupancy> & { days?: DayOfWeek[]; from?: string; to?: string } = {}): TeamOccupancy {
  const { days = WEEKDAYS, from = '09:00', to = '12:00', ...rest } = overrides;
  return {
    id,
    teamId: 'team-1',
    communityId: 'community-1',
    timezone: 'Asia/Kolkata',
    effectiveFrom: TODAY,
    effectiveTo: null,
    intervalsOn: coverageIntervals({ daysOfWeek: days, startTime: from, endTime: to }),
    ...rest,
  };
}

const member = (staffId: string, overrides: Partial<TeamMember> = {}): TeamMember => ({ staffId, effectiveFrom: '2026-01-01', effectiveTo: null, ...overrides });
const team = (teamId: string, members: TeamMember[], equipmentIds?: string[]): OverlapTeam => ({ teamId, members, ...(equipmentIds ? { equipmentIds } : {}) });

function state(occupancies: TeamOccupancy[], overrides: { teams?: OverlapTeam[]; staff?: Record<string, object>; settings?: object } = {}): OverlapState {
  const teams = overrides.teams ?? [team('team-1', [member('s1'), member('s2')]), team('team-2', [member('s3'), member('s4')])];
  const staffIds = teams.flatMap((item) => item.members.map((entry) => entry.staffId));
  return {
    occupancies,
    teams: new Map(teams.map((item) => [item.teamId, item])),
    staff: new Map(staffIds.map((id) => [id, { status: 'ACTIVE', ...(overrides.staff?.[id] ?? {}) }])) as OverlapState['staff'],
    settings: { ...DEFAULT_WORKFORCE_SETTINGS, ...(overrides.settings ?? {}) },
    today: TODAY,
  };
}

const codes = (candidate: TeamOccupancy, current: OverlapState) => findOccupancyConflicts(candidate, current).map((item) => item.code);

describe('overlap engine', () => {
  it('1-2: allows one team in one community and window, whatever the package', () => {
    const existing = occupancy('a');
    expect(codes(occupancy('b'), state([existing]))).toEqual([]);
    expect(codes(occupancy('b', { from: '10:00', to: '13:00' }), state([existing]))).toEqual([]);
  });

  it('3: rejects one team in two communities at the same time with details', () => {
    const conflicts = findOccupancyConflicts(occupancy('b', { communityId: 'community-2' }), state([occupancy('a')]));
    expect(conflicts).toEqual([
      expect.objectContaining({
        code: TEAM_CONFLICT.TEAM_COMMUNITY_OVERLAP,
        coverageId: 'a',
        teamId: 'team-1',
        communityId: 'community-2',
        conflictingCommunityId: 'community-1',
        date: TODAY,
        window: { startTime: '09:00', endTime: '12:00' },
        conflictingWindow: { startTime: '09:00', endTime: '12:00' },
        resources: [{ type: 'team', id: 'team-1' }],
      }),
    ]);
  });

  it('4: rejects partly overlapping hours', () => {
    expect(codes(occupancy('b', { communityId: 'community-2', from: '11:30', to: '14:00' }), state([occupancy('a')]))).toEqual([TEAM_CONFLICT.TEAM_COMMUNITY_OVERLAP]);
  });

  it('5: allows later hours only when the travel buffer fits', () => {
    const next = (from: string) => occupancy('b', { communityId: 'community-2', from, to: '15:00' });
    expect(codes(next('12:30'), state([occupancy('a')]))).toEqual([]);
    expect(codes(next('12:29'), state([occupancy('a')]))).toEqual([TEAM_CONFLICT.INSUFFICIENT_TRAVEL_BUFFER]);
    expect(codes(next('12:00'), state([occupancy('a')], { settings: { travelBufferMinutes: 0 } }))).toEqual([]);
  });

  it('6: allows the same hours on different days and in periods that do not meet', () => {
    const existing = occupancy('a', { days: ['MONDAY'] });
    expect(codes(occupancy('b', { communityId: 'community-2', days: ['TUESDAY'] }), state([existing]))).toEqual([]);
    const ended = occupancy('a', { effectiveTo: '2027-01-31' });
    expect(codes(occupancy('b', { communityId: 'community-2', effectiveFrom: '2027-02-01' }), state([ended]))).toEqual([]);
    expect(codes(occupancy('b', { communityId: 'community-2', effectiveFrom: '2027-01-29' }), state([ended]))).toEqual([TEAM_CONFLICT.TEAM_COMMUNITY_OVERLAP]);
  });

  it('7: allows independent teams at the same time', () => {
    expect(codes(occupancy('b', { teamId: 'team-2', communityId: 'community-2' }), state([occupancy('a')]))).toEqual([]);
  });

  it('8: rejects teams that share a person, also in one community, and names the person', () => {
    const teams = [team('team-1', [member('s1'), member('s2')]), team('team-2', [member('s2'), member('s3')])];
    for (const communityId of ['community-1', 'community-2']) {
      expect(findOccupancyConflicts(occupancy('b', { teamId: 'team-2', communityId }), state([occupancy('a')], { teams }))).toEqual([
        expect.objectContaining({ code: TEAM_CONFLICT.STAFF_SCHEDULE_OVERLAP, resources: [{ type: 'staff', id: 's2' }], conflictingTeamId: 'team-1' }),
      ]);
    }
  });

  it('8b: respects membership dates and personal hours of the shared person', () => {
    const candidate = occupancy('b', { teamId: 'team-2', communityId: 'community-2' });
    const moved = [team('team-1', [member('s2', { effectiveTo: '2027-01-31' })]), team('team-2', [member('s2', { effectiveFrom: '2027-02-01' })])];
    expect(codes(candidate, state([occupancy('a')], { teams: moved }))).toEqual([]);

    const shared = [team('team-1', [member('s2')]), team('team-2', [member('s2')])];
    const early = { s2: { workSchedule: { workingDays: ['MONDAY'], workingIntervals: [{ startTime: '09:00', endTime: '10:00' }], breakIntervals: [] } } };
    const late = occupancy('b', { teamId: 'team-2', communityId: 'community-2', from: '10:30', to: '12:00' });
    expect(codes(late, state([occupancy('a')], { teams: shared, staff: early }))).toEqual([]);
  });

  it('8c: rejects teams that share exclusive equipment', () => {
    const teams = [team('team-1', [member('s1')], ['van-1']), team('team-2', [member('s3')], ['van-1'])];
    expect(findOccupancyConflicts(occupancy('b', { teamId: 'team-2', communityId: 'community-2' }), state([occupancy('a')], { teams }))).toEqual([
      expect.objectContaining({ code: TEAM_CONFLICT.EQUIPMENT_SCHEDULE_OVERLAP, resources: [{ type: 'equipment', id: 'van-1' }] }),
    ]);
  });

  it('9: finds conflicts of open-ended coverages that start far beyond six months', () => {
    const conflicts = findOccupancyConflicts(occupancy('b', { communityId: 'community-2', effectiveFrom: '2029-03-01' }), state([occupancy('a')]));
    expect(conflicts[0]).toMatchObject({ code: TEAM_CONFLICT.TEAM_COMMUNITY_OVERLAP, date: '2029-03-01' });
  });

  it('10: compares overnight windows with the next morning', () => {
    const night = occupancy('a', { days: ['MONDAY'], from: '22:00', to: '02:00' });
    expect(findOccupancyConflicts(occupancy('b', { communityId: 'community-2', days: ['TUESDAY'], from: '01:00', to: '05:00' }), state([night]))).toEqual([
      expect.objectContaining({ code: TEAM_CONFLICT.TEAM_COMMUNITY_OVERLAP, date: '2027-01-05', conflictingWindow: { startTime: '22:00', endTime: '02:00' } }),
    ]);
    expect(codes(occupancy('b', { communityId: 'community-2', days: ['TUESDAY'], from: '02:15', to: '05:00' }), state([night]))).toEqual([TEAM_CONFLICT.INSUFFICIENT_TRAVEL_BUFFER]);
    expect(codes(occupancy('b', { communityId: 'community-2', days: ['MONDAY'], from: '01:00', to: '05:00' }), state([night]))).toEqual([]);
  });

  it('compares instants across time zones', () => {
    // 09:00-12:00 in Kolkata is 07:30-10:30 in Dubai.
    const dubai = (from: string, to: string) => occupancy('b', { communityId: 'community-2', timezone: 'Asia/Dubai', from, to });
    expect(codes(dubai('10:00', '11:00'), state([occupancy('a')]))).toEqual([TEAM_CONFLICT.TEAM_COMMUNITY_OVERLAP]);
    expect(codes(dubai('11:00', '12:00'), state([occupancy('a')]))).toEqual([]);
  });

  it('enforces daily and weekly working hours per person over all teams, counting shared time once', () => {
    const morning = occupancy('a', { from: '06:00', to: '12:00' });
    const evening = occupancy('b', { from: '13:00', to: '18:00' });
    expect(findOccupancyConflicts(evening, state([morning]))[0]).toMatchObject({
      code: TEAM_CONFLICT.STAFF_WORKING_HOURS_EXCEEDED,
      requiredMinutes: 660,
      availableMinutes: 540,
    });
    expect(codes(occupancy('b', { from: '06:00', to: '12:00' }), state([morning]))).toEqual([]);
    const allWeek = occupancy('b', { days: [...WEEKDAYS, 'SATURDAY', 'SUNDAY'], from: '09:00', to: '17:00' });
    expect(findOccupancyConflicts(allWeek, state([]))[0]).toMatchObject({ requiredMinutes: 3360, availableMinutes: 2880 });
  });

  it('keeps crew-unit commitments and member-based coverage of one team apart', () => {
    const unit = occupancy('commitment-1', { crewUnit: true });
    expect(codes(occupancy('b'), state([unit]))).toEqual([TEAM_CONFLICT.TEAM_COMMUNITY_OVERLAP]);
    expect(codes(occupancy('b', { from: '12:00', to: '14:00' }), state([unit]))).toEqual([]);
  });

  it('reports a conflict once when a membership change affects both teams', () => {
    const teams = [team('team-1', [member('s2')]), team('team-2', [member('s2')])];
    const both = [occupancy('a'), occupancy('b', { teamId: 'team-2', communityId: 'community-2' })];
    expect(findTeamChangeConflicts(['team-1', 'team-2'], state(both, { teams })).map((item) => item.code)).toEqual([TEAM_CONFLICT.STAFF_SCHEDULE_OVERLAP]);
  });

  it('checks a vendor with many open-ended coverages quickly', () => {
    const days: DayOfWeek[] = ['MONDAY'];
    const existing = Array.from({ length: 100 }, (_, index) => occupancy(`c-${index}`, { teamId: 'team-2', communityId: `community-${index + 5}`, days, from: '06:00', to: '07:00' }));
    const teams = [team('team-1', [member('s1')]), team('team-2', [member('s1')])];
    const started = Date.now();
    findOccupancyConflicts(occupancy('b', { days: ['TUESDAY'] }), state(existing, { teams }));
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
