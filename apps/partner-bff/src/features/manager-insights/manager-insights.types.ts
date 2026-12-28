export const INSIGHT_ISSUE_KIND = {
  BLOCKED_VISITS: 'blockedVisits',
  OVERDUE_VISITS: 'overdueVisits',
  CREW_UNAVAILABLE: 'crewUnavailable',
  UNASSIGNED_VISITS: 'unassignedVisits',
  CAPACITY_SHORTAGE: 'capacityShortage',
  STAFF_UNAVAILABLE: 'staffUnavailable',
  WORK_REJECTED: 'workRejected',
  MISSED_VISITS: 'missedVisits',
  PENDING_REVIEW: 'pendingReview',
} as const;
export type InsightIssueKind = (typeof INSIGHT_ISSUE_KIND)[keyof typeof INSIGHT_ISSUE_KIND];

/** Most urgent first; the order is the ranking. */
export const INSIGHT_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type InsightSeverity = (typeof INSIGHT_SEVERITIES)[number];

export const INSIGHT_ACTION = {
  RESOLVE_ISSUE: 'resolveIssue',
  OPEN_VISITS: 'openVisits',
  ASSIGN_CREW: 'assignCrew',
  REVIEW_CREW: 'reviewCrew',
  REVIEW_CAPACITY: 'reviewCapacity',
  WAIT_FOR_PLATFORM: 'waitForPlatform',
} as const;
export type InsightAction = (typeof INSIGHT_ACTION)[keyof typeof INSIGHT_ACTION];


export interface InsightIssue {
  kind: InsightIssueKind;
  severity: InsightSeverity;
  recommendedAction: InsightAction;
  /** First affected day. */
  date: string;
  /** Last affected day, when the problem spans more than one. */
  toDate?: string;
  /** Omitted when the problem is not counted in visits. */
  visitCount?: number;
  deficitMinutes?: number;
  community?: { communityId: string; displayName?: string };
  crew?: { crewId: string; displayName?: string };
  staff?: Array<{ staffId: string; displayName?: string }>;
  /** Present when one reported problem explains the entry. */
  issueId?: string;
  issueType?: string;
  /** When the problem was reported. Never an estimated time. */
  reportedAt?: string;
}
