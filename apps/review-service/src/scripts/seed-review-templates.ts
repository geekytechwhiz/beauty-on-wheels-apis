/* eslint-disable mvrx/enforce-platform-logger, mvrx/no-process-env-outside-config, no-console -- operator script: the report goes to the terminal */
/**
 * Publishes the first review templates. Shows the plan by default; writes only with --apply.
 * Safe to repeat: a template that exists is left as it is, so later edits are never overwritten.
 *
 *   DYNAMODB_TABLE_NAME=review-table-<stage> npx tsx \
 *     apps/review-service/src/scripts/seed-review-templates.ts \
 *     [--service-map <serviceKey>=exterior,<serviceKey>=interior,<serviceKey>=full] [--apply]
 *
 * Service keys are free text in the catalog, so nothing is guessed: a service that is not in
 * the map uses the global template.
 */
import { randomUUID } from 'crypto';

import { TEMPLATE_STATUS } from '../domain/constants';
import type { TemplateHead, TemplateScope } from '../domain/models';
import { SEED_EFFECTIVE_FROM, SEED_TEMPLATES, type SeedTemplateName } from '../domain/seeds';
import { resolveScope } from '../domain/templates';
import { getConfigurationRepository } from '../repositories/configuration.repository';
import { getConfigurationService } from '../services/configuration.service';

export interface SeedPlanItem {
  templateId: string;
  name: string;
  scope: TemplateScope;
  content: SeedTemplateName;
}

export function seedPlan(serviceMap?: string): SeedPlanItem[] {
  const mapped = (serviceMap ?? '').split(',').filter(Boolean).map((entry): SeedPlanItem => {
    const [key = '', content = ''] = entry.split('=').map((part) => part.trim());
    if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(key) || content === 'global' || !(content in SEED_TEMPLATES)) {
      throw new Error(`--service-map entry "${entry}" must be <serviceKey>=exterior|interior|full`);
    }
    const { scope } = resolveScope({ serviceCode: key });
    return { templateId: `TPL-SEED-SERVICE-${scope.serviceCode}`, name: `Seed: ${scope.serviceCode}`, scope, content: content as SeedTemplateName };
  });
  const plan: SeedPlanItem[] = [{ templateId: 'TPL-SEED-GLOBAL', name: 'Seed: all services', scope: {}, content: 'global' }, ...mapped];
  if (new Set(plan.map((item) => item.templateId)).size !== plan.length) throw new Error('--service-map names a service twice');
  return plan;
}

export async function runSeed(input: { serviceMap?: string; apply: boolean }) {
  const store = getConfigurationRepository();
  const service = getConfigurationService();
  const actor = () => ({ userId: 'seed-review-templates', idempotencyKey: randomUUID(), correlationId: randomUUID() });
  const report: Array<{ templateId: string; action: 'kept' | 'wouldPublish' | 'published' }> = [];
  for (const { templateId, name, scope, content } of seedPlan(input.serviceMap)) {
    const existing: TemplateHead | null = await store.getTemplate(templateId);
    if (existing && existing.status !== TEMPLATE_STATUS.DRAFT) {
      report.push({ templateId, action: 'kept' });
      continue;
    }
    if (!input.apply) {
      report.push({ templateId, action: 'wouldPublish' });
      continue;
    }
    const head = existing ?? (await service.createTemplate(actor(), { templateId, name, scope, content: SEED_TEMPLATES[content] }));
    await service.publish(
      actor(),
      { templateId, expectedRevision: head.draftRevision, effectiveFrom: SEED_EFFECTIVE_FROM },
      { backdate: true },
    );
    report.push({ templateId, action: 'published' });
  }
  return { applied: input.apply, templates: report };
}

async function main() {
  const args = process.argv.slice(2);
  const mapIndex = args.indexOf('--service-map');
  if (!process.env.DYNAMODB_TABLE_NAME) throw new Error('DYNAMODB_TABLE_NAME is required');
  const report = await runSeed({ serviceMap: mapIndex >= 0 ? args[mapIndex + 1] : undefined, apply: args.includes('--apply') });
  console.log(JSON.stringify(report, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
      console.error(error);
    process.exitCode = 1;
  });
}
