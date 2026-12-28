import { readFileSync } from 'fs';
import { join } from 'path';

import { VISIT_TRANSFER_KIND, VISIT_TRANSFER_STATUS } from '../types/visit-transfer.types';
import { VISIT_ASSIGNMENT_EVENT } from '../types/package-visit.types';

type Schema = Record<string, any>;

const openapi = JSON.parse(
  readFileSync(join(__dirname, '../../../../api-spec/OpenAPI/booking-service/openapi.json'), 'utf8'),
);
const schemas: Record<string, Schema> = openapi.components.schemas;
const sorted = (values: readonly string[]) => [...values].sort();
const values = (constants: Record<string, string>) => sorted(Object.values(constants));

describe('Phase 8.4 Booking contract (G-01, G-03, G-14, G-11)', () => {
  it('publishes transfer saga and assignment history routes', () => {
    const visit = '/vendors/{vendorId}/package-visits/{visitId}';
    expect(openapi.paths[`${visit}/reassign`]?.post).toBeDefined();
    expect(openapi.paths[`${visit}/reschedule`]?.post).toBeDefined();
    expect(openapi.paths[`${visit}/transfers/{operationId}`]?.get).toBeDefined();
    expect(openapi.paths[`${visit}/eligible-crews`]?.get).toBeDefined();
    expect(openapi.paths[`${visit}/assignment-history`]?.get).toBeDefined();
  });

  it('documents transfer kinds and statuses as the runtime emits them', () => {
    const operation = schemas.VisitTransferOperation.properties;
    expect(sorted(operation.kind.enum)).toEqual(values(VISIT_TRANSFER_KIND));
    expect(sorted(operation.status.enum)).toEqual(values(VISIT_TRANSFER_STATUS));
  });

  it('documents eligible-crew reason codes in camelCase', () => {
    const reason = schemas.VisitEligibleCrews.properties.crews.items.properties.reasonCode.enum as string[];
    expect(sorted(reason)).toEqual(sorted(['crewInactive', 'crewTooSmall', 'noCapacity', 'currentCrew']));
    for (const code of reason) expect(code).toMatch(/^[a-z][A-Za-z]*$/);
  });

  it('documents the persisted assignment-history event values (pre-existing legacy casing)', () => {
    const event = schemas.VisitAssignmentHistoryPage.properties.items.items.properties.event.enum;
    expect(sorted(event)).toEqual(values(VISIT_ASSIGNMENT_EVENT));
  });
});
