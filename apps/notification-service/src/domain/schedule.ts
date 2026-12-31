import { addCivilDays, civilDate, zonedInstant } from './civil-time';

export interface DailySchedule {
  ruleCode: string;
  /** Local HH:mm in the business time zone. */
  at: string;
  /** Days from the run to the work it is about. */
  dayOffset: 0 | 1;
  /** A run missed for longer than this is skipped, because its message would be wrong. */
  graceMinutes: number;
}

/** `S07` only plans its reminders here. Each one is sent 30 minutes before its window. */
export const DAILY_SCHEDULES: readonly DailySchedule[] = [
  { ruleCode: 'S01', at: '16:00', dayOffset: 1, graceMinutes: 120 },
  { ruleCode: 'S02', at: '18:00', dayOffset: 1, graceMinutes: 180 },
  { ruleCode: 'M07', at: '18:30', dayOffset: 1, graceMinutes: 150 },
  { ruleCode: 'M09', at: '18:30', dayOffset: 1, graceMinutes: 150 },
  { ruleCode: 'C03', at: '19:00', dayOffset: 1, graceMinutes: 120 },
  { ruleCode: 'M04', at: '19:00', dayOffset: 1, graceMinutes: 120 },
  { ruleCode: 'S03', at: '19:00', dayOffset: 1, graceMinutes: 120 },
  { ruleCode: 'S07', at: '22:00', dayOffset: 1, graceMinutes: 720 },
  { ruleCode: 'M05', at: '05:30', dayOffset: 0, graceMinutes: 240 },
  { ruleCode: 'S04', at: '05:30', dayOffset: 0, graceMinutes: 240 },
];

export const WINDOW_REMINDER_LEAD_MINUTES = 30;

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Unknown rules and invalid times are reported and the default is kept. */
export function dailySchedules(overrides: string): { schedules: DailySchedule[]; rejected: string[] } {
  const times = new Map<string, string>();
  const rejected: string[] = [];
  for (const entry of overrides.split(',').map((item) => item.trim()).filter(Boolean)) {
    const [ruleCode, at] = entry.split('=').map((part) => part.trim());
    const known = DAILY_SCHEDULES.some((schedule) => schedule.ruleCode === ruleCode);
    if (known && at && CLOCK.test(at)) times.set(ruleCode, at);
    else rejected.push(entry);
  }
  return {
    schedules: DAILY_SCHEDULES.map((schedule) => ({ ...schedule, at: times.get(schedule.ruleCode) ?? schedule.at })),
    rejected,
  };
}

export interface DueRun {
  ruleCode: string;
  /** The date the work is on. */
  date: string;
  scheduledAt: string;
}

/** Runs whose time has come and whose grace has not passed. Yesterday counts, because a grace can cross midnight. */
export function dueRuns(schedules: readonly DailySchedule[], now: Date): DueRun[] {
  const today = civilDate(now);
  return [addCivilDays(today, -1), today].flatMap((runDate) =>
    schedules.flatMap((schedule) => {
      const start = zonedInstant(runDate, schedule.at);
      const age = now.getTime() - start.getTime();
      return age >= 0 && age < schedule.graceMinutes * 60_000
        ? [{ ruleCode: schedule.ruleCode, date: addCivilDays(runDate, schedule.dayOffset), scheduledAt: start.toISOString() }]
        : [];
    }),
  );
}
