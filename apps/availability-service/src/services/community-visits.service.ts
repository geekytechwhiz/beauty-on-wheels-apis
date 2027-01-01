import { ConflictError, ForbiddenError, LambdaRequest, NotFoundError, ValidationError } from '@api-hub/utils';

import { getAuthenticatedUserId } from '../auth/access';
import { env } from '../configs/env.config';
import { bookableBlock } from '../domain/community-visits';
import { HOLD_STATUS } from '../domain/constants';
import { newHoldId } from '../domain/ids';
import { civilDatesInclusive, hourBucketsEndingAt, isValidDate } from '../domain/time';
import {
  CommunityVisitHoldRecord,
  CommunityVisitStore,
  DatedCommunityVisitRecord,
  DynamoCommunityVisitStore,
  VisitReservationRecord,
} from '../repositories/community-visits.repository';
import { getHolidaysRepository, HolidaysRepository } from '../repositories/holidays.repository';
import { getLegacySalesGuard, type LegacySalesGuard } from '../capacity-inventory/services/legacy-sales-guard';
import { parseLimit } from '../utils/request';

export interface VisitView extends DatedCommunityVisitRecord {
  bookingIds: string[];
  available: number;
}

/** Customer-facing bookable community visit occurrence. */
export interface BookableVisitOccurrence {
  id: string;
  visitId: string;
  scheduleId: string;
  vendorId: string;
  communityId: string;
  communityName?: string;
  locality?: string;
  city?: string;
  date: string;
  startTime: string;
  endTime: string;
  startAt: string;
  endAt: string;
  timezone: string;
  overnight: boolean;
  capacity: number;
  heldCount: number;
  bookedCount: number;
  available: number;
  status: 'available';
  oneOff: boolean;
}

export interface VisitHoldView {
  id: string;
  holdId: string;
  visitId: string;
  vendorId: string;
  communityId: string;
  status: string;
  expiresAt: string;
  units: number;
  createdAt: string;
  customerId?: string;
  bookingId?: string;
}

export class CommunityVisitsService {
  constructor(
    private readonly store: CommunityVisitStore,
    private readonly now: () => Date = () => new Date(),
    private readonly holidays: HolidaysRepository = getHolidaysRepository(),
    private readonly holdTtlSeconds: number = env.SLOT_HOLD_TTL_SECONDS,
    private readonly legacySales: LegacySalesGuard | null = null,
  ) {}

