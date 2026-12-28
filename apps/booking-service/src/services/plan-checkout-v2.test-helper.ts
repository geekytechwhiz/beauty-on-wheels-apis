import { createHmac, randomBytes } from 'crypto';

import type {
  CapacityConfirmRequest,
  CapacityHoldRequest,
  CapacityManifestLine,
  CapacityManifestWithLines,
  CapacityPaymentDisposition,
  CapacityPrepareRequest,
  CapacityReleaseRequest,
  CapacityRenewalConfirmRequest,
  CapacityRenewalReleaseRequest,
  CapacityRenewalExtension,
  CapacityRenewalExtensionResult,
  CapacityReservation,
  CapacityReservationAllocation,
  CapacityEngineRoute,
  CapacityPlanReleaseRequest,
  CapacityScheduleRevisionRequest,
  CapacityScheduleRevisionResult,
  ServiceWeekday,
} from '@api-hub/event-platform';
import { serviceWeekdayOf } from '@api-hub/event-platform';

import { BookingError } from '../errors';
import {
  CapacityOutcomeUnknownError,
  CapacityReservationRejectedError,
  type CapacityReservationGateway,
} from '../integrations/capacity-reservation.client';
import type { RazorpayGateway, RazorpayOrderState, RazorpayPayment, RazorpayRefund } from '../integrations/razorpay.client';

type Op = 'prepare' | 'hold' | 'confirm' | 'release' | 'getManifest';
type Fault = { op: Op; mode: 'unknownBefore' | 'unknownAfter' | 'reject'; code?: string };

interface FakeReservation extends CapacityReservation {
  minutesByCycle: Map<number, number>;
  keys: Set<string>;
}

export interface FakeShape {
  cycles: number;
  perCycle: number;
  minutesPerVisit: number;
  /** Weekday rule: every matching day of each billing cycle. Absent: `perCycle` visits on consecutive days. */
  days?: ServiceWeekday[];
}

function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** Test plans start early in a month, so no clamping is needed. */
function addMonths(date: string, months: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCMonth(value.getUTCMonth() + months);
  return value.toISOString().slice(0, 10);
}

/**
 * Contract-faithful Availability model: held, sold and renewal-reserved minutes
 * move exactly as the Phase 3 engine moves them, with fault injection per call.
 */
export class FakeAvailability implements CapacityReservationGateway {
  held = 0;
  sold = 0;
  renewal = 0;
  readonly calls: Op[] = [];
  readonly faults: Fault[] = [];
  readonly manifests = new Map<string, CapacityManifestWithLines>();
  readonly reservations = new Map<string, FakeReservation>();
  private readonly byAttempt = new Map<string, string>();
  private readonly prepareKeys = new Map<string, string>();
  private sequence = 0;

  constructor(
    private readonly clock: () => Date,
    readonly poolMinutes: number,
    readonly shape: FakeShape = { cycles: 4, perCycle: 12, minutesPerVisit: 10 },
    readonly holdTtlMs = 15 * 60 * 1000,
  ) {}

  /** Phase 6 routing answer for every community. */
  route: CapacityEngineRoute = { engine: 'v2', scopeId: 'scope-1', state: 'authoritative', activationVersion: 3 };

  async resolveEngine(input: { communityId: string; vendorId?: string }): Promise<CapacityEngineRoute> {
    void input;
    return this.route;
  }

  async quote(): Promise<never> {
    throw new Error('quote is not modelled by FakeAvailability');
  }

  /** Moves planned dates by this many days, as a change in real supply would. */
  shiftDays = 0;
  readonly prepared: CapacityPrepareRequest[] = [];

  async transferAllocation(): Promise<never> {
    throw new Error('transferAllocation is not modelled by FakeAvailability');
  }

  async listTransferTargets(): Promise<never> {
    throw new Error('listTransferTargets is not modelled by FakeAvailability');
  }

  private fault(op: Op): Fault | undefined {
    this.calls.push(op);
    const index = this.faults.findIndex((fault) => fault.op === op);
    return index >= 0 ? this.faults.splice(index, 1)[0] : undefined;
  }

  private reject(code: string, statusCode = 409): never {
    throw new CapacityReservationRejectedError({ code, message: code, statusCode });
  }

