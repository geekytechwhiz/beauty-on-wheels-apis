import { BaseError } from '@api-hub/utils';
import { createLogger } from '@api-hub/observability';

import { legacySalesOpen } from '../domain/activation';
import { getCapacityActivationRepository, type CapacityActivationRepository } from '../repositories/capacity-activation.repository';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';

const logger = createLogger({ service: 'availability-legacy-sales-guard', redactPII: true });

/** Retryable only in the sense that the scope may return to legacy; callers must not fall back. */
export class LegacyCapacityClosedError extends BaseError {
  constructor(message: string, metadata: Record<string, unknown>) {
    super(message, 409, 'LEGACY_CAPACITY_CLOSED', undefined, { retryable: false, metadata });
    this.name = 'LegacyCapacityClosedError';
  }
}

export interface LegacySalesGuard {
  /** Throws `LEGACY_CAPACITY_CLOSED` when the vendor's (or community's) scope no longer sells through legacy. */
  assertLegacySalesOpen(input: { vendorId: string; communityId?: string }): Promise<void>;
}

/**
 * Legacy slot holds, booking reservations and community-visit reservations
 * debit the same crews V2 sells as crew minutes. Once a vendor's activation
 * scope leaves legacy/shadow, every new legacy debit is refused; releases and
 * consumption of holds created earlier are unaffected.
 */
export class RegistryLegacySalesGuard implements LegacySalesGuard {
  constructor(private readonly repository: CapacityActivationRepository = getCapacityActivationRepository()) {}

  async assertLegacySalesOpen(input: { vendorId: string; communityId?: string }): Promise<void> {
    const scopeId =
      (await this.repository.getScopeIdForVendor(input.vendorId)) ??
      (input.communityId ? await this.repository.getScopeIdForCommunity(input.communityId) : null);
    if (!scopeId) return;
    const scope = await this.repository.getScope(scopeId);
    if (!scope || legacySalesOpen(scope.state)) return;
    recordCapacityMetric(CAPACITY_METRIC.LEGACY_RESERVATION_REFUSED);
    logger.warn({ event: 'legacy_reservation_refused', vendorId: input.vendorId, scopeId, state: scope.state });
    throw new LegacyCapacityClosedError('This partner is booked through subscription capacity; legacy slot booking is closed', {
      scopeId,
      state: scope.state,
    });
  }
}

let guard: LegacySalesGuard | undefined;
export function getLegacySalesGuard(): LegacySalesGuard {
  guard ??= new RegistryLegacySalesGuard();
  return guard;
}