  /**
   * Canonical customer availability: bookable dated community visit occurrences
   * for a community and date range, optionally limited to one vendor.
   */
  async listBookableOccurrences(request: LambdaRequest, input: {
    communityId: string;
    fromDate: string;
    toDate: string;
    vendorId?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: BookableVisitOccurrence[]; nextToken?: string; nextCursor?: string }> {
    getAuthenticatedUserId(request);
    if (!isValidDate(input.fromDate) || !isValidDate(input.toDate)) {
      throw new ValidationError('fromDate and toDate must be YYYY-MM-DD');
    }
    if (input.fromDate > input.toDate) {
      throw new ValidationError('fromDate must be on or before toDate');
    }
    const dates = civilDatesInclusive(input.fromDate, input.toDate);
    if (dates.length > 31) {
      throw new ValidationError('Date range cannot exceed 31 days');
    }
    const visits = await this.store.listVisitsByCommunity(input.communityId, {
      fromDate: input.fromDate,
      toDate: input.toDate,
      vendorId: input.vendorId,
    });
    const holidayCache = new Map<string, Set<string>>();
    const instant = this.now();
    const bookable: BookableVisitOccurrence[] = [];
    for (const visit of visits) {
      if (!holidayCache.has(visit.vendorId)) {
        holidayCache.set(visit.vendorId, await this.vendorHolidayDates(visit.vendorId, dates));
      }
      if (holidayCache.get(visit.vendorId)?.has(visit.date)) continue;
      const block = bookableBlock({
        ...visit,
        units: 1,
        covered: true,
        vendorActive: true,
        now: instant,
      });
      if (block) continue;
      const available = visit.capacity - visit.bookedCount - visit.heldCount;
      if (available <= 0) continue;
      bookable.push(this.toBookable(visit, available));
    }
    bookable.sort((left, right) => `${left.date}${left.startAt}${left.vendorId}`.localeCompare(`${right.date}${right.startAt}${right.vendorId}`));
    const limit = input.limit ?? parseLimit(undefined);
    const start = input.cursor
      ? bookable.findIndex((item) => item.visitId === input.cursor) + 1
      : 0;
    if (input.cursor && start <= 0) throw new ValidationError('cursor is invalid');
    const page = bookable.slice(start, start + limit);
    const next = bookable[start + limit];
    return {
      items: page,
      ...(next ? { nextToken: next.visitId, nextCursor: next.visitId } : {}),
    };
  }

  async createHold(request: LambdaRequest, input: {
    vendorId: string;
    visitId: string;
    units?: number;
    idempotencyKey: string;
  }): Promise<VisitHoldView> {
    const customerId = getAuthenticatedUserId(request);
    const units = input.units ?? 1;
    if (!Number.isInteger(units) || units < 1 || units > 20) {
      throw new ValidationError('units must be an integer between 1 and 20');
    }
    const replay = await this.store.getHoldByIdempotency(customerId, input.idempotencyKey);
    if (replay) return this.toHoldView(replay, true);
    const visit = await this.requireVisit(input.vendorId, input.visitId);
    await this.legacySales?.assertLegacySalesOpen({ vendorId: visit.vendorId, communityId: visit.communityId });
    // Revalidate against the authoritative occurrence (GSI browse is eventually consistent).
    const holidays = await this.vendorHolidayDates(visit.vendorId, [visit.date]);
    if (holidays.has(visit.date)) {
      throw new ConflictError('Visit is not bookable: holiday');
    }
    const block = bookableBlock({
      ...visit,
      units,
      covered: true,
      vendorActive: true,
      now: this.now(),
    });
    if (block) throw new ConflictError(`Visit is not bookable: ${block}`);
    const instant = this.now();
    const hold: CommunityVisitHoldRecord = {
      holdId: newHoldId(),
      visitId: visit.visitId,
      vendorId: visit.vendorId,
      communityId: visit.communityId,
      customerId,
      units,
      status: HOLD_STATUS.ACTIVE,
      createdAt: instant.toISOString(),
      updatedAt: instant.toISOString(),
      expiresAt: new Date(instant.getTime() + this.holdTtlSeconds * 1000).toISOString(),
    };
    const created = await this.store.createHold({ visit, hold, idempotencyKey: input.idempotencyKey });
    return this.toHoldView(created, true);
  }

  async findHold(holdId: string): Promise<CommunityVisitHoldRecord | null> {
    return this.store.getHold(holdId);
  }

  async releaseHold(request: LambdaRequest, holdId: string): Promise<VisitHoldView> {
    const hold = await this.store.getHold(holdId);
    if (!hold) throw new NotFoundError('Hold not found');
    const userId = getAuthenticatedUserId(request);
    if (userId !== hold.customerId) throw new ForbiddenError('Not authorized to release this hold');
    if (hold.status !== HOLD_STATUS.ACTIVE) return this.toHoldView(hold, true);
    const visit = await this.requireVisit(hold.vendorId, hold.visitId);
    return this.toHoldView(await this.store.releaseHold({ visit, hold, nextStatus: 'released' }), true);
  }

  async confirmHold(input: { holdId: string; bookingId: string }): Promise<{
    hold: VisitHoldView;
    visit: VisitView;
  }> {
    const hold = await this.store.getHold(input.holdId);
    if (!hold) throw new NotFoundError('Hold not found');
    if (hold.status === HOLD_STATUS.CONSUMED && hold.bookingId === input.bookingId) {
      const visit = await this.requireVisit(hold.vendorId, hold.visitId);
      return {
        hold: this.toHoldView(hold, true),
        visit: { ...visit, bookingIds: [input.bookingId], available: visit.capacity - visit.bookedCount - visit.heldCount },
      };
    }
    if (hold.status !== HOLD_STATUS.ACTIVE) throw new ConflictError('Hold is not active');
    if (hold.expiresAt <= this.now().toISOString()) {
      const visit = await this.requireVisit(hold.vendorId, hold.visitId);
      await this.store.releaseHold({ visit, hold, nextStatus: 'expired' });
      throw new ConflictError('Hold has expired');
    }
    const visit = await this.requireVisit(hold.vendorId, hold.visitId);
    const confirmed = await this.store.confirmHold({ visit, hold, bookingId: input.bookingId });
    return {
      hold: this.toHoldView(confirmed.hold, true),
      visit: {
        ...confirmed.visit,
        bookingIds: [input.bookingId],
        available: confirmed.visit.capacity - confirmed.visit.bookedCount - confirmed.visit.heldCount,
      },
    };
  }

  async expireDueHolds(instant = this.now()): Promise<{ expired: number; failed: number }> {
    const buckets = hourBucketsEndingAt(instant, env.EXPIRY_LOOKBACK_HOURS);
    const seen = new Set<string>();
    let expired = 0;
    let failed = 0;
    const nowIso = instant.toISOString();
    for (const bucket of buckets) {
      const candidates = await this.store.listExpiredHolds(nowIso, bucket);
      for (const hold of candidates) {
        if (seen.has(hold.holdId) || hold.status !== HOLD_STATUS.ACTIVE) continue;
        seen.add(hold.holdId);
        try {
          const visit = await this.store.getVisit(hold.vendorId, hold.visitId);
          if (!visit) continue;
          await this.store.releaseHold({ visit, hold, nextStatus: 'expired' });
          expired += 1;
        } catch {
          failed += 1;
        }
      }
    }
    return { expired, failed };
  }

  private async requireVisit(vendorId: string, visitId: string) {
    const visit = await this.store.getVisit(vendorId, visitId);
    if (!visit || visit.vendorId !== vendorId) throw new NotFoundError('Visit not found');
    return visit;
  }

  private toBookable(visit: DatedCommunityVisitRecord, available: number): BookableVisitOccurrence {
    return {
      id: visit.visitId,
      visitId: visit.visitId,
      scheduleId: visit.scheduleId,
      vendorId: visit.vendorId,
      communityId: visit.communityId,
      communityName: visit.communityName,
      locality: visit.locality,
      city: visit.city,
      date: visit.date,
      startTime: visit.startTime,
      endTime: visit.endTime,
      startAt: visit.startAt,
      endAt: visit.endAt,
      timezone: visit.timezone,
      overnight: visit.overnight,
      capacity: visit.capacity,
      heldCount: visit.heldCount,
      bookedCount: visit.bookedCount,
      available,
      status: 'available',
      oneOff: visit.oneOff,
    };
  }

  private toHoldView(hold: CommunityVisitHoldRecord, includeCustomer: boolean): VisitHoldView {
    return {
      id: hold.holdId,
      holdId: hold.holdId,
      visitId: hold.visitId,
      vendorId: hold.vendorId,
      communityId: hold.communityId,
      status: hold.status,
      expiresAt: hold.expiresAt,
      units: hold.units,
      createdAt: hold.createdAt,
      ...(includeCustomer ? { customerId: hold.customerId } : {}),
      ...(hold.bookingId ? { bookingId: hold.bookingId } : {}),
    };
  }

  private async vendorHolidayDates(vendorId: string, dates: string[]): Promise<Set<string>> {
    const holidays = await this.holidays.listVendorHolidays(vendorId);
    const wanted = new Set(dates);
    const closed = new Set<string>();
    for (const holiday of holidays) {
      if (wanted.has(holiday.date)) closed.add(holiday.date);
    }
    return closed;
  }
}

let service: CommunityVisitsService;
export function getCommunityVisitsService() {
  if (!service) {
    service = new CommunityVisitsService(
      new DynamoCommunityVisitStore(),
      () => new Date(),
      getHolidaysRepository(),
      env.SLOT_HOLD_TTL_SECONDS,
      getLegacySalesGuard(),
    );
  }
  return service;
}

export type { VisitReservationRecord };
