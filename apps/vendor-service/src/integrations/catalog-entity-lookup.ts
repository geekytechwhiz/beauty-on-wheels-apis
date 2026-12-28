import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { BaseError, ValidationError } from '@api-hub/utils';

import { env } from '../configs/env.config';

export interface CatalogServiceCheck {
  serviceId: string;
  categoryId: string;
  enabled: boolean;
}

export interface CatalogPackageCheck {
  packageId: string;
  enabled: boolean;
}

export interface CatalogEntityLookup {
  assertServicesExist(
    services: readonly CatalogServiceCheck[],
    authorizationHeader?: string,
  ): Promise<void>;
  /**
   * Package references are validated service-to-service (IAM invoke); the caller's
   * token is never forwarded, so vendor users need no Catalog admin access.
   */
  assertPackagesExist(
    packages: readonly CatalogPackageCheck[],
    authorizationHeader?: string,
  ): Promise<void>;
  /** Longest visit and largest group over the offerings, so every one of them fits a planned slot. */
  packageWorkload(packageIds: readonly string[]): Promise<PackageWorkload>;
}

export interface PackageWorkload {
  visitDurationMinutes: number;
  requiredWorkers: number;
}

/** Catalog could not answer (outage, throttling, invocation failure). Safe to retry. */
export class CatalogUnavailableError extends BaseError {
  constructor(message = 'Catalog service could not validate the mapping') {
    super(message, 503, 'CATALOG_UNAVAILABLE', undefined, { retryable: true });
    this.name = 'CatalogUnavailableError';
  }
}

/** This deployment cannot reach Catalog as configured. Retrying will not help. */
export class CatalogMisconfiguredError extends BaseError {
  constructor(message: string) {
    super(message, 500, 'DEPENDENCY_MISCONFIGURED', undefined, { retryable: false });
    this.name = 'CatalogMisconfiguredError';
  }
}

const PACKAGE_STATUS_BATCH = 50;

interface PackageStatusEntry {
  packageId: string;
  exists: boolean;
  status?: string;
  published: boolean;
  workload?: PackageWorkload;
}

function catalogBaseUrl(): string {
  const base = env.CATALOG_BASE_URL.trim().replace(/\/$/, '');
  if (!base) {
    throw new CatalogMisconfiguredError(
      'CATALOG_BASE_URL is not configured; catalog mappings cannot be validated',
    );
  }
  return base;
}