  async prepare(input: CapacityPrepareRequest) {
    const fault = this.fault('prepare');
    if (this.salesClosed) this.reject('CAPACITY_SALES_CLOSED');
    if (fault?.mode === 'unknownBefore') throw new CapacityOutcomeUnknownError('prepare');
    if (fault?.mode === 'reject') this.reject(fault.code ?? 'CAPACITY_UNAVAILABLE');
    const known = this.prepareKeys.get(input.idempotencyKey);
    if (known) return this.manifests.get(known)!.manifest;
    this.prepared.push(input);
    this.sequence += 1;
    const manifestId = `man-${this.sequence}`;
    const cycles = input.autoRenew ? this.shape.cycles : 1;
    const lines: CapacityManifestLine[] = [];
    for (let cycle = 1; cycle <= cycles; cycle += 1) {
      const dates = this.ruleDates(addMonths(input.planningStartDate, cycle - 1), input.preferredDays as ServiceWeekday[] | undefined);
      for (let k = 1; k <= (dates?.length ?? this.shape.perCycle); k += 1) {
        const ordinal = lines.length + 1;
        lines.push({
          manifestId,
          ordinal,
          allocationLineId: `${manifestId}-line-${ordinal}`,
          occurrenceId: `${input.planId}-c${cycle}-o${k}`,
          billingCycle: cycle,
          cycleOccurrence: k,
          serviceId: 'exterior-wash',
          serviceDate: dates ? dates[k - 1] : addDays(input.planningStartDate, ordinal + this.shiftDays),
          visitWindowId: input.visitWindowId,
          vendorId: 'vendor-1',
          capacityPoolId: 'pool-1',
          crewResourceId: 'crew-1',
          requiredCrewMinutes: this.shape.minutesPerVisit,
        });
      }
    }
    const totalCrewMinutes = lines.length * this.shape.minutesPerVisit;
    const manifest = {
      manifestId,
      manifestVersion: 1,
      planId: input.planId,
      customerId: input.customerId,
      communityId: input.communityId,
      offeringId: input.offeringId,
      offeringRevision: input.offeringRevision ?? 1,
      vehicleType: input.vehicleType,
      visitWindow: { visitWindowId: input.visitWindowId, label: 'Morning', allDay: false, startTime: '06:00', endTime: '10:00', preferredDays: [] },
      timezone: 'Asia/Kolkata',
      billingPeriod: 'monthly',
      autoRenew: input.autoRenew,
      planningStartDate: input.planningStartDate,
      planningEndDateExclusive: addDays(input.planningStartDate, lines.length + 1),
      billingCycleCount: cycles,
      billingCycles: Array.from({ length: cycles }, (_, i) => ({
        billingCycle: i + 1,
        startDate: addMonths(input.planningStartDate, i),
        endDateExclusive: addMonths(input.planningStartDate, i + 1),
        serviceOccurrences: this.shape.perCycle,
        crewMinutes: this.shape.perCycle * this.shape.minutesPerVisit,
      })),
      totalServiceOccurrences: lines.length,
      totalCrewMinutes,
      vendorId: 'vendor-1',
      capacityPoolId: 'pool-1',
      lineCount: lines.length,
      checksum: `chk-${manifestId}`,
    };
    this.manifests.set(manifestId, { manifest, lines });
    this.prepareKeys.set(input.idempotencyKey, manifestId);
    if (fault?.mode === 'unknownAfter') throw new CapacityOutcomeUnknownError('prepare');
    return manifest;
  }

  async getManifest(manifestId: string) {
    const fault = this.fault('getManifest');
    if (fault?.mode === 'unknownBefore') throw new CapacityOutcomeUnknownError('getManifest');
    const found = this.manifests.get(manifestId);
    if (!found) this.reject('MANIFEST_NOT_FOUND', 404);
    return { manifest: found.manifest, lines: [...found.lines] };
  }

