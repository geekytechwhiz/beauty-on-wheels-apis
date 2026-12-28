import {
  getPlatformPackagesRepository,
  type PlatformPackageRecord,
  type PlatformPackageStatus,
  type PlatformPackagesRepository,
} from '../repositories/platform-packages.repository';

export const PACKAGE_STATUS_LOOKUP_MAX_IDS = 50;

const PACKAGE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export class PackageStatusLookupError extends Error {
  readonly code = 'VALIDATION_ERROR';
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'PackageStatusLookupError';
  }
}

export interface PackageStatusEntry {
  packageId: string;
  exists: boolean;
  status?: PlatformPackageStatus;
  published: boolean;
  /** Most demanding visit of the package; absent when no included service has a duration. */
  workload?: { visitDurationMinutes: number; requiredWorkers: number };
}

/** Capacity planning input for Vendor: a team that can do the longest visit can do every visit. */
function workloadOf(record: Pick<PlatformPackageRecord, 'includedServices'>): PackageStatusEntry['workload'] {
  const services = (record.includedServices ?? []).filter((item) => Number.isInteger(item.durationMinutes) && item.durationMinutes > 0);
  if (services.length === 0) return undefined;
  return {
    visitDurationMinutes: Math.max(...services.map((item) => item.durationMinutes)),
    requiredWorkers: Math.max(...services.map((item) => item.requiredWorkers ?? 1)),
  };
}

/**
 * Existence and publication state for package ids, for trusted service callers
 * that validate references (Vendor capability and commitment scopes) and check that a
 * team can deliver a package. Returns no pricing, revisions or sales controls.
 */
export class PackageStatusService {
  constructor(private readonly repository: Pick<PlatformPackagesRepository, 'getPackage'> = getPlatformPackagesRepository()) {}

  async lookup(input: { packageIds?: unknown }): Promise<{ packages: PackageStatusEntry[] }> {
    if (!Array.isArray(input.packageIds) || input.packageIds.length === 0) {
      throw new PackageStatusLookupError('packageIds must be a non-empty array');
    }
    if (input.packageIds.length > PACKAGE_STATUS_LOOKUP_MAX_IDS) {
      throw new PackageStatusLookupError(`At most ${PACKAGE_STATUS_LOOKUP_MAX_IDS} packageIds may be checked at once`);
    }
    const ids = [...new Set(input.packageIds.map((id) => (typeof id === 'string' ? id.trim() : '')))];
    if (ids.some((id) => !PACKAGE_ID.test(id))) {
      throw new PackageStatusLookupError('packageIds must be catalog package ids');
    }
    const packages = await Promise.all(
      ids.map(async (packageId): Promise<PackageStatusEntry> => {
        const record = await this.repository.getPackage(packageId);
        if (!record) return { packageId, exists: false, published: false };
        const workload = workloadOf(record);
        return {
          packageId,
          exists: true,
          status: record.status,
          published: record.status === 'published',
          ...(workload ? { workload } : {}),
        };
      }),
    );
    return { packages };
  }
}

let service: PackageStatusService | undefined;

export function getPackageStatusService(): PackageStatusService {
  service ??= new PackageStatusService();
  return service;
}
