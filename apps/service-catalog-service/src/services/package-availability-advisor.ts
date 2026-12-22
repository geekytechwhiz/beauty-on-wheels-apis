import {
  PACKAGE_AVAILABILITY_LIMITS,
  PACKAGE_AVAILABILITY_STATUS,
  SUBSCRIPTION_COUNT_CLASSIFICATION,
  type PackageAvailabilityRequirements,
  type PackageAvailabilityResult,
} from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';

import { env } from '../configs/env.config';
import { getPackageAvailabilitySource, type PackageAvailabilitySource } from '../integrations/package-availability';
import type { PlatformPackageRevision, PlatformPackageSalesControl } from '../repositories/platform-packages.repository';
import { AllocationRequirementsError, buildAllocationRequirements } from './allocation-requirements.service';

const logger = createLogger({ service: 'package-availability-advisor', redactPII: true });

/**
 * How Catalog uses package availability. No mode hides a package:
 * - off: Availability Service is not called.
 * - shadow: availability is evaluated and logged, never returned to customers.
 * - diagnostic: the customer-safe view is attached to responses; refused on
 *   production stages (falls back to shadow). Never bookable.
 * - authoritative (Phase 6): the view is attached and `bookable` follows
 *   Availability's activation registry per community. Communities still on
 *   legacy are not annotated; a closed scope reads as unknown, never sold out.
 *   The flag alone makes nothing bookable.
 * Any other value resolves to off.
 */
export const PACKAGE_AVAILABILITY_MODE = {
  OFF: 'off',
  SHADOW: 'shadow',
  DIAGNOSTIC: 'diagnostic',
  AUTHORITATIVE: 'authoritative',
} as const;
export type PackageAvailabilityMode = (typeof PACKAGE_AVAILABILITY_MODE)[keyof typeof PACKAGE_AVAILABILITY_MODE];

export const CUSTOMER_AVAILABILITY_STATUS = {
  AVAILABLE: 'available',
  LIMITED: 'limited',
  SOLD_OUT: 'soldOut',
  NOT_SUPPORTED: 'notSupported',
  HORIZON_INSUFFICIENT: 'horizonInsufficient',
  UNKNOWN: 'unknown',
} as const;
export type CustomerAvailabilityStatus = (typeof CUSTOMER_AVAILABILITY_STATUS)[keyof typeof CUSTOMER_AVAILABILITY_STATUS];

export interface CustomerPackageAvailability {
  status: CustomerAvailabilityStatus;
  /** Present only when the count is proven exact. */
  availableSubscriptions?: number;
  /** At least this many (lower bound or evaluation cap); never a promise of more. */
  minimumAvailableSubscriptions?: number;
  /** Display text: "4", "20+", "3+". Absent when no count may be shown. */
  countLabel?: string;
  /** Permission to attempt checkout, never a reservation; checkout re-plans and may still refuse. */
  bookable: boolean;
  asOf?: string;
}

export interface CustomerVisitWindowAvailability extends CustomerPackageAvailability {
  visitWindowId: string;
}

export interface CustomerPackageAvailabilityView extends CustomerPackageAvailability {
  visitWindows: CustomerVisitWindowAvailability[];
}

export interface AvailabilityCandidate {
  packageId: string;
  packageRevision: number;
  revision: PlatformPackageRevision;
  control: PlatformPackageSalesControl;
}

export interface AvailabilityQuery {
  communityId: string;
  vehicleType?: string;
  startDate?: string;
  autoRenew: boolean;
  correlationId?: string;
}

const PRODUCTION_STAGES = new Set(['prod', 'production', 'prd']);
const MAX_PROFILES_PER_LISTING = PACKAGE_AVAILABILITY_LIMITS.MAX_PROFILES_PER_REQUEST * 4;

