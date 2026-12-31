import type {
  AttributionStatus,
  CaseSeverity,
  CaseStatus,
  CompletionCheck,
  EligibilityState,
  IncidentGroup,
  IssueCode,
  Locale,
  ReviewStatus,
  TemplateStatus,
} from './constants';

export type LocalizedText = { 'en-IN': string } & Partial<Record<Locale, string>>;

/** Allowed combinations: none, category, service, package, package with community. */
export interface TemplateScope {
  packageId?: string;
  communityId?: string;
  serviceCode?: string;
  categoryId?: string;
}

export interface TemplateQuestion {
  questionId: string;
  metricId: string;
  kind: 'star';
  label: LocalizedText;
  order: number;
  required: false;
  enabled: boolean;
  applicableServiceCodes?: string[];
}

export interface TemplateTag {
  tagId: string;
  issueCode?: IssueCode;
  label: LocalizedText;
  order: number;
  /** Overall ratings for which the tag can be chosen. */
  visibleFor: number[];
  applicableServiceCodes?: string[];
}

export interface TemplateContent {
  overallLabel: LocalizedText;
  questions: TemplateQuestion[];
  tags: TemplateTag[];
  minimumClientSchemaVersion: number;
}

export interface TemplateHead {
  templateId: string;
  name: string;
  scope: TemplateScope;
  scopeKey: string;
  status: TemplateStatus;
  draftRevision: number;
  /** Draft revision that the latest version was published from. 0 before the first publish. */
  publishedDraftRevision: number;
  latestVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface TemplateVersion extends TemplateContent {
  templateId: string;
  version: number;
  schemaVersion: 1;
  scope: TemplateScope;
  publishedAt: string;
  effectiveFrom: string;
}

export interface PolicyValues {
  reviewWindowHours: number;
  editWindowHours: number;
  maxTags: number;
  maxCommentLength: number;
  maxIssueReportsPerDay: number;
}

export interface ReviewPolicy {
  scopeKey: string;
  /** 0 is the built-in default, used until a policy is saved. */
  version: number;
  effectiveFrom: string;
  values: PolicyValues;
}

/** Answer of Booking's `getVisitExecutionSnapshot`. */
export interface VisitFacts {
  visitId: string;
  planId: string;
  customerId: string;
  vendorId: string;
  packageId: string;
  offeringId: string;
  serviceId: string;
  serviceName: string;
  categoryId?: string;
  communityId?: string;
  vehicleId: string;
  vehicleLabel: string;
  visitWindowId?: string;
  visitWindowLabel?: string;
  serviceLocalDate?: string;
  serviceTimezone: string;
  status: string;
  completedAt?: string;
  validationStatus?: CompletionCheck;
  paid: boolean;
  crewId?: string;
  actualStaffIds: string[];
  bookingReviewId?: string;
  sourceVersion: number;
}

/** Who and what was delivered, fixed when the visit first became eligible. Internal: never sent to a customer. */
export interface ExecutionSnapshot {
  planId: string;
  visitId: string;
  vendorId: string;
  crewId?: string;
  actualStaffIds: string[];
  attributionStatus: AttributionStatus;
  packageId: string;
  offeringId: string;
  categoryId?: string;
  deliveredServiceCodes: string[];
  serviceLabel: string;
  communityId?: string;
  vehicleId: string;
  vehicleLabel: string;
  visitWindowId?: string;
  visitWindowLabel?: string;
  serviceLocalDate?: string;
  serviceTimezone: string;
  completedAt: string;
}

export interface EligibilityRecord {
  subjectKey: string;
  customerUserId: string;
  state: Exclude<EligibilityState, 'expired' | 'ineligible'>;
  snapshot: ExecutionSnapshot;
  sourceVersion: number;
  validationStatus?: CompletionCheck;
  completionDisputed: boolean;
  templateId: string;
  templateVersion: number;
  policy: ReviewPolicy;
  expiresAt: string;
  reviewId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReviewAnswers {
  templateId: string;
  templateVersion: number;
  overallRating: number;
  parameterRatings: Array<{ questionId: string; rating: number }>;
  feedbackTagIds: string[];
  comment?: string;
}

export interface ReviewRecord extends ReviewAnswers {
  reviewId: string;
  subjectKey: string;
  customerUserId: string;
  revision: number;
  status: ReviewStatus;
  snapshot: ExecutionSnapshot;
  policyScopeKey: string;
  policyVersion: number;
  completionDisputed: boolean;
  createdAt: string;
  updatedAt: string;
  editUntil: string;
}

export interface QualityCaseRecord {
  caseId: string;
  /** Nonblocking: a case never stops a visit, a completion approval or a payout. */
  caseType: 'postService';
  subjectKey: string;
  planId: string;
  visitId: string;
  customerUserId: string;
  vendorId: string;
  communityId?: string;
  serviceLabel: string;
  serviceLocalDate?: string;
  incidentGroup: IncidentGroup;
  issueCodes: IssueCode[];
  severity: CaseSeverity;
  status: CaseStatus;
  reportCount: number;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CaseActionRecord {
  caseId: string;
  actionId: string;
  kind: 'customerReport';
  issueCode: IssueCode;
  description?: string;
  createdAt: string;
}
