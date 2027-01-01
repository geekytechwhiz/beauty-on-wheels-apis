import { createChildLogger, createLogger } from '@api-hub/observability';
import { ChannelError, CHANNEL_ERROR_CODE, isChannelError } from '../errors/channel-error';
import { MetaMessageTemplate, MetaWhatsAppProvider } from '../providers/meta-whatsapp.provider';
import { expectedBodyParameterCount, findTemplate } from './direct';
import type { MetaTemplateComponent } from './types';

const logger = createChildLogger(createLogger({ service: 'whatsapp-channel-service', redactPII: true }), {
  component: 'whatsapp-template-catalog',
});

export interface TemplateLookupResult {
  verified: boolean;
  template?: MetaMessageTemplate;
  unavailableReason?: string;
  requestedName?: string;
}

export class TemplateCatalog {
  private cache?: { expiresAt: number; templates: MetaMessageTemplate[] };

  constructor(
    private readonly meta: Pick<MetaWhatsAppProvider, 'listMessageTemplates'>,
    private readonly ttlMs: number,
  ) {}

  async list(refresh = false): Promise<MetaMessageTemplate[]> {
    if (!refresh && this.cache && this.cache.expiresAt > Date.now()) {
      return this.cache.templates;
    }
    const templates = await this.meta.listMessageTemplates();
    this.cache = { templates, expiresAt: Date.now() + this.ttlMs };
    logger.info({ event: 'whatsapp_template_inventory_refreshed', count: templates.length });
    return templates;
  }

  async get(name: string, language?: string, refresh = false): Promise<MetaMessageTemplate | undefined> {
    const templates = await this.list(refresh);
    if (language) return templates.find((template) => template.name === name && template.language === language);
    return templates.find((template) => template.name === name);
  }

  async lookupForSend(name: string, language: string, refresh = false): Promise<TemplateLookupResult> {
    try {
      const templates = await this.list(refresh);
      return { verified: true, template: findTemplate(templates, name, language), requestedName: name };
    } catch (error) {
      if (isChannelError(error) && (error.code === CHANNEL_ERROR_CODE.AUTHENTICATION_ERROR || error.code === CHANNEL_ERROR_CODE.AUTHORIZATION_ERROR)) {
        throw error;
      }
      const reason = isChannelError(error) ? error.code : error instanceof Error ? error.name : 'Error';
      logger.warn({ event: 'whatsapp_template_inventory_unavailable', reason, templateName: name });
      return { verified: false, unavailableReason: reason, requestedName: name };
    }
  }

  validateDirectSend(lookup: TemplateLookupResult, language: string, components: MetaTemplateComponent[]): void {
    if (!lookup.verified) return;
    const template = lookup.template;
    if (!template) {
      throw new ChannelError(
        CHANNEL_ERROR_CODE.NOT_FOUND,
        lookup.requestedName
          ? `Meta template was not found on the configured WhatsApp Business Account: ${lookup.requestedName}`
          : 'Meta template was not found on the configured WhatsApp Business Account',
        { metadata: { field: 'templateName', templateName: lookup.requestedName } },
      );
    }
    if (template.status.toUpperCase() !== 'APPROVED') {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `Meta template is not approved: ${template.name}`, {
        metadata: { field: 'templateName', status: template.status },
      });
    }
    if (template.language !== language) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `Meta template language ${template.language} does not match ${language}`, {
        metadata: { field: 'languageCode', templateName: template.name },
      });
    }
    const expected = expectedBodyParameterCount(template);
    const actual = components.find((component) => component.type === 'body')?.parameters?.length ?? 0;
    if (expected !== undefined && expected !== actual) {
      throw new ChannelError(
        CHANNEL_ERROR_CODE.VALIDATION_ERROR,
        `Template ${template.name} requires ${expected} body parameters`,
        { metadata: { field: 'components', templateName: template.name, expected, actual } },
      );
    }
  }
}
