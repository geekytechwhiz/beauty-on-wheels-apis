import { randomUUID } from 'crypto';

import { NotFoundError } from '@api-hub/utils';
import { REVIEW_TEMPLATE_PUBLISHED_EVENT_TYPE } from '@api-hub/event-platform';

import { flags } from '../configs/env.config';
import { TEMPLATE_STATUS } from '../domain/constants';
import { REVIEW_ERROR, ReviewError } from '../domain/errors';
import { keys } from '../domain/keys';
import type { ExecutionSnapshot, PolicyValues, ReviewPolicy, TemplateContent, TemplateHead, TemplateScope, TemplateVersion } from '../domain/models';
import { DEFAULT_POLICY } from '../domain/seeds';
import { GLOBAL_SCOPE, assertPublishable, assertTemplateContent, resolveScope, scopeCandidates } from '../domain/templates';
import { ConfigurationRepository, getConfigurationRepository } from '../repositories/configuration.repository';
import { idempotentCommand } from '../repositories/table.repository';

export interface Actor {
  userId: string;
  idempotencyKey: string;
  correlationId: string;
}

export const policyScopeKey = (communityId?: string) => (communityId ? `COMMUNITY#${communityId}` : GLOBAL_SCOPE);

/** Review templates and policies. Published versions never change; a rollback is a new version. */
export class ConfigurationService {
  constructor(
    private readonly store: ConfigurationRepository = getConfigurationRepository(),
    private readonly clock: () => Date = () => new Date(),
  ) {}

  // --- Templates --------------------------------------------------------------