  async hold(input: CapacityHoldRequest) {
    const fault = this.fault('hold');
    if (fault?.mode === 'unknownBefore') throw new CapacityOutcomeUnknownError('hold');
    if (fault?.mode === 'reject') this.reject(fault.code ?? 'CAPACITY_UNAVAILABLE');
    const existingId = this.byAttempt.get(input.paymentAttemptId);
    if (existingId) {
      const existing = this.reservations.get(existingId)!;
      if (existing.keys.has(input.idempotencyKey)) return this.view(existing);
      this.reject('PAYMENT_ATTEMPT_ALREADY_RESERVED');
    }
    const { manifest, lines } = this.manifests.get(input.manifestId)!;
    if (manifest.checksum !== input.manifestChecksum) this.reject('MANIFEST_CHECKSUM_MISMATCH');
    const required = manifest.totalCrewMinutes;
    if (required > this.poolMinutes - this.held - this.sold) this.reject('CAPACITY_UNAVAILABLE');
    const minutesByCycle = new Map<number, number>();
    for (const line of lines) minutesByCycle.set(line.billingCycle, (minutesByCycle.get(line.billingCycle) ?? 0) + line.requiredCrewMinutes);
    const reservation: FakeReservation = {
      reservationId: `res-${input.paymentAttemptId}`,
      status: 'held',
      planId: input.planId,
      customerId: input.customerId,
      paymentAttemptId: input.paymentAttemptId,
      paymentAssociation: input.paymentAssociation,
      manifestId: input.manifestId,
      manifestVersion: 1,
      manifestChecksum: input.manifestChecksum,
      vendorId: 'vendor-1',
      capacityPoolId: 'pool-1',
      billingCycleCount: manifest.billingCycleCount,
      expectedAllocations: lines.length,
      requiredCrewMinutes: required,
      heldMinutes: required,
      confirmedMinutes: 0,
      renewalReservedMinutes: 0,
      releasedMinutes: 0,
      holdExpiresAt: new Date(this.clock().getTime() + this.holdTtlMs).toISOString(),
      version: 1,
      minutesByCycle,
      keys: new Set([input.idempotencyKey]),
    };
    this.held += required;
    this.reservations.set(reservation.reservationId, reservation);
    this.byAttempt.set(input.paymentAttemptId, reservation.reservationId);
    if (fault?.mode === 'unknownAfter') throw new CapacityOutcomeUnknownError('hold');
    return this.view(reservation);
  }

  async confirm(input: CapacityConfirmRequest) {
    const fault = this.fault('confirm');
    if (fault?.mode === 'unknownBefore') throw new CapacityOutcomeUnknownError('confirm');
    const reservation = this.require(input.reservationId);
    if (reservation.status === 'confirmed') {
      if (reservation.keys.has(input.idempotencyKey)) return this.view(reservation);
      this.reject('RESERVATION_ALREADY_CONFIRMED');
    }
    if (reservation.status === 'released') this.reject('RESERVATION_RELEASED');
    if (reservation.status === 'expired') this.reject('RESERVATION_EXPIRED');
    if (Date.parse(reservation.holdExpiresAt!) <= this.clock().getTime()) {
      this.expire(reservation);
      this.reject('RESERVATION_EXPIRED');
    }
    const unpaid = [...reservation.minutesByCycle.entries()]
      .filter(([cycle]) => !input.paidBillingCycles.includes(cycle))
      .reduce((sum, [, minutes]) => sum + minutes, 0);
    this.held -= reservation.requiredCrewMinutes;
    this.sold += reservation.requiredCrewMinutes;
    this.renewal += unpaid;
    Object.assign(reservation, {
      status: 'confirmed',
      heldMinutes: 0,
      confirmedMinutes: reservation.requiredCrewMinutes,
      renewalReservedMinutes: unpaid,
      paidBillingCycles: [...input.paidBillingCycles],
      confirmationReference: input.confirmationReference,
      version: reservation.version + 1,
    });
    this.allocate(reservation, this.manifests.get(reservation.manifestId)!.lines, input.paidBillingCycles);
    reservation.keys.add(input.idempotencyKey);
    if (fault?.mode === 'unknownAfter') throw new CapacityOutcomeUnknownError('confirm');
    return this.view(reservation);
  }

  async release(input: CapacityReleaseRequest) {
    const fault = this.fault('release');
    if (fault?.mode === 'unknownBefore') throw new CapacityOutcomeUnknownError('release');
    const reservation = this.require(input.reservationId);
    if (reservation.status === 'released' || reservation.status === 'expired') return this.view(reservation);
    if (reservation.status === 'confirmed') this.reject('RESERVATION_ALREADY_CONFIRMED');
    this.held -= reservation.requiredCrewMinutes;
    Object.assign(reservation, { status: 'released', heldMinutes: 0, releasedMinutes: reservation.requiredCrewMinutes });
    return this.view(reservation);
  }

