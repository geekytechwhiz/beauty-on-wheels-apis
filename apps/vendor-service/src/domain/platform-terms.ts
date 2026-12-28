/**
 * Versioned platform terms (Phase 8.4 G-09). The legal document is owned and hosted
 * outside this service; Vendor stores only which published version a vendor owner
 * accepted, when, and by whom. Nothing here authors or paraphrases legal content.
 */
export const PLATFORM_TERMS_STATUS = {
  NOT_CONFIGURED: 'notConfigured',
  ACCEPTANCE_REQUIRED: 'acceptanceRequired',
  ACCEPTED: 'accepted',
} as const;

export type PlatformTermsStatus = (typeof PLATFORM_TERMS_STATUS)[keyof typeof PLATFORM_TERMS_STATUS];

export const PLATFORM_TERMS_ENFORCEMENT = {
  /** Status is reported; dashboard access is unaffected. */
  ADVISORY: 'advisory',
  /** An ACTIVE vendor must accept the current version before opening the dashboard. */
  REQUIRED: 'required',
} as const;

export type PlatformTermsEnforcement =
  (typeof PLATFORM_TERMS_ENFORCEMENT)[keyof typeof PLATFORM_TERMS_ENFORCEMENT];

export const PLATFORM_TERMS_ACCEPTANCE_ENTITY = 'PlatformTermsAcceptance';

export interface PlatformTermsVersion {
  version: string;
  documentUrl: string;
  /** Hex SHA-256 of the published document, when supplied by the publisher. */
  documentSha256?: string;
  effectiveFrom?: string;
}

export interface PlatformTermsConfig {
  current: PlatformTermsVersion | null;
  enforcement: PlatformTermsEnforcement;
}

export interface PlatformTermsAcceptanceFields {
  platformTermsAcceptedVersion?: string;
  platformTermsAcceptedAt?: string;
  platformTermsAcceptedBy?: string;
}

const VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;

/** Reads publisher configuration. Any incomplete or malformed setting means not configured. */
export function platformTermsConfigFromEnv(source: NodeJS.ProcessEnv = process.env): PlatformTermsConfig {
  const version = source.PLATFORM_TERMS_CURRENT_VERSION?.trim() ?? '';
  const documentUrl = source.PLATFORM_TERMS_DOCUMENT_URL?.trim() ?? '';
  const sha = source.PLATFORM_TERMS_DOCUMENT_SHA256?.trim().toLowerCase() ?? '';
  const effectiveFrom = source.PLATFORM_TERMS_EFFECTIVE_FROM?.trim() ?? '';
  const enforcement = source.PLATFORM_TERMS_ENFORCEMENT?.trim() === PLATFORM_TERMS_ENFORCEMENT.REQUIRED
    ? PLATFORM_TERMS_ENFORCEMENT.REQUIRED
    : PLATFORM_TERMS_ENFORCEMENT.ADVISORY;
  const valid = VERSION.test(version) && isHttpsUrl(documentUrl) && (!sha || SHA256.test(sha));
  return {
    current: valid
      ? {
          version,
          documentUrl,
          ...(sha ? { documentSha256: sha } : {}),
          ...(/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom) ? { effectiveFrom } : {}),
        }
      : null,
    enforcement: valid ? enforcement : PLATFORM_TERMS_ENFORCEMENT.ADVISORY,
  };
}

export function platformTermsStatus(
  config: PlatformTermsConfig,
  vendor: PlatformTermsAcceptanceFields,
): PlatformTermsStatus {
  if (!config.current) return PLATFORM_TERMS_STATUS.NOT_CONFIGURED;
  return vendor.platformTermsAcceptedVersion === config.current.version
    ? PLATFORM_TERMS_STATUS.ACCEPTED
    : PLATFORM_TERMS_STATUS.ACCEPTANCE_REQUIRED;
}

/** True only when enforcement is required and the current version is not accepted. */
export function platformTermsBlockDashboard(
  config: PlatformTermsConfig,
  vendor: PlatformTermsAcceptanceFields,
): boolean {
  return config.enforcement === PLATFORM_TERMS_ENFORCEMENT.REQUIRED
    && platformTermsStatus(config, vendor) === PLATFORM_TERMS_STATUS.ACCEPTANCE_REQUIRED;
}

export function toPlatformTermsView(config: PlatformTermsConfig, vendor: PlatformTermsAcceptanceFields) {
  return {
    status: platformTermsStatus(config, vendor),
    enforcement: config.enforcement,
    current: config.current,
    accepted: vendor.platformTermsAcceptedVersion
      ? {
          version: vendor.platformTermsAcceptedVersion,
          ...(vendor.platformTermsAcceptedAt ? { acceptedAt: vendor.platformTermsAcceptedAt } : {}),
        }
      : null,
  };
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}