  async createTemplate(actor: Actor, input: { name: string; scope: TemplateScope; content: TemplateContent; templateId?: string }) {
    assertTemplateContent(input.content);
    const { scope, scopeKey } = resolveScope(input.scope);
    const command = idempotentCommand(actor.userId, 'createTemplate', actor.idempotencyKey, input);
    return this.store.runOnce<TemplateHead>(command, async () => {
      const now = this.clock();
      const head: TemplateHead = {
        templateId: input.templateId ?? `TPL-${randomUUID()}`,
        name: input.name,
        scope,
        scopeKey,
        status: TEMPLATE_STATUS.DRAFT,
        draftRevision: 1,
        publishedDraftRevision: 0,
        latestVersion: 0,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      await this.store.commit([
        ...this.store.createTemplateItems(head, input.content),
        this.audit(head.templateId, 'templateCreated', actor, now),
        this.store.rememberResult(command, head, now),
      ]);
      return head;
    });
  }

  async listTemplates(input: { limit: number; after?: string }) {
    return this.store.listTemplates(input);
  }

  async getVersion(templateId: string, version: number): Promise<TemplateVersion> {
    const found = await this.store.getVersion(templateId, version);
    if (!found) throw new NotFoundError('Template version not found');
    return found;
  }

  async saveDraft(actor: Actor, input: { templateId: string; expectedRevision: number; content: TemplateContent }) {
    assertTemplateContent(input.content);
    const command = idempotentCommand(actor.userId, 'saveTemplateDraft', actor.idempotencyKey, input);
    return this.store.runOnce<TemplateHead>(command, async () => {
      const head = await this.editableTemplate(input.templateId, input.expectedRevision);
      const now = this.clock();
      const next: TemplateHead = { ...head, draftRevision: head.draftRevision + 1, updatedAt: now.toISOString() };
      await this.store.commit([
        this.store.saveTemplateItem(next, head),
        this.store.saveDraftItem(head.templateId, input.content),
        this.audit(head.templateId, 'templateDraftSaved', actor, now, { draftRevision: next.draftRevision }),
        this.store.rememberResult(command, next, now),
      ]);
      return next;
    });
  }

  /** `backdate` is for the seed only: it lets the first templates cover visits completed earlier. */
  async publish(
    actor: Actor,
    input: { templateId: string; expectedRevision: number; effectiveFrom?: string },
    options: { backdate?: boolean } = {},
  ): Promise<TemplateVersion> {
    const command = idempotentCommand(actor.userId, 'publishTemplate', actor.idempotencyKey, input);
    return this.store.runOnce<TemplateVersion>(command, async () => {
      const head = await this.editableTemplate(input.templateId, input.expectedRevision);
      if (head.publishedDraftRevision === head.draftRevision) {
        throw new ReviewError(REVIEW_ERROR.TEMPLATE_STATE_INVALID, 'This draft is already published');
      }
      const owner = await this.store.getScopeOwner(head.scopeKey);
      if (owner && owner !== head.templateId) {
        throw new ReviewError(REVIEW_ERROR.TEMPLATE_SCOPE_TAKEN, `Template ${owner} is published for this scope. Archive it first.`);
      }
      const draft = await this.store.getDraft(head.templateId);
      if (!draft) throw new NotFoundError('Template draft not found');
      assertPublishable(draft);

      const now = this.clock();
      const nowIso = now.toISOString();
      const version: TemplateVersion = {
        ...draft,
        templateId: head.templateId,
        version: head.latestVersion + 1,
        schemaVersion: 1,
        scope: head.scope,
        publishedAt: nowIso,
        effectiveFrom: this.effectiveFrom(input.effectiveFrom, nowIso, options.backdate),
      };
      const planned = await this.store.templateEffectiveAt(head.scopeKey, version.effectiveFrom);
      if (input.effectiveFrom) this.assertStartIsFree(version.effectiveFrom, planned?.effectiveFrom);
      const next: TemplateHead = {
        ...head,
        status: TEMPLATE_STATUS.PUBLISHED,
        latestVersion: version.version,
        publishedDraftRevision: head.draftRevision,
        updatedAt: nowIso,
      };
      await this.store.commit([
        this.store.saveTemplateItem(next, head),
        ...this.store.publishVersionItems(version, head.scopeKey),
        this.audit(head.templateId, 'templatePublished', actor, now, { version: version.version, effectiveFrom: version.effectiveFrom }),
        this.store.outboxPut(
          {
            eventType: REVIEW_TEMPLATE_PUBLISHED_EVENT_TYPE,
            payload: {
              templateId: head.templateId, version: version.version, scopeKey: head.scopeKey,
              effectiveFrom: version.effectiveFrom, occurredAt: nowIso,
            },
          },
          actor.correlationId,
          now,
        ),
        this.store.rememberResult(command, version, now),
      ]);
      return version;
    });
  }

  async archive(actor: Actor, input: { templateId: string; expectedRevision: number }): Promise<TemplateHead> {
    const command = idempotentCommand(actor.userId, 'archiveTemplate', actor.idempotencyKey, input);
    return this.store.runOnce<TemplateHead>(command, async () => {
      const head = await this.editableTemplate(input.templateId, input.expectedRevision);
      const published = head.status === TEMPLATE_STATUS.PUBLISHED;
      if (published && head.scopeKey === GLOBAL_SCOPE) {
        throw new ReviewError(REVIEW_ERROR.TEMPLATE_STATE_INVALID, 'The global template is the last fallback. Publish a new version instead.');
      }
      const now = this.clock();
      const next: TemplateHead = { ...head, status: TEMPLATE_STATUS.ARCHIVED, updatedAt: now.toISOString() };
      await this.store.commit([
        this.store.saveTemplateItem(next, head),
        ...(published ? await this.store.endTemplateItems(head.templateId, head.scopeKey, now.toISOString()) : []),
        this.audit(head.templateId, 'templateArchived', actor, now),
        this.store.rememberResult(command, next, now),
      ]);
      return next;
    });
  }

  /** The template that applied when the visit was completed, from the most specific scope that had one. */
  async templateFor(snapshot: ExecutionSnapshot): Promise<TemplateVersion> {
    const scopes = flags.dynamicTemplatesEnabled() ? scopeCandidates(snapshot) : [GLOBAL_SCOPE];
    for (const scopeKey of scopes) {
      const row = await this.store.templateEffectiveAt(scopeKey, snapshot.completedAt);
      if (row?.templateId && row.version) return this.getVersion(row.templateId, row.version);
    }
    throw new ReviewError(REVIEW_ERROR.SOURCE_UNAVAILABLE, 'The review form is not set up yet');
  }

  // --- Policies ---------------------------------------------------------------

  /** The community's policy, else the global one, else the built-in default. */
  async policyFor(communityId: string | undefined, at: string): Promise<ReviewPolicy> {
    const community = communityId ? await this.store.policyEffectiveAt(policyScopeKey(communityId), at) : null;
    return community ?? (await this.store.policyEffectiveAt(GLOBAL_SCOPE, at)) ?? DEFAULT_POLICY;
  }

  async getPolicy(communityId?: string) {
    const [policy, latestVersion] = await Promise.all([
      this.policyFor(communityId, this.clock().toISOString()),
      this.store.getPolicyVersion(policyScopeKey(communityId)),
    ]);
    return { effective: policy, latestVersion };
  }

  async savePolicy(
    actor: Actor,
    input: { communityId?: string; expectedVersion: number; values: PolicyValues; effectiveFrom?: string },
  ): Promise<ReviewPolicy> {
    const scopeKey = policyScopeKey(input.communityId);
    const command = idempotentCommand(actor.userId, 'savePolicy', actor.idempotencyKey, input);
    return this.store.runOnce<ReviewPolicy>(command, async () => {
      const current = await this.store.getPolicyVersion(scopeKey);
      if (current !== input.expectedVersion) throw this.revisionConflict(current);
      const now = this.clock();
      const nowIso = now.toISOString();
      const policy: ReviewPolicy = {
        scopeKey,
        version: current + 1,
        effectiveFrom: this.effectiveFrom(input.effectiveFrom, nowIso),
        values: input.values,
      };
      const planned = await this.store.policyEffectiveAt(scopeKey, policy.effectiveFrom);
      if (input.effectiveFrom) this.assertStartIsFree(policy.effectiveFrom, planned?.effectiveFrom);
      await this.store.commit([
        ...this.store.savePolicyItems(policy, nowIso),
        this.store.auditPut(keys.policyHead(scopeKey).PK, { action: 'policySaved', actorUserId: actor.userId, detail: { version: policy.version } }, now),
        this.store.rememberResult(command, policy, now),
      ]);
      return policy;
    });
  }

  // --- Shared -----------------------------------------------------------------

  private async editableTemplate(templateId: string, expectedRevision: number): Promise<TemplateHead> {
    const head = await this.store.getTemplate(templateId);
    if (!head) throw new NotFoundError('Template not found');
    if (head.status === TEMPLATE_STATUS.ARCHIVED) {
      throw new ReviewError(REVIEW_ERROR.TEMPLATE_STATE_INVALID, 'An archived template cannot be changed');
    }
    if (head.draftRevision !== expectedRevision) throw this.revisionConflict(head.draftRevision);
    return head;
  }

  /** Never in the past: completed visits keep the template and policy they had. */
  private effectiveFrom(requested: string | undefined, nowIso: string, backdate = false): string {
    if (!requested) return nowIso;
    const normalized = new Date(requested).toISOString();
    if (!backdate && normalized < nowIso) {
      throw new ReviewError(REVIEW_ERROR.EFFECTIVE_TIME_INVALID, 'effectiveFrom must not be in the past', 'effectiveFrom');
    }
    return normalized;
  }

  private assertStartIsFree(requested: string, planned: string | undefined): void {
    if (planned === requested) {
      throw new ReviewError(REVIEW_ERROR.EFFECTIVE_TIME_INVALID, 'Another version already starts at this time', 'effectiveFrom');
    }
  }

  private revisionConflict(current: number): ReviewError {
    return new ReviewError(REVIEW_ERROR.REVISION_CONFLICT, `Someone else saved a change. The current revision is ${current}.`);
  }

  private audit(templateId: string, action: string, actor: Actor, now: Date, detail?: object) {
    return this.store.auditPut(keys.template(templateId).PK, { action, actorUserId: actor.userId, ...(detail ? { detail } : {}) }, now);
  }
}

let service: ConfigurationService | undefined;

export function getConfigurationService(): ConfigurationService {
  service ??= new ConfigurationService();
  return service;
}