  async getReservation(reservationId: string) {
    return this.view(this.require(reservationId));
  }

  async findByPaymentAttempt(paymentAttemptId: string) {
    const id = this.byAttempt.get(paymentAttemptId);
    return id ? this.view(this.reservations.get(id)!) : null;
  }

  readonly allocations = new Map<string, CapacityReservationAllocation[]>();
  /** Fails the next reads, as an unavailable Availability would. */
  allocationFaults = 0;

  async listAllocations(reservationId: string): Promise<CapacityReservationAllocation[]> {
    if (this.allocationFaults > 0) {
      this.allocationFaults -= 1;
      throw new CapacityOutcomeUnknownError('listAllocations');
    }
    return (this.allocations.get(reservationId) ?? []).map((allocation) => ({ ...allocation }));
  }

  private allocate(reservation: FakeReservation, lines: readonly CapacityManifestLine[], paid: readonly number[]): void {
    const all = this.allocations.get(reservation.reservationId) ?? [];
    this.allocations.set(reservation.reservationId, all);
    all.push(...lines.map((line): CapacityReservationAllocation => ({
      reservationId: reservation.reservationId, ordinal: line.ordinal, part: 0, allocationLineId: line.allocationLineId,
      occurrenceId: line.occurrenceId, billingCycle: line.billingCycle, serviceId: line.serviceId, serviceDate: line.serviceDate,
      capacityPoolId: line.capacityPoolId, date: line.serviceDate, crewId: line.crewResourceId, blockId: 'block-1',
      crewMinutes: line.requiredCrewMinutes, status: paid.includes(line.billingCycle) ? 'confirmed' : 'renewalReserved',
    })));
  }

  private ruleDates(start: string, preferred?: readonly ServiceWeekday[]): string[] | undefined {
    if (!this.shape.days) return undefined;
    const days = preferred?.length ? preferred : this.shape.days;
    const dates: string[] = [];
    for (let date = start; date < addMonths(start, 1); date = addDays(date, 1)) if (days.includes(serviceWeekdayOf(date))) dates.push(date);
    return dates;
  }

  /** Gives allocations back and moves every balance with them. */
  private giveBack(reservation: FakeReservation, match: (allocation: CapacityReservationAllocation) => boolean): void {
    for (const allocation of this.allocations.get(reservation.reservationId) ?? []) {
      if ((allocation.status !== 'confirmed' && allocation.status !== 'renewalReserved') || !match(allocation)) continue;
      const minutes = allocation.crewMinutes;
      if (allocation.status === 'renewalReserved') {
        this.renewal -= minutes;
        reservation.renewalReservedMinutes -= minutes;
      }
      this.sold -= minutes;
      reservation.confirmedMinutes -= minutes;
      reservation.releasedMinutes += minutes;
      reservation.minutesByCycle.set(allocation.billingCycle, reservation.minutesByCycle.get(allocation.billingCycle)! - minutes);
      allocation.status = 'released';
    }
  }

  planReleaseFaults = 0;
  readonly planReleases: CapacityPlanReleaseRequest[] = [];

  async releasePlan(input: CapacityPlanReleaseRequest) {
    if (this.planReleaseFaults > 0) {
      this.planReleaseFaults -= 1;
      throw new CapacityOutcomeUnknownError('releaseRenewalCycles');
    }
    this.planReleases.push(input);
    const reservation = this.require(input.reservationId);
    this.giveBack(reservation, (allocation) => allocation.date >= input.fromDate && !(input.keepOrdinals ?? []).includes(allocation.ordinal));
    reservation.renewalReleasedFromCycle ??= (reservation.paidBillingCycles?.length ?? 1) + 1;
    return this.view(reservation);
  }

  /** Days nobody has capacity for. */
  readonly fullDays = new Set<string>();