export function resolvePackageAvailabilityMode(
  raw: string = env.PACKAGE_AVAILABILITY_MODE,
  stage: string = env.STAGE,
): PackageAvailabilityMode {
  const value = raw.trim().toLowerCase();
  if (value === PACKAGE_AVAILABILITY_MODE.SHADOW) return PACKAGE_AVAILABILITY_MODE.SHADOW;
  if (value === PACKAGE_AVAILABILITY_MODE.AUTHORITATIVE) return PACKAGE_AVAILABILITY_MODE.AUTHORITATIVE;
  if (value === PACKAGE_AVAILABILITY_MODE.DIAGNOSTIC) {
    return PRODUCTION_STAGES.has(stage.trim().toLowerCase()) ? PACKAGE_AVAILABILITY_MODE.SHADOW : PACKAGE_AVAILABILITY_MODE.DIAGNOSTIC;
  }
  if (value && value !== PACKAGE_AVAILABILITY_MODE.OFF) {
    logger.warn({ event: 'package_availability_mode_refused', requestedMode: value });
  }
  return PACKAGE_AVAILABILITY_MODE.OFF;
}

const UNKNOWN_VIEW: CustomerPackageAvailability = { status: CUSTOMER_AVAILABILITY_STATUS.UNKNOWN, bookable: false };

/**
 * Customer-safe projection of one result: no ids, reasons, sources, hashes or
 * inventory mode. Internal states (sales blocked, supply conflict, inventory
 * not ready/stale) are reported as unknown and never as zero.
 */
export function toCustomerAvailability(result: PackageAvailabilityResult | undefined, salesOpen = false): CustomerPackageAvailability {
  if (!result) return UNKNOWN_VIEW;
  const view = advisoryView(result);
  return salesOpen && result.bookable === true && (view.status === CUSTOMER_AVAILABILITY_STATUS.AVAILABLE || view.status === CUSTOMER_AVAILABILITY_STATUS.LIMITED)
    ? { ...view, bookable: true }
    : view;
}

function advisoryView(result: PackageAvailabilityResult): CustomerPackageAvailability {
  const asOf = result.calculatedAt ? { asOf: result.calculatedAt } : {};
  const count = result.availableSubscriptions;
  switch (result.status) {
    case PACKAGE_AVAILABILITY_STATUS.AVAILABLE:
    case PACKAGE_AVAILABILITY_STATUS.LIMITED: {
      const status = result.status === PACKAGE_AVAILABILITY_STATUS.LIMITED ? CUSTOMER_AVAILABILITY_STATUS.LIMITED : CUSTOMER_AVAILABILITY_STATUS.AVAILABLE;
      if (count === undefined || count <= 0) return { status, bookable: false, ...asOf };
      if (result.countClassification === SUBSCRIPTION_COUNT_CLASSIFICATION.EXACT) {
        return { status, availableSubscriptions: count, countLabel: String(count), bookable: false, ...asOf };
      }
      if (
        result.countClassification === SUBSCRIPTION_COUNT_CLASSIFICATION.CAPPED ||
        result.countClassification === SUBSCRIPTION_COUNT_CLASSIFICATION.FEASIBLE_LOWER_BOUND
      ) {
        return { status, minimumAvailableSubscriptions: count, countLabel: `${count}+`, bookable: false, ...asOf };
      }
      return { status, bookable: false, ...asOf };
    }
    case PACKAGE_AVAILABILITY_STATUS.SOLD_OUT:
      return result.countClassification === SUBSCRIPTION_COUNT_CLASSIFICATION.EXACT && count === 0
        ? { status: CUSTOMER_AVAILABILITY_STATUS.SOLD_OUT, availableSubscriptions: 0, countLabel: '0', bookable: false, ...asOf }
        : { status: CUSTOMER_AVAILABILITY_STATUS.SOLD_OUT, bookable: false, ...asOf };
    case PACKAGE_AVAILABILITY_STATUS.NOT_SUPPORTED:
      return { status: CUSTOMER_AVAILABILITY_STATUS.NOT_SUPPORTED, bookable: false };
    case PACKAGE_AVAILABILITY_STATUS.HORIZON_INSUFFICIENT:
      return { status: CUSTOMER_AVAILABILITY_STATUS.HORIZON_INSUFFICIENT, bookable: false };
    default:
      return UNKNOWN_VIEW;
  }
}

