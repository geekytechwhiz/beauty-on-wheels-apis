import { ChannelError, CHANNEL_ERROR_CODE } from '../errors/channel-error';
import { ConversationStore } from '../repositories/conversation.repository';
import { MetaWhatsAppProvider } from '../providers/meta-whatsapp.provider';
import { TemplateCatalog } from '../templates/catalog';
import { countBodyParameters } from '../templates/direct';
import { buildTemplateComponents, mapContextToVariables, validateTemplateSend } from '../templates/payload';
import {
  isMessagePurpose,
  isTemplateKey,
  MESSAGE_PURPOSE,
  TEMPLATE_REGISTRY,
  TemplateKey,
} from '../templates/registry';
import type { MetaTemplateComponent } from '../templates/types';

export class OutboundMessageService {
  constructor(
    private readonly meta: Pick<MetaWhatsAppProvider, 'template'> & Partial<Pick<MetaWhatsAppProvider, 'sendTemplate'>>,
    private readonly store: Pick<ConversationStore, 'getMarketingConsent'>,
    private readonly catalog?: TemplateCatalog,
  ) {}

  async sendTemplate(
    to: string,
    key: TemplateKey,
    variables: Record<string, string>,
    options?: { purpose?: string; locale?: string },
  ): Promise<{ messageId: string }> {
    if (!isTemplateKey(key)) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `Unknown template key: ${key}`, {
        metadata: { field: 'templateKey' },
      });
    }
    const definition = TEMPLATE_REGISTRY[key];
    if (options?.purpose) {
      if (!isMessagePurpose(options.purpose)) {
        throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, 'Unsupported message purpose', {
          metadata: { field: 'purpose' },
        });
      }
      if (options.purpose !== definition.purpose) {
        throw new ChannelError(
          CHANNEL_ERROR_CODE.VALIDATION_ERROR,
          `Template ${key} does not match purpose ${options.purpose}`,
          { metadata: { field: 'purpose', templateKey: key } },
        );
      }
    }
    if (definition.marketing || definition.purpose === MESSAGE_PURPOSE.MARKETING) {
      const optedIn = await this.store.getMarketingConsent(to);
      if (!optedIn) {
        throw new ChannelError(CHANNEL_ERROR_CODE.AUTHORIZATION_ERROR, 'Marketing consent is required', {
          metadata: { templateKey: key },
        });
      }
    }
    const language = options?.locale?.trim() || definition.language;
    const mapped = mapContextToVariables(definition, variables);
    validateTemplateSend(definition, mapped, language);
    const components = buildTemplateComponents(definition, mapped);
    if (this.meta.sendTemplate) {
      return this.meta.sendTemplate(to, definition.metaName, language, components);
    }
    const body = components.find((component) => component.type === 'body')?.parameters ?? [];
    return this.meta.template(
      to,
      definition.metaName,
      language,
      body.map((parameter) => ({ type: 'text' as const, text: parameter.text ?? '' })),
    );
  }

  async sendDirectTemplate(
    to: string,
    templateName: string,
    language: string,
    components: MetaTemplateComponent[],
    options?: { purpose?: string },
  ): Promise<{ messageId: string; category?: string; parameterCount: number }> {
    if (options?.purpose) {
      if (!isMessagePurpose(options.purpose)) {
        throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, 'Unsupported message purpose', {
          metadata: { field: 'purpose' },
        });
      }
    }
    let category: string | undefined;
    if (this.catalog) {
      const lookup = await this.catalog.lookupForSend(templateName, language);
      this.catalog.validateDirectSend(lookup, language, components);
      category = lookup.template?.category;
    }
    const marketing = options?.purpose === MESSAGE_PURPOSE.MARKETING || category?.toUpperCase() === 'MARKETING';
    if (marketing) {
      const optedIn = await this.store.getMarketingConsent(to);
      if (!optedIn) {
        throw new ChannelError(CHANNEL_ERROR_CODE.AUTHORIZATION_ERROR, 'Marketing consent is required', {
          metadata: { templateName },
        });
      }
    }
    if (!this.meta.sendTemplate) {
      throw new ChannelError(CHANNEL_ERROR_CODE.INTERNAL_ERROR, 'WhatsApp template sender is not configured');
    }
    const result = await this.meta.sendTemplate(to, templateName, language, components);
    return { ...result, category, parameterCount: countBodyParameters(components) };
  }
}