  async reviseSchedule(input: CapacityScheduleRevisionRequest): Promise<CapacityScheduleRevisionResult> {
    const reservation = this.require(input.reservationId);
    if (input.preferredDays.some((day) => this.fullDays.has(day))) this.reject('CAPACITY_UNAVAILABLE');
    const allocations = this.allocations.get(input.reservationId)!;
    const { manifest, lines } = this.manifests.get(reservation.manifestId)!;
    const billingCycles: CapacityScheduleRevisionResult['billingCycles'] = [];
    for (let cycle = input.fromBillingCycle; cycle <= reservation.billingCycleCount; cycle += 1) {
      const wanted = this.ruleDates(addMonths(manifest.planningStartDate, cycle - 1), input.preferredDays as ServiceWeekday[])!;
      const active = () => allocations.filter((item) => item.billingCycle === cycle && (item.status === 'confirmed' || item.status === 'renewalReserved'));
      if (active().map((item) => item.date).sort().join() !== wanted.join()) {
        this.giveBack(reservation, (item) => item.billingCycle === cycle);
        const paid = (reservation.paidBillingCycles ?? []).includes(cycle);
        const next = Math.max(...allocations.map((item) => item.ordinal)) + 1;
        this.allocate(reservation, wanted.map((date, index) => ({
          ...lines[0], ordinal: next + index, billingCycle: cycle, cycleOccurrence: index + 1, serviceDate: date,
          allocationLineId: `${reservation.reservationId}-moved-${next + index}`, occurrenceId: `${reservation.planId}-c${cycle}-moved-${next + index}`,
        })), paid ? [cycle] : []);
        const minutes = wanted.length * this.shape.minutesPerVisit;
        this.sold += minutes;
        reservation.confirmedMinutes += minutes;
        if (!paid) {
          this.renewal += minutes;
          reservation.renewalReservedMinutes += minutes;
        }
        reservation.minutesByCycle.set(cycle, minutes);
      }
      billingCycles.push({ billingCycle: cycle, visitsByService: { [lines[0].serviceId]: wanted.length } });
    }
    return { reservationId: input.reservationId, preferredDays: input.preferredDays, billingCycles };
  }

  async confirmRenewalCycle(input: CapacityRenewalConfirmRequest) {
    if (this.renewalFault === 'unknownBefore') {
      this.renewalFault = undefined;
      throw new CapacityOutcomeUnknownError('confirmRenewalCycle');
    }
    const reservation = this.require(input.reservationId);
    const paid = reservation.paidBillingCycles ?? [];
    const owner = this.renewalKeys.get(`${input.reservationId}#${input.billingCycle}`);
    if (owner && owner !== input.idempotencyKey) this.reject('IDEMPOTENCY_CONFLICT');
    if (reservation.renewalReleasedFromCycle !== undefined && input.billingCycle >= reservation.renewalReleasedFromCycle) this.reject('RENEWAL_CYCLE_RELEASED');
    this.renewalKeys.set(`${input.reservationId}#${input.billingCycle}`, input.idempotencyKey);
    if (!paid.includes(input.billingCycle)) {
      const minutes = reservation.minutesByCycle.get(input.billingCycle) ?? 0;
      this.renewal -= minutes;
      reservation.renewalReservedMinutes -= minutes;
      reservation.paidBillingCycles = [...paid, input.billingCycle].sort((a, b) => a - b);
      for (const allocation of this.allocations.get(input.reservationId) ?? []) {
        if (allocation.billingCycle === input.billingCycle && allocation.status === 'renewalReserved') allocation.status = 'confirmed';
      }
    }
    return this.view(reservation);
  }

  /** Closed sales refuse new preparation only; existing holds and plans carry on. */
  salesClosed = false;
  renewalFault?: 'unknownBefore';
  private readonly renewalKeys = new Map<string, string>();
  /** Cycles Availability would add on the next extension call, and why it cannot add more. */
  extendable = 0;
  extendBlocked?: CapacityRenewalExtensionResult['blocked'];
  nextEligibleDate = '2099-01-01';
  private readonly extensions = new Map<string, CapacityRenewalExtension[]>();

