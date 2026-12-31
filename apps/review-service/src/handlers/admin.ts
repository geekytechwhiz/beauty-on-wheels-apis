import { createdResponse, withApiHandler } from '@api-hub/middleware';
import type { LambdaRequest } from '@api-hub/utils';

import { paged } from '../http/cursor';
import { actorOf, requireAdmin } from '../http/request';
import {
  parseArchive,
  parseCreateTemplate,
  parsePage,
  parsePolicyScope,
  parsePublish,
  parseSaveDraft,
  parseSavePolicy,
  parseTemplateVersion,
} from '../schemas/requests.schema';
import { getConfigurationService } from '../services/configuration.service';

export const handleListTemplates = withApiHandler(
  { operation: 'listReviewTemplates' },
  async (request: LambdaRequest) => {
    const userId = requireAdmin(request);
    return paged({ list: 'templates', userId }, parsePage(request), (page) => getConfigurationService().listTemplates(page));
  },
);

export const handleCreateTemplate = withApiHandler(
  { operation: 'createReviewTemplate', useLegacyResponseFormat: true },
  async (request: LambdaRequest) => {
    const actor = actorOf(request, requireAdmin(request));
    const template = await getConfigurationService().createTemplate(actor, parseCreateTemplate(request));
    return createdResponse(template, undefined, { correlationId: request.context.correlationId });
  },
);

export const handleGetTemplateVersion = withApiHandler(
  { operation: 'getReviewTemplateVersion' },
  async (request: LambdaRequest) => {
    requireAdmin(request);
    const { templateId, version } = parseTemplateVersion(request);
    return getConfigurationService().getVersion(templateId, version);
  },
);

export const handleSaveTemplateDraft = withApiHandler(
  { operation: 'saveReviewTemplateDraft' },
  async (request: LambdaRequest) => {
    const actor = actorOf(request, requireAdmin(request));
    return getConfigurationService().saveDraft(actor, parseSaveDraft(request));
  },
);

export const handlePublishTemplate = withApiHandler(
  { operation: 'publishReviewTemplate' },
  async (request: LambdaRequest) => {
    const actor = actorOf(request, requireAdmin(request));
    return getConfigurationService().publish(actor, parsePublish(request));
  },
);

export const handleArchiveTemplate = withApiHandler(
  { operation: 'archiveReviewTemplate' },
  async (request: LambdaRequest) => {
    const actor = actorOf(request, requireAdmin(request));
    return getConfigurationService().archive(actor, parseArchive(request));
  },
);

export const handleGetPolicy = withApiHandler(
  { operation: 'getReviewPolicy' },
  async (request: LambdaRequest) => {
    requireAdmin(request);
    return getConfigurationService().getPolicy(parsePolicyScope(request));
  },
);

export const handleSavePolicy = withApiHandler(
  { operation: 'saveReviewPolicy' },
  async (request: LambdaRequest) => {
    const actor = actorOf(request, requireAdmin(request));
    return getConfigurationService().savePolicy(actor, parseSavePolicy(request));
  },
);
