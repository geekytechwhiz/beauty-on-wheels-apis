import { createChildLogger, createLogger } from '@api-hub/observability';

import { assignDefaultCrews } from '../domain/crew-day-capacity';
import { visitIndexDate } from '../domain/package-visit';
import { CapacityCommitmentGateway, getCapacityCommitmentGateway } from '../integrations/capacity-commitments.client';
import { SchedulingCrewGateway, getSchedulingCrewGateway } from '../integrations/scheduling-crews.client';
import type { CustomerPlansRepository } from '../repositories/customer-plans.repository';
import type { PackageVisitRecord } from '../types/package-visit.types';

const baseLogger = createLogger({ service: 'default-crew-service', redactPII: true });

/** Dates read at the same time. */
const PARALLEL_DATES = 10;
/** Longest a payment or reschedule waits for a default crew. */
const TIME_BUDGET_MS = 5_000;

export interface DefaultCrewInput {
  vendorId: string;
  offeringId: string;
  visits: PackageVisitRecord[];
  soldCommitmentId?: string;
  now: string;
}

/**
 * Gives new visits to the crew the vendor committed to the community and visit window.
 *
 * Only for legacy-engine visits: capacity-engine v2 already places each visit on the crew whose
 * minutes were sold. The customer has paid by now, so a failure here never fails the booking;
 * the visits stay unassigned and the manager sees them under "Unassigned".
 */
export class DefaultCrewService {
  private readonly logger = createChildLogger(baseLogger, { service: 'DefaultCrewService' });

  constructor(
    private readonly plans: Pick<CustomerPlansRepository, 'listVendorVisitsForDate'>,
    private readonly commitments: CapacityCommitmentGateway = getCapacityCommitmentGateway(),
    private readonly crews: SchedulingCrewGateway = getSchedulingCrewGateway(),
    private readonly budgetMs = TIME_BUDGET_MS,
  ) {}

  async assign(input: DefaultCrewInput): Promise<PackageVisitRecord[]> {
    try {
      const visits = await this.place(input);
      this.logger.info({
        event: 'default_crew_assigned',
        vendorId: input.vendorId,
        planId: visits[0]?.planId,
        visitCount: visits.length,
        unassignedCount: visits.filter((visit) => !visit.crewAssignment?.crewId).length,
      });
      return visits;
    } catch (error) {
      this.logger.error({
        event: 'default_crew_failed',
        vendorId: input.vendorId,
        planId: input.visits[0]?.planId,
        error: error instanceof Error ? error.message : String(error),
      });
      return input.visits;
    }
  }

  /** As `assign`, for a visit that may only move where a crew has room: a failed lookup throws. */
  async place(input: DefaultCrewInput): Promise<PackageVisitRecord[]> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Default crew lookup timed out')), this.budgetMs);
      });
      return await Promise.race([this.resolve(input), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async resolve(input: DefaultCrewInput): Promise<PackageVisitRecord[]> {
    const [supplies, crews] = await Promise.all([
      this.commitments.listSupply(input.vendorId),
      this.crews.listCrews(input.vendorId),
    ]);
    const communities = new Set(supplies.map((supply) => supply.communityId));
    if (!input.visits.some((visit) => visit.communityId && communities.has(visit.communityId))) return input.visits;
    const dates = [...new Set(input.visits.flatMap((visit) => visitIndexDate(visit) ?? []))];
    const booked = new Map<string, PackageVisitRecord[]>();
    for (let index = 0; index < dates.length; index += PARALLEL_DATES) {
      await Promise.all(dates.slice(index, index + PARALLEL_DATES).map(async (date) => {
        booked.set(date, await this.plans.listVendorVisitsForDate(input.vendorId, date));
      }));
    }
    return assignDefaultCrews({
      visits: input.visits,
      supplies,
      crews: crews.filter((crew) => crew.vendorId === input.vendorId),
      booked,
      offeringId: input.offeringId,
      ...(input.soldCommitmentId ? { soldCommitmentId: input.soldCommitmentId } : {}),
      now: input.now,
    });
  }
}