  async extendRenewalCycles(input: { reservationId: string }): Promise<CapacityRenewalExtensionResult> {
    const reservation = this.require(input.reservationId);
    if (reservation.renewalReleasedFromCycle !== undefined) this.reject('RENEWAL_CYCLE_RELEASED');
    const added = this.extensions.get(input.reservationId) ?? [];
    this.extensions.set(input.reservationId, added);
    for (; this.extendable > 0; this.extendable -= 1) {
      const original = this.manifests.get(reservation.manifestId)!;
      const billingCycle = reservation.billingCycleCount + 1;
      const manifestId = `${reservation.manifestId}-c${billingCycle}`;
      const startDate = addMonths(original.manifest.planningStartDate, billingCycle - 1);
      const dates = this.ruleDates(startDate);
      const last = Math.max(...this.allocations.get(input.reservationId)!.map((item) => item.ordinal));
      const template = original.lines.filter((line) => line.billingCycle === 1);
      const lines = (dates ?? template).map((_, index) => {
        const line = template[index] ?? template[0];
        const ordinal = last + index + 1;
        return {
          ...line, manifestId, ordinal, billingCycle, allocationLineId: `${manifestId}-line-${ordinal}`,
          occurrenceId: `${reservation.planId}-c${billingCycle}-o${index + 1}`, serviceDate: dates ? dates[index] : addDays(startDate, index),
        };
      });
      this.manifests.set(manifestId, { manifest: { ...original.manifest, manifestId, lineCount: lines.length, checksum: `chk-${manifestId}` }, lines });
      this.allocate(reservation, lines, []);
      const minutes = lines.length * this.shape.minutesPerVisit;
      this.sold += minutes;
      this.renewal += minutes;
      reservation.confirmedMinutes += minutes;
      reservation.renewalReservedMinutes += minutes;
      reservation.minutesByCycle.set(billingCycle, minutes);
      reservation.billingCycleCount = billingCycle;
      added.push({ billingCycle, startDate, endDateExclusive: addMonths(startDate, 1), manifestId });
    }
    return {
      reservationId: input.reservationId,
      billingCycleCount: reservation.billingCycleCount,
      extensions: [...added],
      nextEligibleDate: this.nextEligibleDate,
      ...(this.extendBlocked ? { blocked: this.extendBlocked } : {}),
    };
  }

  async releaseRenewalCycles(input: CapacityRenewalReleaseRequest) {
    const reservation = this.require(input.reservationId);
    if (reservation.renewalReleasedFromCycle !== undefined) return this.view(reservation);
    const paid = reservation.paidBillingCycles ?? [];
    this.giveBack(reservation, (allocation) => allocation.billingCycle >= input.fromBillingCycle && !paid.includes(allocation.billingCycle));
    reservation.renewalReleasedFromCycle = input.fromBillingCycle;
    return this.view(reservation);
  }

  /** Availability's hold-expiry worker: asks Booking before releasing a pending checkout. */
  async runExpiryWorker(disposition: (attemptId: string) => Promise<CapacityPaymentDisposition>): Promise<number> {
    let expired = 0;
    for (const reservation of this.reservations.values()) {
      if (reservation.status !== 'held' || Date.parse(reservation.holdExpiresAt!) > this.clock().getTime()) continue;
      const answer = await disposition(reservation.paymentAttemptId);
      if (answer === 'failed' || answer === 'noPaymentInitiated') {
        this.expire(reservation);
        expired += 1;
      }
    }
    return expired;
  }

  /** Bucket totals equal the sum of reservation balances (the Phase 3 audit invariant). */
  balances() {
    let held = 0;
    let sold = 0;
    let renewal = 0;
    for (const reservation of this.reservations.values()) {
      held += reservation.heldMinutes;
      sold += reservation.confirmedMinutes;
      renewal += reservation.renewalReservedMinutes;
    }
    return { held, sold, renewal, bucketHeld: this.held, bucketSold: this.sold, bucketRenewal: this.renewal };
  }

  private expire(reservation: FakeReservation): void {
    if (reservation.status !== 'held') return;
    this.held -= reservation.requiredCrewMinutes;
    Object.assign(reservation, { status: 'expired', heldMinutes: 0, releasedMinutes: reservation.requiredCrewMinutes });
  }

  private require(reservationId: string): FakeReservation {
    const reservation = this.reservations.get(reservationId);
    if (!reservation) this.reject('RESERVATION_NOT_FOUND', 404);
    return reservation;
  }

