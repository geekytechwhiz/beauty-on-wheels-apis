import { ChannelError, CHANNEL_ERROR_CODE } from '../errors/channel-error';
import { ConversationStore } from '../repositories/conversation.repository';
import { MetaWhatsAppProvider } from '../providers/meta-whatsapp.provider';
import {
  isMessagePurpose,
  isTemplateKey,
  MESSAGE_PURPOSE,
  missingTemplateVariables,
  TEMPLATE_REGISTRY,
  TemplateKey,
} from '../templates/registry';

export class OutboundMessageService {
  constructor(
    private readonly meta: Pick<MetaWhatsAppProvider, 'template'>,
    private readonly store: Pick<ConversationStore, 'getMarketingConsent'>,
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
    if (!definition.approved) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `Template is not approved: ${key}`, {
        metadata: { field: 'templateKey', templateKey: key },
      });
    }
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
    const missing = missingTemplateVariables(definition, variables);
    if (missing.length > 0) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `Missing template variables: ${missing.join(', ')}`, {
        metadata: { templateKey: key, missing },
      });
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
    const parameters = definition.requiredVariables.map((name) => ({ type: 'text' as const, text: variables[name] }));
    return this.meta.template(to, definition.metaName, language, parameters);
  }
}
