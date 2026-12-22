import type {
  CatalogAllocationRequirements,
  CatalogRequirementsClient,
  CatalogRequirementsQuery,
} from '../integrations/catalog-requirements.client';

export function buildRequirements(overrides: Partial<CatalogAllocationRequirements> = {}): CatalogAllocationRequirements {
  return {
    schemaVersion: 1,
    packageId: 'offering-1',
    packageRevision: 3,
    name: 'Weekly wash',
    categoryId: 'car-wash',
    billingPeriod: 'monthly',
    vehicleType: 'sedan',
    visitWindow: {
      visitWindowId: 'morning',
      label: 'Morning',
      allDay: false,
      startTime: '09:00',
      endTime: '13:00',
      preferredDays: ['MON', 'WED', 'FRI'],
    },
    services: [{ serviceId: 'exterior-wash', name: 'Exterior wash', categoryId: 'car-wash', visitsPerPeriod: 4, durationMinutes: 45 }],
    sales: { communityId: 'community-1', vendorId: 'vendor-1', fulfilmentVendorIds: ['vendor-1'], capacityCommitmentIds: [] },
    ...overrides,
  };
}

export class FakeCatalog implements CatalogRequirementsClient {
  calls: CatalogRequirementsQuery[] = [];

  constructor(public requirements: CatalogAllocationRequirements = buildRequirements()) {}

  async resolve(query: CatalogRequirementsQuery): Promise<CatalogAllocationRequirements> {
    this.calls.push(query);
    return { ...this.requirements, packageId: query.packageId, vehicleType: query.vehicleType };
  }
}

let sequence = 0;

/** Deterministic ids keep manifests and reservations readable in failures. */
export function sequentialIds(prefix = 'id'): () => string {
  return () => {
    sequence += 1;
    return `${prefix}-${String(sequence).padStart(6, '0')}`;
  };
}
