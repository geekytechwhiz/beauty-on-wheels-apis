import { ChannelError, CHANNEL_ERROR_CODE } from '../errors/channel-error';
import type { MetaMessageTemplate } from '../providers/meta-whatsapp.provider';
import type { MetaTemplateComponent, MetaTemplateParameter } from './types';

const LANGUAGE = /^[a-z]{2}(?:_[A-Z]{2})?$/;
const META_TEMPLATE_NAME = /^[a-z0-9_]+$/;
const COMPONENT_TYPES = new Set(['header', 'body', 'button']);
const BUTTON_SUBTYPES = new Set(['quick_reply', 'url']);
const PARAMETER_TYPES = new Set(['text', 'currency', 'date_time', 'image', 'document', 'video', 'payload']);

export function isMetaTemplateName(value: string): boolean {
  return META_TEMPLATE_NAME.test(value.trim());
}

export function isInternalNotificationKey(value: string): boolean {
  return /^[A-Z][A-Z0-9_]*$/.test(value.trim());
}

export function assertLanguageCode(language: string): string {
  const code = language.trim();
  if (!LANGUAGE.test(code)) {
    throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `Unsupported language ${code}`, {
      metadata: { field: 'languageCode' },
    });
  }
  return code;
}

export function assertMetaTemplateName(name: string): string {
  const trimmed = name.trim();
  if (!isMetaTemplateName(trimmed)) {
    throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, 'Template name must be a Meta template name', {
      metadata: { field: 'templateName' },
    });
  }
  return trimmed;
}

export function parseDirectComponents(value: unknown): MetaTemplateComponent[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, 'components must be an array', {
      metadata: { field: 'components' },
    });
  }
  return value.map((entry, index) => parseComponent(entry, index));
}

export function componentsFromPositionalParameters(parameters: unknown): MetaTemplateComponent[] {
  if (parameters === undefined || parameters === null) return [];
  if (!Array.isArray(parameters)) return [];
  if (parameters.length === 0) return [];
  const body = parameters.map((entry, index) => {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `parameters[${index}] must be a string`, {
        metadata: { field: 'parameters' },
      });
    }
    return { type: 'text', text: entry };
  });
  return [{ type: 'body', parameters: body }];
}

export function countBodyParameters(components: MetaTemplateComponent[]): number {
  return components.find((component) => component.type === 'body')?.parameters?.length ?? 0;
}

export function expectedBodyParameterCount(template: MetaMessageTemplate): number | undefined {
  const body = template.components.find((component) => {
    if (!component || typeof component !== 'object' || Array.isArray(component)) return false;
    return String((component as { type?: unknown }).type).toUpperCase() === 'BODY';
  }) as { text?: unknown } | undefined;
  if (!body || typeof body.text !== 'string') return 0;
  const matches = body.text.match(/\{\{\s*[^}]+\s*\}\}/g);
  return matches?.length ?? 0;
}

export function findTemplate(
  templates: MetaMessageTemplate[],
  name: string,
  language: string,
): MetaMessageTemplate | undefined {
  return templates.find((template) => template.name === name && template.language === language)
    ?? templates.find((template) => template.name === name);
}

function parseComponent(value: unknown, index: number): MetaTemplateComponent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `components[${index}] must be an object`, {
      metadata: { field: 'components' },
    });
  }
  const record = value as Record<string, unknown>;
  const type = typeof record.type === 'string' ? record.type.trim().toLowerCase() : '';
  if (!COMPONENT_TYPES.has(type)) {
    throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `components[${index}].type is invalid`, {
      metadata: { field: 'components' },
    });
  }
  const component: MetaTemplateComponent = { type: type as MetaTemplateComponent['type'] };
  if (type === 'button') {
    const subType = typeof record.sub_type === 'string' ? record.sub_type.trim().toLowerCase() : '';
    if (!BUTTON_SUBTYPES.has(subType)) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `components[${index}].sub_type is invalid`, {
        metadata: { field: 'components' },
      });
    }
    const buttonIndex = typeof record.index === 'number' ? String(record.index) : typeof record.index === 'string' ? record.index.trim() : '';
    if (!/^[0-9]$/.test(buttonIndex)) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `components[${index}].index is invalid`, {
        metadata: { field: 'components' },
      });
    }
    component.sub_type = subType as 'quick_reply' | 'url';
    component.index = buttonIndex;
  }
  if (record.parameters !== undefined) {
    if (!Array.isArray(record.parameters)) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `components[${index}].parameters must be an array`, {
        metadata: { field: 'components' },
      });
    }
    component.parameters = record.parameters.map((parameter, parameterIndex) => parseParameter(parameter, index, parameterIndex));
  }
  return component;
}

function parseParameter(value: unknown, componentIndex: number, parameterIndex: number): MetaTemplateParameter {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `components[${componentIndex}].parameters[${parameterIndex}] must be an object`, {
      metadata: { field: 'components' },
    });
  }
  const record = value as Record<string, unknown>;
  const type = typeof record.type === 'string' ? record.type.trim().toLowerCase() : '';
  if (!PARAMETER_TYPES.has(type)) {
    throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `components[${componentIndex}].parameters[${parameterIndex}].type is invalid`, {
      metadata: { field: 'components' },
    });
  }
  const parameter: MetaTemplateParameter = { type };
  if (typeof record.parameter_name === 'string' && record.parameter_name.trim()) {
    parameter.parameter_name = record.parameter_name.trim();
  }
  if (type === 'text') {
    if (typeof record.text !== 'string' || !record.text.trim()) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `components[${componentIndex}].parameters[${parameterIndex}].text is required`, {
        metadata: { field: 'components' },
      });
    }
    parameter.text = record.text;
  }
  if (type === 'payload') {
    if (typeof record.payload !== 'string' || !record.payload.trim()) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `components[${componentIndex}].parameters[${parameterIndex}].payload is required`, {
        metadata: { field: 'components' },
      });
    }
    parameter.payload = record.payload;
  }
  if (type === 'image' || type === 'document' || type === 'video') {
    const media = record[type];
    if (!media || typeof media !== 'object' || Array.isArray(media)) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `components[${componentIndex}].parameters[${parameterIndex}].${type} is required`, {
        metadata: { field: 'components' },
      });
    }
    const mediaRecord = media as Record<string, unknown>;
    const link = typeof mediaRecord.link === 'string' ? mediaRecord.link.trim() : '';
    const id = typeof mediaRecord.id === 'string' ? mediaRecord.id.trim() : '';
    if (!link && !id) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `components[${componentIndex}].parameters[${parameterIndex}].${type} requires link or id`, {
        metadata: { field: 'components' },
      });
    }
    parameter[type] = { ...(link ? { link } : {}), ...(id ? { id } : {}) };
  }
  return parameter;
}
