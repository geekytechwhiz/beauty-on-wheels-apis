import { readFileSync } from 'fs';
import { join } from 'path';

import { VENDOR_NEXT_ACTION } from '../domain/vendor-self';
import { PLATFORM_TERMS_ENFORCEMENT, PLATFORM_TERMS_STATUS } from '../domain/platform-terms';
import {
  OPERATIONAL_REQUIREMENT,
  OPERATIONAL_REQUIREMENT_STATUS,
  REQUIREMENT_ACTOR,
} from '../domain/operational-requirements';

type Schema = Record<string, any>;

const ROOT = join(__dirname, '../../../..');
const openapi = JSON.parse(readFileSync(join(ROOT, 'api-spec/OpenAPI/vendor-service/openapi.json'), 'utf8'));
const serverless = readFileSync(join(__dirname, '../../serverless.yml'), 'utf8');
const schemas: Record<string, Schema> = openapi.components.schemas;

const sorted = (values: readonly string[]) => [...values].sort();
const values = (constants: Record<string, string>) => sorted(Object.values(constants));

function functionBlock(name: string): string {
  const start = serverless.indexOf(`\n  ${name}:\n`);
  expect(start).toBeGreaterThan(-1);
  const next = serverless.slice(start + 1).search(/\n {2}[A-Za-z0-9]+:\n/);
  return serverless.slice(start, next === -1 ? undefined : start + 1 + next);
}

describe('Phase 8.4 Vendor contract (G-09, G-10, G-11, G-15)', () => {
  it('publishes the new routes in OpenAPI', () => {
    expect(openapi.paths['/vendors/{vendorId}/platform-terms']?.get).toBeDefined();
    expect(openapi.paths['/vendors/{vendorId}/platform-terms/acceptance']?.post).toBeDefined();
    expect(openapi.paths['/vendors/{vendorId}/staff/{staffId}/reactivate']?.post).toBeDefined();
  });

  it('documents platform terms enums exactly as the runtime emits them', () => {
    const data = schemas.PlatformTermsResponse.properties.data.properties;
    expect(sorted(data.status.enum)).toEqual(values(PLATFORM_TERMS_STATUS));
    expect(sorted(data.enforcement.enum)).toEqual(values(PLATFORM_TERMS_ENFORCEMENT));
    expect(schemas.AcceptPlatformTermsRequest.required).toEqual(['version']);
  });

  it('documents every nextAction value', () => {
    expect(sorted(schemas.VendorSelfLookup.properties.nextAction.enum)).toEqual(values(VENDOR_NEXT_ACTION));
  });

  it('documents operational requirement codes, statuses and actors', () => {
    const item = schemas.OnboardingResponse.properties.operationalRequirements.properties.requirements.items.properties;
    expect(sorted(item.code.enum)).toEqual(values(OPERATIONAL_REQUIREMENT));
    expect(sorted(item.status.enum)).toEqual(values(OPERATIONAL_REQUIREMENT_STATUS));
    expect(sorted(item.actor.enum)).toEqual(values(REQUIREMENT_ACTOR));
  });

  it('adds the routes to existing secured functions instead of new Lambdas', () => {
    const confirmations = functionBlock('acceptvendordetails');
    expect(confirmations).toContain('handler: src/handlers/vendorsHandler.handleVendorConfirmations');
    expect(confirmations).toContain('path: /vendors/{vendorId}/platform-terms\n');
    expect(confirmations).toContain('path: /vendors/{vendorId}/platform-terms/acceptance');
    const lifecycle = functionBlock('deactivatevendorstaff');
    expect(lifecycle).toContain('handler: src/handlers/staff-handler.handleStaffLifecycle');
    expect(lifecycle).toContain('path: /vendors/{vendorId}/staff/{staffId}/reactivate');
    for (const block of [confirmations, lifecycle]) {
      const events = block.split('- http:').length - 1;
      const secured = block.split('authorizer: ${self:custom.securedAuthorizer}').length - 1;
      expect(secured).toBe(events);
    }
  });

  it('never ships platform terms content or a default published version', () => {
    expect(serverless).toContain("PLATFORM_TERMS_CURRENT_VERSION: ${env:PLATFORM_TERMS_CURRENT_VERSION, ''}");
    expect(serverless).toContain("PLATFORM_TERMS_DOCUMENT_URL: ${env:PLATFORM_TERMS_DOCUMENT_URL, ''}");
    expect(serverless).toContain("PLATFORM_TERMS_ENFORCEMENT: ${env:PLATFORM_TERMS_ENFORCEMENT, 'advisory'}");
  });
});
