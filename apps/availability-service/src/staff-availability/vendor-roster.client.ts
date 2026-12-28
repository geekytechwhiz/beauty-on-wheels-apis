import { createLogger } from '@api-hub/observability';
import { z } from 'zod';

import {
  SdkLambdaInvoker,
  type LambdaInvoker,
} from '../capacity-inventory/integrations/vendor-supply.client';

const logger = createLogger({ service: 'availability-vendor-roster-client', redactPII: true });

export interface RosterStaff {
  staffId: string;
  name?: string;
  crewIds: string[];
}

export interface VendorRosterGateway {
  /** Active staff on the vendor's active crews. Throws when Vendor cannot answer. */
  listActiveCrewStaff(vendorId: string): Promise<RosterStaff[]>;
}

export class VendorRosterUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VendorRosterUnavailableError';
  }
}

const ACTIVE = 'ACTIVE';

const CrewsSchema = z.object({
  data: z.object({
    crews: z.array(z.object({
      crewId: z.string().min(1),
      vendorId: z.string().min(1),
      status: z.string(),
      staff: z.array(z.object({
        staffId: z.string().min(1),
        status: z.string(),
        name: z.string().optional(),
      }).passthrough()),
    }).passthrough()),
  }),
});

/** Typed client for Vendor Service `listSchedulingCrews` (IAM-invoked; no phone or email in the payload). */
export class LambdaVendorRosterGateway implements VendorRosterGateway {
  constructor(
    private readonly invoker: LambdaInvoker = new SdkLambdaInvoker(),
    private readonly functionName: string = process.env.VENDOR_SCHEDULING_CREWS_FUNCTION ?? '',
    private readonly timeoutMs = 3_000,
  ) {}

  async listActiveCrewStaff(vendorId: string): Promise<RosterStaff[]> {
    if (!this.functionName.trim()) {
      throw new VendorRosterUnavailableError('VENDOR_SCHEDULING_CREWS_FUNCTION is not configured');
    }
    let output: { functionError?: string; payload: string };
    try {
      output = await this.invoker.invoke(this.functionName, { vendorId }, this.timeoutMs);
    } catch (error) {
      logger.warn({ event: 'vendor_roster_unavailable', error: error instanceof Error ? error.message : String(error) });
      throw new VendorRosterUnavailableError('Vendor Service could not be invoked');
    }
    if (output.functionError) throw new VendorRosterUnavailableError('Vendor Service failed');
    let parsed;
    try {
      parsed = CrewsSchema.safeParse(JSON.parse(output.payload || '{}'));
    } catch {
      throw new VendorRosterUnavailableError('Vendor Service returned an unreadable roster');
    }
    if (!parsed.success) throw new VendorRosterUnavailableError('Vendor Service returned an unexpected roster');
    const byStaff = new Map<string, RosterStaff>();
    for (const crew of parsed.data.data.crews) {
      if (crew.vendorId !== vendorId || crew.status !== ACTIVE) continue;
      for (const member of crew.staff) {
        if (member.status !== ACTIVE) continue;
        const entry = byStaff.get(member.staffId)
          ?? { staffId: member.staffId, ...(member.name ? { name: member.name } : {}), crewIds: [] };
        entry.crewIds.push(crew.crewId);
        byStaff.set(member.staffId, entry);
      }
    }
    return [...byStaff.values()].sort((left, right) => left.staffId.localeCompare(right.staffId));
  }
}

let gateway: VendorRosterGateway | undefined;

export function getVendorRosterGateway(): VendorRosterGateway {
  gateway ??= new LambdaVendorRosterGateway();
  return gateway;
}