async function readActiveFlag(response: Response): Promise<boolean | undefined> {
  try {
    const body = (await response.json()) as {
      active?: unknown;
      data?: { active?: unknown; status?: unknown };
      status?: unknown;
    };
    if (typeof body?.active === 'boolean') {
      return body.active;
    }
    if (typeof body?.data?.active === 'boolean') {
      return body.data.active;
    }
    const status = body?.data?.status ?? body?.status;
    if (status === 'published') {
      return true;
    }
    if (typeof status === 'string') {
      return false;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export class CatalogEntityLookupClient implements CatalogEntityLookup {
  constructor(private readonly lambda: Pick<LambdaClient, 'send'> = new LambdaClient({})) {}

  async assertServicesExist(
    services: readonly CatalogServiceCheck[],
    authorizationHeader?: string,
  ): Promise<void> {
    if (services.length === 0) {
      return;
    }
    const base = catalogBaseUrl();
    await Promise.all(
      services.map(async (service) => {
        let response: Response;
        try {
          response = await fetch(`${base}/offerings/${encodeURIComponent(service.serviceId)}`, {
            method: 'GET',
            headers: authorizationHeader ? { Authorization: authorizationHeader } : undefined,
            signal: AbortSignal.timeout(4000),
          });
        } catch {
          throw new CatalogUnavailableError();
        }
        if (response.status === 404) {
          throw new ValidationError(`Unknown catalog service: ${service.serviceId}`);
        }
        if (!response.ok) {
          throw new CatalogUnavailableError();
        }
        if (service.enabled && (await readActiveFlag(response)) === false) {
          throw new ValidationError(`Catalog service is not active: ${service.serviceId}`);
        }
      }),
    );
  }

  async assertPackagesExist(packages: readonly CatalogPackageCheck[]): Promise<void> {
    if (packages.length === 0) {
      return;
    }
    const statuses = await this.packageStatuses(packages.map((pkg) => pkg.packageId));
    for (const pkg of packages) {
      const entry = statuses.get(pkg.packageId);
      if (!entry) {
        throw new CatalogUnavailableError('Catalog did not report every requested package');
      }
      if (!entry.exists) {
        throw new ValidationError(`Unknown catalog package: ${pkg.packageId}`);
      }
      if (pkg.enabled && !entry.published) {
        throw new ValidationError(`Catalog package is not published: ${pkg.packageId}`);
      }
    }
  }

  async packageWorkload(packageIds: readonly string[]): Promise<PackageWorkload> {
    const statuses = await this.packageStatuses(packageIds);
    const workloads = packageIds.map((packageId) => {
      const workload = statuses.get(packageId)?.workload;
      if (!workload || workload.visitDurationMinutes < 1) {
        throw new ValidationError(`Catalog package has no service duration: ${packageId}`, [{
          code: 'PACKAGE_DURATION_REQUIRED',
          field: 'packageScope.offeringId',
          message: 'Set the duration of every included service before planning workforce capacity',
        }]);
      }
      return workload;
    });
    return {
      visitDurationMinutes: Math.max(...workloads.map((item) => item.visitDurationMinutes)),
      requiredWorkers: Math.max(...workloads.map((item) => item.requiredWorkers)),
    };
  }

  private async packageStatuses(packageIds: readonly string[]): Promise<Map<string, PackageStatusEntry>> {
    const functionName = env.CATALOG_PACKAGE_STATUS_FUNCTION.trim();
    if (!functionName) {
      throw new CatalogMisconfiguredError(
        'CATALOG_PACKAGE_STATUS_FUNCTION is not configured; package references cannot be validated',
      );
    }
    const ids = [...new Set(packageIds)];
    const statuses = new Map<string, PackageStatusEntry>();
    for (let index = 0; index < ids.length; index += PACKAGE_STATUS_BATCH) {
      for (const entry of await this.invoke(functionName, ids.slice(index, index + PACKAGE_STATUS_BATCH))) {
        statuses.set(entry.packageId, entry);
      }
    }
    return statuses;
  }

  private async invoke(functionName: string, packageIds: string[]): Promise<PackageStatusEntry[]> {
    let output;
    try {
      // Lambda invoke, not DynamoDB. The shared lint rule treats every client.send() call as a table access.
      // eslint-disable-next-line mvrx/no-direct-dynamodb
      output = await this.lambda.send(new InvokeCommand({
        FunctionName: functionName,
        InvocationType: 'RequestResponse',
        Payload: Buffer.from(JSON.stringify({ packageIds })),
      }));
    } catch (error) {
      const name = (error as { name?: string })?.name ?? '';
      if (name === 'ResourceNotFoundException' || name === 'AccessDeniedException') {
        throw new CatalogMisconfiguredError(`Catalog package status function cannot be invoked (${name})`);
      }
      throw new CatalogUnavailableError();
    }
    if (output.FunctionError) {
      throw new CatalogUnavailableError();
    }
    let decoded: { data?: { packages?: unknown }; error?: { code?: string; message?: string } };
    try {
      decoded = output.Payload ? JSON.parse(Buffer.from(output.Payload).toString('utf8')) : {};
    } catch {
      throw new CatalogUnavailableError();
    }
    if (decoded.error) {
      if (decoded.error.code === 'VALIDATION_ERROR') {
        throw new ValidationError(decoded.error.message ?? 'Invalid catalog package reference');
      }
      throw new CatalogUnavailableError();
    }
    if (!Array.isArray(decoded.data?.packages)) {
      throw new CatalogUnavailableError();
    }
    return decoded.data.packages as PackageStatusEntry[];
  }
}

let lookup: CatalogEntityLookup | undefined;

export function getCatalogEntityLookup(): CatalogEntityLookup {
  if (!lookup) {
    lookup = new CatalogEntityLookupClient();
  }
  return lookup;
}