  private view(reservation: FakeReservation): CapacityReservation {
    const { minutesByCycle: _m, keys: _k, ...view } = reservation;
    return { ...view };
  }
}

export const WEBHOOK_TEST_SECRET = 'whsec_test_only';

export function webhookSignature(raw: string): string {
  return createHmac('sha256', WEBHOOK_TEST_SECRET).update(raw).digest('hex');
}

export function paymentSignature(orderId: string, paymentId: string): string {
  return `sig_${orderId}_${paymentId}`;
}

type OrderFault = 'reject' | 'unknownCreated' | 'unknownNotCreated';

/** In-memory Razorpay: no network, no real money. */
export class FakeRazorpay implements RazorpayGateway {
  readonly orders = new Map<string, RazorpayOrderState>();
  readonly payments = new Map<string, RazorpayPayment>();
  readonly refunds: RazorpayRefund[] = [];
  readonly orderFaults: OrderFault[] = [];
  createOrderCalls = 0;
  private sequence = 0;
  /** Razorpay ids are globally unique; tests share one table, so ids must not repeat across instances. */
  private readonly prefix = randomBytes(6).toString('hex');

  isConfigured() {
    return true;
  }

  publicKeyId() {
    return 'rzp_test_key';
  }

  async createOrder(input: { amountPaise: number; currency: string; receipt: string; notes: Record<string, string> }) {
    this.createOrderCalls += 1;
    const fault = this.orderFaults.shift();
    if (fault === 'reject') throw new BookingError('PAYMENT_PROVIDER_REJECTED', 'rejected', 502, undefined, true);
    if (fault === 'unknownNotCreated') throw new BookingError('PAYMENT_PROVIDER_UNAVAILABLE', 'timeout', 502, undefined, true);
    this.sequence += 1;
    const order: RazorpayOrderState = {
      id: `order_${this.prefix}${this.sequence}`,
      amount: input.amountPaise,
      currency: input.currency,
      receipt: input.receipt,
      status: 'created',
      amountPaid: 0,
      amountDue: input.amountPaise,
    };
    this.orders.set(order.id, order);
    if (fault === 'unknownCreated') throw new BookingError('PAYMENT_PROVIDER_UNAVAILABLE', 'timeout', 502, undefined, true);
    return { id: order.id, amount: order.amount, currency: order.currency, receipt: order.receipt, status: order.status };
  }

  /** Customer pays in the Razorpay checkout. */
  pay(orderId: string, options: { amount?: number; status?: string } = {}): string {
    const order = this.orders.get(orderId)!;
    this.sequence += 1;
    const payment: RazorpayPayment = {
      id: `pay_${this.prefix}${this.sequence}`,
      orderId,
      amount: options.amount ?? order.amount,
      currency: order.currency,
      status: options.status ?? 'captured',
      captured: (options.status ?? 'captured') === 'captured',
      amountRefunded: 0,
    };
    this.payments.set(payment.id, payment);
    return payment.id;
  }

  verifyPaymentSignature(input: { orderId: string; paymentId: string; signature: string }) {
    return input.signature === paymentSignature(input.orderId, input.paymentId);
  }

  verifyWebhookSignature(raw: string, signature: string) {
    return signature === webhookSignature(raw);
  }

  async fetchPayment(paymentId: string) {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new BookingError('PAYMENT_PROVIDER_NOT_FOUND', 'missing', 404, undefined, false);
    return { ...payment };
  }

  async fetchOrder(orderId: string) {
    const order = this.orders.get(orderId);
    if (!order) throw new BookingError('PAYMENT_PROVIDER_NOT_FOUND', 'missing', 404, undefined, false);
    return { ...order };
  }

  async fetchOrderPayments(orderId: string) {
    return [...this.payments.values()].filter((payment) => payment.orderId === orderId);
  }

  async findOrdersByReceipt(receipt: string) {
    return [...this.orders.values()].filter((order) => order.receipt === receipt);
  }

  async createRefund(input: { paymentId: string; amountPaise: number; receipt: string; notes: Record<string, string> }) {
    const refund = { id: `rfnd_${this.refunds.length + 1}`, paymentId: input.paymentId, amount: input.amountPaise, status: 'processed' };
    this.refunds.push(refund);
    return refund;
  }
}
