import { BaseError } from '@api-hub/utils';
import type { VendorCommitmentSupply } from '@api-hub/event-platform';

import { CapacityCommitmentDdbItem } from '../domain/capacity-commitment';
import {
  commitmentSchemaVersion,
  isCrewMinuteCommitment,
  toCommitmentSupply,
} from '../domain/commitment-supply';
import {
  CapacityProposalsRepository,
  getCapacityProposalsRepository,
} from '../repositories/capacity-proposals.repository';
import { CapacityCommitmentLookupFact, toCommitmentFact } from './capacity-commitment-lookup.service';

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const MAX_VERSION = 999_999;

export interface CommitmentSupplyEntry {
  commitmentId: string;
  schemaVersion: number;
  /**
   * Crew-minute supply at the requested (or current) version. Null for legacy
   * slot-unit commitments: their quantity is not convertible to crew minutes and
   * needs operational review before Availability can model it.
   */
  supply: VendorCommitmentSupply | null;
  /** The same facts lookupCapacityCommitments returns. */
  legacy: CapacityCommitmentLookupFact;
}

export type CommitmentSupplyQuery =
  | { commitmentId: string; commitmentVersion?: number }
  | { capacityPoolId: string }
  | { vendorId: string };

function invalid(message: string): BaseError {
  return new BaseError(message, 400, 'VALIDATION_ERROR');
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ID.test(value.trim())) {
    throw invalid(`${field} is invalid`);
  }
  return value.trim();
}

/**
 * Internal retrieval contract for committed supply (Phase 2 Availability input).
 * Revisions are immutable, so a (commitmentId, commitmentVersion) read always
 * returns the same terms the matching VendorCommitment* event carried.
 */
export class CapacityCommitmentSupplyService {
  constructor(
    private readonly repository: Pick<
      CapacityProposalsRepository,
      'getCommitmentById' | 'getCommitment' | 'getCommitmentRevision' | 'listPoolMembers' | 'listCommitments'
    > = getCapacityProposalsRepository(),
  ) {}

  parseQuery(event: Record<string, unknown> | null | undefined): CommitmentSupplyQuery {
    const keys = ['commitmentId', 'capacityPoolId', 'vendorId'].filter((key) => event?.[key] !== undefined);
    if (keys.length !== 1) {
      throw invalid('Provide exactly one of commitmentId, capacityPoolId or vendorId');
    }
    if (event?.commitmentId !== undefined) {
      const version = event.commitmentVersion;
      if (version !== undefined && (!Number.isInteger(version) || (version as number) < 1 || (version as number) > MAX_VERSION)) {
        throw invalid('commitmentVersion must be a positive integer');
      }
      return {
        commitmentId: requireId(event.commitmentId, 'commitmentId'),
        ...(version !== undefined ? { commitmentVersion: version as number } : {}),
      };
    }
    if (event?.capacityPoolId !== undefined) {
      return { capacityPoolId: requireId(event.capacityPoolId, 'capacityPoolId') };
    }
    return { vendorId: requireId(event?.vendorId, 'vendorId') };
  }

  async read(query: CommitmentSupplyQuery): Promise<CommitmentSupplyEntry[]> {
    if ('commitmentId' in query) {
      const commitment = await this.repository.getCommitmentById(query.commitmentId);
      if (!commitment) return [];
      if (query.commitmentVersion === undefined) return [toEntry(commitment)];
      const revision = isCrewMinuteCommitment(commitment)
        ? await this.repository.getCommitmentRevision(commitment.vendorId, commitment.commitmentId, query.commitmentVersion)
        : null;
      return revision ? [{ ...toEntry(commitment), supply: revision.supply }] : [];
    }
    if ('capacityPoolId' in query) {
      const members = await this.repository.listPoolMembers(query.capacityPoolId);
      const commitments = await Promise.all(
        members.map((member) => this.repository.getCommitment(member.vendorId, member.commitmentId)),
      );
      return commitments
        .filter((item): item is CapacityCommitmentDdbItem => item !== null)
        .map(toEntry);
    }
    const commitments = await this.repository.listCommitments(query.vendorId);
    return commitments.map(toEntry);
  }
}

function toEntry(item: CapacityCommitmentDdbItem): CommitmentSupplyEntry {
  return {
    commitmentId: item.commitmentId,
    schemaVersion: commitmentSchemaVersion(item),
    supply: isCrewMinuteCommitment(item) ? toCommitmentSupply(item) : null,
    legacy: toCommitmentFact(item),
  };
}

let service: CapacityCommitmentSupplyService | undefined;

export function getCapacityCommitmentSupplyService(): CapacityCommitmentSupplyService {
  if (!service) {
    service = new CapacityCommitmentSupplyService();
  }
  return service;
}
