import { ENTITY, type IncidentGroup } from '../domain/constants';
import { gsi1, keys } from '../domain/keys';
import type { CaseActionRecord, QualityCaseRecord } from '../domain/models';
import { TableRepository, toRecord, ttlAfter, type TransactItem } from './table.repository';

const MAX_ACTIONS_READ = 100;

function caseItem(record: QualityCaseRecord) {
  return { ...record, GSI1PK: gsi1.cases(record.customerUserId), GSI1SK: gsi1.sort(record.createdAt, record.caseId) };
}

export class CasesRepository extends TableRepository {
  getCase(caseId: string): Promise<QualityCaseRecord | null> {
    return this.read<QualityCaseRecord>(keys.case(caseId));
  }

  async getCaseForIncident(subjectKey: string, group: IncidentGroup): Promise<QualityCaseRecord | null> {
    const pointer = await this.read<{ caseId: string }>(keys.subjectCase(subjectKey, group));
    return pointer ? this.getCase(pointer.caseId) : null;
  }

  openCaseItems(record: QualityCaseRecord): TransactItem[] {
    return [
      this.putNew(keys.subjectCase(record.subjectKey, record.incidentGroup), ENTITY.SUBJECT_CASE, { caseId: record.caseId }),
      this.putNew(keys.case(record.caseId), ENTITY.CASE, caseItem(record)),
    ];
  }

  saveCaseItem(next: QualityCaseRecord, previous: QualityCaseRecord): TransactItem {
    return this.putIfUnchanged(keys.case(next.caseId), ENTITY.CASE, caseItem(next), { version: previous.version });
  }

  addActionItem(action: CaseActionRecord): TransactItem {
    return this.putNew(keys.caseAction(action.caseId, action.createdAt, action.actionId), ENTITY.CASE_ACTION, action);
  }

  async listActions(caseId: string): Promise<CaseActionRecord[]> {
    const items = await this.query<object>({
      TableName: this.table,
      ConsistentRead: true,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': keys.case(caseId).PK, ':prefix': 'ACTION#' },
      Limit: MAX_ACTIONS_READ,
    });
    return items.map((item) => toRecord<CaseActionRecord>(item));
  }

  listCases(customerId: string, input: { limit: number; after?: string }) {
    return this.indexPage<QualityCaseRecord>({ partition: gsi1.cases(customerId), ...input });
  }

  async reportsToday(customerId: string, day: string): Promise<number> {
    return (await this.read<{ reportCount: number }>(keys.issueLimit(customerId, day)))?.reportCount ?? 0;
  }

  /** Counts in the same transaction as the report, so parallel requests cannot pass the limit. */
  countReportItem(customerId: string, day: string, limit: number, now: Date): TransactItem {
    return {
      Update: {
        TableName: this.table,
        Key: keys.issueLimit(customerId, day),
        UpdateExpression: 'SET entityType = :entity, #ttl = :ttl ADD reportCount :one',
        ConditionExpression: 'attribute_not_exists(reportCount) OR reportCount < :limit',
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':entity': ENTITY.ISSUE_LIMIT, ':ttl': ttlAfter(now, 2), ':one': 1, ':limit': limit },
      },
    };
  }
}

let repository: CasesRepository | undefined;

export function getCasesRepository(): CasesRepository {
  repository ??= new CasesRepository();
  return repository;
}
