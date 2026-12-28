import { readFileSync } from 'fs';
import { join } from 'path';

import { STAFF_AVAILABILITY_STATUS, STAFF_UNAVAILABILITY_REASON } from './staff-availability';
import {
  CAPACITY_READINESS_REASON,
  CAPACITY_READINESS_STATUS,
} from '../capacity-inventory/domain/capacity-readiness';
import { OBLIGATION_COVERAGE, POOL_GENERATION_STATUS } from '../capacity-inventory/domain/constants';

type Schema = Record<string, any>;

const ROOT = join(__dirname, '../../../..');
const load = (service: string) =>
  JSON.parse(readFileSync(join(ROOT, `api-spec/OpenAPI/${service}/openapi.json`), 'utf8'));
const availability = load('availability-service');
const bff = load('partner-bff');
const schemas: Record<string, Schema> = availability.components.schemas;

const sorted = (values: readonly string[]) => [...values].sort();
const values = (constants: Record<string, string>) => sorted(Object.values(constants));

describe('Phase 8.4 Availability contract (G-02, G-06, G-11)', () => {
  it('publishes staff and manager availability routes', () => {
    expect(availability.paths['/staff/me/availability']?.get).toBeDefined();
    expect(availability.paths['/staff/me/availability/{date}']?.get).toBeDefined();
    expect(availability.paths['/staff/me/availability/{date}']?.put).toBeDefined();
    expect(availability.paths['/vendors/{vendorId}/staff-availability']?.get).toBeDefined();
  });

  it('documents camelCase availability values that match runtime constants', () => {
    expect(sorted(schemas.StaffAvailabilityDay.properties.status.enum)).toEqual(values(STAFF_AVAILABILITY_STATUS));
    expect(sorted(schemas.StaffAvailabilityDay.properties.reason.enum)).toEqual(values(STAFF_UNAVAILABILITY_REASON));
    expect(sorted(schemas.StaffAvailabilityDeclaration.properties.status.enum)).toEqual(
      sorted([STAFF_AVAILABILITY_STATUS.AVAILABLE, STAFF_AVAILABILITY_STATUS.UNAVAILABLE]),
    );
  });

  it('keeps notConfirmed derived: clients can never declare it', () => {
    expect(schemas.StaffAvailabilityDeclaration.properties.status.enum).not.toContain(
      STAFF_AVAILABILITY_STATUS.NOT_CONFIRMED,
    );
  });

  it('BFF capacity readiness documents the exact Availability readiness vocabulary', () => {
    const readiness = bff.components.schemas.VendorCapacityReadinessResponse.properties;
    expect(bff.paths['/partner/{vendorId}/capacity-readiness']?.get).toBeDefined();
    expect(sorted(readiness.status.enum)).toEqual(values(CAPACITY_READINESS_STATUS));
    expect(sorted(readiness.reasonCodes.items.enum)).toEqual(values(CAPACITY_READINESS_REASON));
    const pool = readiness.pools.items.properties;
    expect(sorted(pool.generationStatus.enum)).toEqual(values(POOL_GENERATION_STATUS));
    expect(sorted(pool.obligationCoverage.enum)).toEqual(values(OBLIGATION_COVERAGE));
    expect(sorted(pool.readiness.properties.status.enum)).toEqual(
      values(CAPACITY_READINESS_STATUS).filter((status) => status !== CAPACITY_READINESS_STATUS.NOT_CONFIGURED),
    );
  });
});
