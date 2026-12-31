import { randomUUID } from 'crypto';

import {
  QUALITY_CASE_OPENED_EVENT_TYPE,
  QUALITY_CASE_REPORT_ADDED_EVENT_TYPE,
  type QualityCaseChangePayload,
} from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import { EntityIdGenerator, NotFoundError } from '@api-hub/utils';

import { flags } from '../configs/env.config';
import { CASE_STATUS, EVENT_ORIGIN, SUBJECT_TYPE, incidentOf, type CaseStatus, type IssueCode } from '../domain/constants';
import { canReportIssue } from '../domain/eligibility';
import { REVIEW_ERROR, ReviewError } from '../domain/errors';
import { packageVisitSubject } from '../domain/keys';
import type { CaseActionRecord, QualityCaseRecord } from '../domain/models';
import { CasesRepository, getCasesRepository } from '../repositories/cases.repository';
import { idempotentCommand } from '../repositories/table.repository';
import { ConfigurationService, getConfigurationService, type Actor } from './configuration.service';
import { EligibilityService, getEligibilityService } from './eligibility.service';

const logger = createLogger({ service: 'service-issues', redactPII: true });

const FINISHED: readonly CaseStatus[] = [CASE_STATUS.RESOLVED, CASE_STATUS.CLOSED];

export interface IssueReceipt {
  caseId: string;
  status: CaseStatus;
  issueCode: IssueCode;
  /** The report joined a case that already existed for this visit and kind of problem. */
  addedToExisting: boolean;
  createdAt: string;
}

/**
 * Problems reported by the customer, with or without a review, at any rating and after the review
 * deadline. A case never blocks a visit, a completion approval or a payout.
 */
export class ServiceIssuesService {
  constructor(
    private readonly eligibility: EligibilityService = getEligibilityService(),
    private readonly configuration: ConfigurationService = getConfigurationService(),
    private readonly cases: CasesRepository = getCasesRepository(),
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Opens a case, or adds to the one that exists for this visit and kind of problem. */
  async create(
    actor: Actor,
    input: { planId: string; visitId: string; issueCode: IssueCode; description?: string },
  ): Promise<IssueReceipt> {
    const command = idempotentCommand(actor.userId, 'reportServiceIssue', actor.idempotencyKey, input);
    return this.cases.runOnce<IssueReceipt>(command, async () => {
      const facts = await this.eligibility.visitOf(actor.userId, input.planId, input.visitId);
      if (!flags.qualityCaseEnabled(facts.communityId)) {
        throw new ReviewError(REVIEW_ERROR.FEATURE_DISABLED, 'Reporting a problem here is not available yet');
      }
      const now = this.clock();
      if (!canReportIssue(facts, now)) {
        throw new ReviewError(REVIEW_ERROR.ISSUE_NOT_REPORTABLE, 'A problem can be reported once the visit date has arrived');
      }
      const nowIso = now.toISOString();
      const day = nowIso.slice(0, 10);
      const { maxIssueReportsPerDay: limit } = (await this.configuration.policyFor(facts.communityId, nowIso)).values;
      if ((await this.cases.reportsToday(actor.userId, day)) >= limit) {
        throw new ReviewError(REVIEW_ERROR.ISSUE_LIMIT_REACHED, 'You have reached the number of reports for today');
      }

      const subjectKey = packageVisitSubject(facts.visitId);
      const { group, severity } = incidentOf(input.issueCode);
      const existing = await this.cases.getCaseForIncident(subjectKey, group);
      const record: QualityCaseRecord = existing
        ? {
            ...existing,
            issueCodes: [...new Set([...existing.issueCodes, input.issueCode])],
            status: FINISHED.includes(existing.status) ? CASE_STATUS.REOPENED : existing.status,
            reportCount: existing.reportCount + 1,
            version: existing.version + 1,
            updatedAt: nowIso,
          }
        : {
            caseId: EntityIdGenerator.IssueId(),
            caseType: 'postService',
            subjectKey,
            planId: facts.planId,
            visitId: facts.visitId,
            customerUserId: actor.userId,
            vendorId: facts.vendorId,
            communityId: facts.communityId,
            serviceLabel: facts.serviceName,
            serviceLocalDate: facts.serviceLocalDate,
            incidentGroup: group,
            issueCodes: [input.issueCode],
            severity,
            status: CASE_STATUS.OPEN,
            reportCount: 1,
            version: 1,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
      const action: CaseActionRecord = {
        caseId: record.caseId,
        actionId: randomUUID(),
        kind: 'customerReport',
        issueCode: input.issueCode,
        description: input.description,
        createdAt: nowIso,
      };
      const receipt: IssueReceipt = {
        caseId: record.caseId,
        status: record.status,
        issueCode: input.issueCode,
        addedToExisting: Boolean(existing),
        createdAt: nowIso,
      };
      await this.cases.commit([
        ...(existing ? [this.cases.saveCaseItem(record, existing)] : this.cases.openCaseItems(record)),
        this.cases.addActionItem(action),
        this.cases.countReportItem(actor.userId, day, limit, now),
        this.cases.outboxPut(
          {
            eventType: existing ? QUALITY_CASE_REPORT_ADDED_EVENT_TYPE : QUALITY_CASE_OPENED_EVENT_TYPE,
            payload: eventPayload(record),
          },
          actor.correlationId,
          now,
        ),
        this.cases.rememberResult(command, receipt, now),
      ]);
      logger.info({ event: 'service_issue_reported', caseId: record.caseId, incidentGroup: group, addedToExisting: Boolean(existing) });
      return receipt;
    });
  }

  async list(customerId: string, input: { limit: number; after?: string }) {
    const page = await this.cases.listCases(customerId, input);
    return { items: page.items.map(toCustomerCase), next: page.next };
  }

  async get(customerId: string, caseId: string) {
    const record = await this.cases.getCase(caseId);
    if (!record || record.customerUserId !== customerId) throw new NotFoundError('Issue not found');
    const actions = await this.cases.listActions(caseId);
    return {
      ...toCustomerCase(record),
      // Only what the customer wrote. Internal notes are other kinds of action.
      reports: actions
        .filter((action) => action.kind === 'customerReport')
        .map(({ issueCode, description, createdAt }) => ({ issueCode, description, createdAt })),
    };
  }
}

function toCustomerCase(record: QualityCaseRecord) {
  return {
    caseId: record.caseId,
    subject: { type: SUBJECT_TYPE.PACKAGE_VISIT, planId: record.planId, visitId: record.visitId },
    serviceLabel: record.serviceLabel,
    serviceLocalDate: record.serviceLocalDate,
    issueCodes: record.issueCodes,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function eventPayload(record: QualityCaseRecord): QualityCaseChangePayload {
  return {
    caseId: record.caseId,
    aggregateVersion: record.version,
    incidentGroup: record.incidentGroup,
    severity: record.severity,
    planId: record.planId,
    visitId: record.visitId,
    customerId: record.customerUserId,
    vendorId: record.vendorId,
    occurredAt: record.updatedAt,
    origin: EVENT_ORIGIN.LIVE,
  };
}

let service: ServiceIssuesService | undefined;

export function getServiceIssuesService(): ServiceIssuesService {
  service ??= new ServiceIssuesService();
  return service;
}