const SUMMARY_PRECEDENCE: readonly CustomerAvailabilityStatus[] = [
  CUSTOMER_AVAILABILITY_STATUS.AVAILABLE,
  CUSTOMER_AVAILABILITY_STATUS.LIMITED,
  CUSTOMER_AVAILABILITY_STATUS.UNKNOWN,
  CUSTOMER_AVAILABILITY_STATUS.SOLD_OUT,
  CUSTOMER_AVAILABILITY_STATUS.HORIZON_INSUFFICIENT,
  CUSTOMER_AVAILABILITY_STATUS.NOT_SUPPORTED,
];

/** Package summary is the best window; counts stay per window (windows may share crews). */
export function summarize(windows: CustomerVisitWindowAvailability[]): CustomerPackageAvailabilityView {
  const status = SUMMARY_PRECEDENCE.find((candidate) => windows.some((window) => window.status === candidate)) ?? CUSTOMER_AVAILABILITY_STATUS.UNKNOWN;
  return { status, bookable: windows.some((window) => window.bookable), visitWindows: windows };
}

interface PlannedProfile {
  packageId: string;
  visitWindowId: string;
  requirements?: PackageAvailabilityRequirements;
  local?: CustomerPackageAvailability;
}

export class PackageAvailabilityAdvisor {
  constructor(
    private readonly source: PackageAvailabilitySource = getPackageAvailabilitySource(),
    private readonly mode: () => PackageAvailabilityMode = () => resolvePackageAvailabilityMode(),
  ) {}

  /**
   * Returns the customer-safe view per package in diagnostic mode only.
   * Never throws: dependency failures become unknown. Never reserves capacity.
   */
  async annotate(query: AvailabilityQuery, candidates: readonly AvailabilityCandidate[]): Promise<Map<string, CustomerPackageAvailabilityView> | undefined> {
    const mode = this.mode();
    if (mode === PACKAGE_AVAILABILITY_MODE.OFF || candidates.length === 0) return undefined;
    try {
      const planned = this.plan(query, candidates);
      const { results, salesEngine } = await this.evaluate(query, planned);
      const authoritative = mode === PACKAGE_AVAILABILITY_MODE.AUTHORITATIVE;
      // Legacy communities keep the pre-Phase 6 response; V2 data is not their sales truth.
      if (authoritative && salesEngine === 'legacy') return undefined;
      const closed = authoritative && salesEngine !== 'v2';
      const views = new Map<string, CustomerPackageAvailabilityView>();
      const statusCounts: Record<string, number> = {};
      for (const candidate of candidates) {
        const windows = planned
          .filter((profile) => profile.packageId === candidate.packageId)
          .map((profile) => {
            const view = profile.local ?? (closed
              ? UNKNOWN_VIEW
              : toCustomerAvailability(results.get(lookupKey(profile.packageId, profile.visitWindowId, candidate.packageRevision)), authoritative));
            statusCounts[view.status] = (statusCounts[view.status] ?? 0) + 1;
            return { visitWindowId: profile.visitWindowId, ...view };
          });
        views.set(candidate.packageId, summarize(windows));
      }
      logger.info({
        event: 'package_availability_evaluated',
        mode,
        communityId: query.communityId,
        correlationId: query.correlationId,
        packages: candidates.length,
        profiles: planned.length,
        statusCounts,
      });
      return mode === PACKAGE_AVAILABILITY_MODE.DIAGNOSTIC || authoritative ? views : undefined;
    } catch (error) {
      logger.error({ event: 'package_availability_annotation_failed', mode, error: error instanceof Error ? error.message : String(error) });
      if (mode !== PACKAGE_AVAILABILITY_MODE.DIAGNOSTIC && mode !== PACKAGE_AVAILABILITY_MODE.AUTHORITATIVE) return undefined;
      return new Map(candidates.map((candidate) => [candidate.packageId, summarize([])]));
    }
  }

