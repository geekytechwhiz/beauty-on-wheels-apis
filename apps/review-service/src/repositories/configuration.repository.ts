import { ENTITY } from '../domain/constants';
import { gsi1, keys } from '../domain/keys';
import type { ReviewPolicy, TemplateContent, TemplateHead, TemplateVersion } from '../domain/models';
import { TableRepository, toRecord, withoutUndefined, type TransactItem } from './table.repository';

export interface TemplateEffectiveRow {
  effectiveFrom: string;
  /** Absent on the row that ends the template: from then on the next wider scope applies. */
  templateId?: string;
  version?: number;
}

const EFFECTIVE = 'EFFECTIVE#';

/** Templates and policies. Published rows are never changed. */
export class ConfigurationRepository extends TableRepository {
  getTemplate(templateId: string): Promise<TemplateHead | null> {
    return this.read<TemplateHead>(keys.template(templateId));
  }

  getDraft(templateId: string): Promise<TemplateContent | null> {
    return this.read<TemplateContent>(keys.templateDraft(templateId));
  }

  getVersion(templateId: string, version: number): Promise<TemplateVersion | null> {
    return this.read<TemplateVersion>(keys.templateVersion(templateId, version));
  }

  async getScopeOwner(scopeKey: string): Promise<string | undefined> {
    return (await this.read<{ templateId: string }>(keys.templateOwner(scopeKey)))?.templateId;
  }

  listTemplates(input: { limit: number; after?: string }) {
    return this.indexPage<TemplateHead>({ partition: gsi1.templates(), ...input });
  }

  private templateItem(head: TemplateHead) {
    return { ...head, GSI1PK: gsi1.templates(), GSI1SK: gsi1.sort(head.createdAt, head.templateId) };
  }

  createTemplateItems(head: TemplateHead, content: TemplateContent): TransactItem[] {
    return [
      this.putNew(keys.template(head.templateId), ENTITY.TEMPLATE, this.templateItem(head)),
      this.putNew(keys.templateDraft(head.templateId), ENTITY.TEMPLATE_DRAFT, content),
    ];
  }

  /** Every change of a template moves one of these three fields. */
  saveTemplateItem(next: TemplateHead, previous: TemplateHead): TransactItem {
    const { draftRevision, latestVersion, status } = previous;
    return this.putIfUnchanged(keys.template(next.templateId), ENTITY.TEMPLATE, this.templateItem(next), {
      draftRevision, latestVersion, status,
    });
  }

  saveDraftItem(templateId: string, content: TemplateContent): TransactItem {
    const item = { ...content, ...keys.templateDraft(templateId), entityType: ENTITY.TEMPLATE_DRAFT };
    return { Put: { TableName: this.table, Item: withoutUndefined(item) } };
  }

  publishVersionItems(version: TemplateVersion, scopeKey: string): TransactItem[] {
    const { templateId } = version;
    return [
      this.putNew(keys.templateVersion(templateId, version.version), ENTITY.TEMPLATE_VERSION, version),
      {
        Put: {
          TableName: this.table,
          Item: { ...keys.templateOwner(scopeKey), entityType: ENTITY.TEMPLATE_OWNER, templateId },
          ConditionExpression: 'attribute_not_exists(PK) OR templateId = :templateId',
          ExpressionAttributeValues: { ':templateId': templateId },
        },
      },
      this.putNew(keys.templateEffective(scopeKey, version.effectiveFrom), ENTITY.TEMPLATE_EFFECTIVE, {
        effectiveFrom: version.effectiveFrom, templateId, version: version.version,
      }),
    ];
  }

  /** Ends the template now, drops versions planned for later, and frees the scope. */
  async endTemplateItems(templateId: string, scopeKey: string, nowIso: string): Promise<TransactItem[]> {
    const planned = await this.query<{ PK: string; SK: string }>({
      TableName: this.table,
      ConsistentRead: true,
      KeyConditionExpression: 'PK = :pk AND SK > :now',
      ExpressionAttributeValues: { ':pk': keys.templateOwner(scopeKey).PK, ':now': `${EFFECTIVE}${nowIso}` },
    });
    return [
      {
        Delete: {
          TableName: this.table,
          Key: keys.templateOwner(scopeKey),
          ConditionExpression: 'templateId = :templateId',
          ExpressionAttributeValues: { ':templateId': templateId },
        },
      },
      this.putNew(keys.templateEffective(scopeKey, nowIso), ENTITY.TEMPLATE_EFFECTIVE, { effectiveFrom: nowIso }),
      ...planned
        .filter((row) => row.SK.startsWith(EFFECTIVE))
        .map(({ PK, SK }) => ({ Delete: { TableName: this.table, Key: { PK, SK } } })),
    ];
  }

  /** What applied in this scope at `at`. The start time itself is included. */
  templateEffectiveAt(scopeKey: string, at: string): Promise<TemplateEffectiveRow | null> {
    return this.effectiveAt<TemplateEffectiveRow>(keys.templateOwner(scopeKey).PK, at);
  }

  policyEffectiveAt(scopeKey: string, at: string): Promise<ReviewPolicy | null> {
    return this.effectiveAt<ReviewPolicy>(keys.policyHead(scopeKey).PK, at);
  }

  private async effectiveAt<T>(partition: string, at: string): Promise<T | null> {
    const [row] = await this.query<object>({
      TableName: this.table,
      ConsistentRead: true,
      KeyConditionExpression: 'PK = :pk AND SK BETWEEN :from AND :at',
      ExpressionAttributeValues: { ':pk': partition, ':from': EFFECTIVE, ':at': `${EFFECTIVE}${at}` },
      ScanIndexForward: false,
      Limit: 1,
    });
    return row ? toRecord<T>(row) : null;
  }

  async getPolicyVersion(scopeKey: string): Promise<number> {
    return (await this.read<{ version: number }>(keys.policyHead(scopeKey)))?.version ?? 0;
  }

  savePolicyItems(policy: ReviewPolicy, updatedAt: string): TransactItem[] {
    const head = { version: policy.version, updatedAt };
    const key = keys.policyHead(policy.scopeKey);
    return [
      policy.version === 1
        ? this.putNew(key, ENTITY.POLICY_HEAD, head)
        : this.putIfUnchanged(key, ENTITY.POLICY_HEAD, head, { version: policy.version - 1 }),
      this.putNew(keys.policyEffective(policy.scopeKey, policy.effectiveFrom), ENTITY.POLICY, policy),
    ];
  }
}

let repository: ConfigurationRepository | undefined;

export function getConfigurationRepository(): ConfigurationRepository {
  repository ??= new ConfigurationRepository();
  return repository;
}
