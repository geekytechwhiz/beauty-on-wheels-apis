import type { IncidentGroup } from './constants';

const pad = (value: number) => String(value).padStart(6, '0');

export const packageVisitSubject = (visitId: string) => `PACKAGE_VISIT#${visitId}`;

export const keys = {
  eligibility: (subjectKey: string) => ({ PK: `SUBJECT#${subjectKey}`, SK: 'ELIGIBILITY' }),
  subjectReview: (subjectKey: string) => ({ PK: `SUBJECT#${subjectKey}`, SK: 'REVIEW' }),
  subjectCase: (subjectKey: string, group: IncidentGroup) => ({ PK: `SUBJECT#${subjectKey}`, SK: `CASE#${group}` }),
  review: (reviewId: string) => ({ PK: `REVIEW#${reviewId}`, SK: 'META' }),
  revision: (reviewId: string, revision: number) => ({ PK: `REVIEW#${reviewId}`, SK: `REV#${pad(revision)}` }),
  template: (templateId: string) => ({ PK: `TEMPLATE#${templateId}`, SK: 'META' }),
  templateDraft: (templateId: string) => ({ PK: `TEMPLATE#${templateId}`, SK: 'DRAFT' }),
  templateVersion: (templateId: string, version: number) => ({ PK: `TEMPLATE#${templateId}`, SK: `V#${pad(version)}` }),
  templateOwner: (scopeKey: string) => ({ PK: `SCOPE#${scopeKey}`, SK: 'OWNER' }),
  templateEffective: (scopeKey: string, effectiveFrom: string) => ({ PK: `SCOPE#${scopeKey}`, SK: `EFFECTIVE#${effectiveFrom}` }),
  policyHead: (scopeKey: string) => ({ PK: `POLICY#${scopeKey}`, SK: 'META' }),
  policyEffective: (scopeKey: string, effectiveFrom: string) => ({ PK: `POLICY#${scopeKey}`, SK: `EFFECTIVE#${effectiveFrom}` }),
  case: (caseId: string) => ({ PK: `CASE#${caseId}`, SK: 'META' }),
  caseAction: (caseId: string, createdAt: string, actionId: string) => ({ PK: `CASE#${caseId}`, SK: `ACTION#${createdAt}#${actionId}` }),
  audit: (owner: string, at: string, auditId: string) => ({ PK: owner, SK: `AUDIT#${at}#${auditId}` }),
  idempotency: (hash: string) => ({ PK: `IDEMP#${hash}`, SK: 'META' }),
  issueLimit: (customerId: string, day: string) => ({ PK: `CUSTOMER#${customerId}`, SK: `ISSUE_LIMIT#${day}` }),
  outbox: (eventId: string) => ({ PK: `OUTBOX#${eventId}`, SK: 'META' }),
};

/** GSI1: a customer's own lists, and the template list for administrators. */
export const gsi1 = {
  pending: (customerId: string) => `CUSTOMER#${customerId}#PENDING`,
  reviews: (customerId: string) => `CUSTOMER#${customerId}#REVIEWS`,
  cases: (customerId: string) => `CUSTOMER#${customerId}#CASES`,
  templates: () => 'TEMPLATES',
  sort: (iso: string, id: string) => `${iso}#${id}`,
};

export const OUTBOX_SHARDS = 4;

/** GSI2: outbox rows that still have to be published. The attributes are removed once they are. */
export const gsi2 = {
  pendingOutbox: (shard: number) => `OUTBOX_PENDING#${shard}`,
};