  private plan(query: AvailabilityQuery, candidates: readonly AvailabilityCandidate[]): PlannedProfile[] {
    const planned: PlannedProfile[] = [];
    for (const candidate of candidates) {
      const supported = candidate.revision.vehiclePricing.map((row) => row.vehicleType);
      const vehicleType = query.vehicleType ?? supported[0];
      for (const window of candidate.revision.visitWindows ?? []) {
        const profile: PlannedProfile = { packageId: candidate.packageId, visitWindowId: window.visitWindowId };
        if (!vehicleType || !supported.includes(vehicleType)) {
          profile.local = { status: CUSTOMER_AVAILABILITY_STATUS.NOT_SUPPORTED, bookable: false };
        } else {
          try {
            profile.requirements = buildAllocationRequirements(
              { packageId: candidate.packageId, packageRevision: candidate.packageRevision, communityId: query.communityId, vehicleType, visitWindowId: window.visitWindowId },
              candidate.revision,
              candidate.control,
            ) as PackageAvailabilityRequirements;
          } catch (error) {
            if (!(error instanceof AllocationRequirementsError)) throw error;
            profile.local = { status: CUSTOMER_AVAILABILITY_STATUS.NOT_SUPPORTED, bookable: false };
          }
        }
        planned.push(profile);
      }
    }
    let remote = 0;
    for (const profile of planned) {
      if (!profile.requirements) continue;
      remote += 1;
      if (remote > MAX_PROFILES_PER_LISTING) {
        profile.requirements = undefined;
        profile.local = UNKNOWN_VIEW;
      }
    }
    return planned;
  }

  private async evaluate(
    query: AvailabilityQuery,
    planned: readonly PlannedProfile[],
  ): Promise<{ results: Map<string, PackageAvailabilityResult>; salesEngine: 'legacy' | 'v2' | 'closed' }> {
    const profiles = planned.flatMap((profile) => (profile.requirements ? [profile.requirements] : []));
    const chunks: PackageAvailabilityRequirements[][] = [];
    for (let index = 0; index < profiles.length; index += PACKAGE_AVAILABILITY_LIMITS.MAX_PROFILES_PER_REQUEST) {
      chunks.push(profiles.slice(index, index + PACKAGE_AVAILABILITY_LIMITS.MAX_PROFILES_PER_REQUEST));
    }
    const settled = await Promise.allSettled(
      chunks.map((chunk) =>
        this.source.getAvailability({
          communityId: query.communityId,
          autoRenew: query.autoRenew,
          ...(query.startDate ? { requestedStartDate: query.startDate } : {}),
          ...(query.correlationId ? { correlationId: query.correlationId } : {}),
          profiles: chunk,
        }),
      ),
    );
    const results = new Map<string, PackageAvailabilityResult>();
    const engines = new Set<string>();
    for (const outcome of settled) {
      if (outcome.status === 'rejected') {
        engines.add('closed');
        logger.warn({ event: 'package_availability_unavailable', error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason) });
        continue;
      }
      engines.add(outcome.value.salesEngine ?? 'legacy');
      for (const result of outcome.value.results) {
        results.set(lookupKey(result.packageId, result.visitWindowId, result.packageRevision), result);
      }
    }
    // Disagreeing or failed chunks (an activation flip mid-request) fail safe as closed.
    const salesEngine = engines.size === 1 ? ([...engines][0] as 'legacy' | 'v2' | 'closed') : engines.size === 0 ? 'legacy' : 'closed';
    return { results, salesEngine };
  }
}

function lookupKey(packageId: string, visitWindowId: string, packageRevision: number): string {
  return `${packageId}#${packageRevision}#${visitWindowId}`;
}

let advisor: PackageAvailabilityAdvisor | undefined;

export function getPackageAvailabilityAdvisor(): PackageAvailabilityAdvisor {
  advisor ??= new PackageAvailabilityAdvisor();
  return advisor;
}
