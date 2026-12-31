import { ChannelError, CHANNEL_ERROR_CODE } from '../errors/channel-error';
import type { WhatsAppTemplateDefinition } from './registry';
import { PARAMETER_FORMAT, type MetaTemplateComponent, type MetaTemplateParameter, type TemplateParameterSource } from './types';

const LANGUAGE = /^[a-z]{2}(?:_[A-Z]{2})?$/;

export function assertLanguage(definition: WhatsAppTemplateDefinition, language: string): string {
  const code = language.trim();
  if (!LANGUAGE.test(code) || !definition.supportedLanguages.includes(code)) {
    throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `Unsupported language ${code} for template ${definition.key}`, {
      metadata: { field: 'locale', templateKey: definition.key },
    });
  }
  return code;
}

export function mapContextToVariables(
  definition: WhatsAppTemplateDefinition,
  context: Record<string, string>,
): Record<string, string> {
  const sources = [
    ...(definition.headerParameters ?? []),
    ...(definition.bodyParameters ?? []),
    ...(definition.buttons ?? []).flatMap((button) => button.parameters),
  ];
  const variables: Record<string, string> = { ...context };
  for (const parameter of sources) {
    const value = context[parameter.source];
    if (value !== undefined) variables[parameter.source] = value;
  }
  return variables;
}

export function buildTemplateComponents(
  definition: WhatsAppTemplateDefinition,
  variables: Record<string, string>,
): MetaTemplateComponent[] {
  const components: MetaTemplateComponent[] = [];
  if (definition.headerParameters?.length) {
    components.push({ type: 'header', parameters: definition.headerParameters.map((item) => toParameter(definition, item, variables)) });
  }
  const body = definition.bodyParameters ?? definition.requiredVariables.map((source) => ({ type: 'text' as const, source }));
  if (body.length > 0) {
    components.push({ type: 'body', parameters: body.map((item) => toParameter(definition, item, variables)) });
  }
  for (const button of definition.buttons ?? []) {
    if (!Number.isInteger(button.index) || button.index < 0 || button.index > 9) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `Invalid button index ${button.index}`, {
        metadata: { field: 'buttons', templateKey: definition.key },
      });
    }
    if (button.subType !== 'quick_reply' && button.subType !== 'url') {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `Invalid button subtype ${button.subType}`, {
        metadata: { field: 'buttons', templateKey: definition.key },
      });
    }
    components.push({
      type: 'button',
      sub_type: button.subType,
      index: String(button.index),
      parameters: button.parameters.map((item) => toParameter(definition, item, variables)),
    });
  }
  return components;
}

export function validateTemplateSend(
  definition: WhatsAppTemplateDefinition,
  variables: Record<string, string>,
  language: string,
): void {
  if (!definition.enabled) {
    throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `Template is disabled pending an approved Meta template: ${definition.key}`, {
      metadata: { field: 'templateKey', templateKey: definition.key },
    });
  }
  if (!definition.approved || !definition.metaName.trim()) {
    throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `Template is not approved: ${definition.key}`, {
      metadata: { field: 'templateKey', templateKey: definition.key },
    });
  }
  assertLanguage(definition, language);
  const missing = definition.requiredVariables.filter((name) => !variables[name]?.trim());
  if (missing.length > 0) {
    throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `Missing template variables: ${missing.join(', ')}`, {
      metadata: { templateKey: definition.key, missing },
    });
  }
  const bodyCount = (definition.bodyParameters ?? definition.requiredVariables).length;
  if (bodyCount !== definition.requiredVariables.length && definition.bodyParameters) {
    const sources = definition.bodyParameters.map((item) => item.source);
    if (sources.join() !== definition.requiredVariables.join()) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, 'Template parameter mapping does not match required variables', {
        metadata: { templateKey: definition.key },
      });
    }
  }
  if (definition.parameterFormat === PARAMETER_FORMAT.NAMED) {
    for (const parameter of definition.bodyParameters ?? []) {
      if (!parameter.parameterName?.trim()) {
        throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `Named parameter is missing for ${parameter.source}`, {
          metadata: { templateKey: definition.key, field: parameter.source },
        });
      }
    }
  }
}

function toParameter(
  definition: WhatsAppTemplateDefinition,
  source: TemplateParameterSource,
  variables: Record<string, string>,
): MetaTemplateParameter {
  const value = variables[source.source]?.trim() ?? '';
  if (!value) {
    throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `Missing template variable: ${source.source}`, {
      metadata: { templateKey: definition.key, field: source.source },
    });
  }
  if (source.type === 'payload') return { type: 'payload', payload: value };
  if (source.type === 'image') return { type: 'image', image: { link: value } };
  if (source.type === 'document') return { type: 'document', document: { link: value } };
  if (source.type === 'video') return { type: 'video', video: { link: value } };
  return {
    type: 'text',
    text: value,
    ...(definition.parameterFormat === PARAMETER_FORMAT.NAMED && source.parameterName
      ? { parameter_name: source.parameterName }
      : {}),
  };
}
