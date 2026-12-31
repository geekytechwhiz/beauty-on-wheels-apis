export const PARAMETER_FORMAT = {
  POSITIONAL: 'positional',
  NAMED: 'named',
} as const;
export type ParameterFormat = (typeof PARAMETER_FORMAT)[keyof typeof PARAMETER_FORMAT];

export interface TemplateParameterSource {
  type: 'text' | 'payload' | 'image' | 'document' | 'video';
  /** Canonical notification-context field. */
  source: string;
  /** Required when the Meta template uses named parameters. */
  parameterName?: string;
}

export interface TemplateButtonDefinition {
  index: number;
  subType: 'quick_reply' | 'url';
  parameters: TemplateParameterSource[];
}

export interface MetaTemplateParameter {
  type: string;
  text?: string;
  payload?: string;
  parameter_name?: string;
  image?: { link?: string; id?: string };
  document?: { link?: string; id?: string };
  video?: { link?: string; id?: string };
}

export interface MetaTemplateComponent {
  type: 'header' | 'body' | 'button';
  sub_type?: 'quick_reply' | 'url';
  index?: string;
  parameters?: MetaTemplateParameter[];
}
