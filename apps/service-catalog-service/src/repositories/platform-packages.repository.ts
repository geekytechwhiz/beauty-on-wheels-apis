/* eslint-disable mvrx/enforce-platform-logger */
import { BaseRepository } from '@api-hub/utils';
import type { ServiceRecurrence } from '@api-hub/event-platform';

import { env } from '../configs/env.config';
import type { BillingPeriod } from '../domain/offering-lifecycle';
import type { SalesControlSupply } from '../domain/sales-supply';
import { CatalogKeyBuilder } from '../utils/constants/catalog-key-builder';

export type PlatformPackageStatus = 'draft' | 'published' | 'paused' | 'archived';

export interface PlatformPackageIncludedService {
  name: string;
  serviceKey: string;
  categoryId: string;
  description?: string;
  visitsPerPeriod: number;
  /** Simultaneous workers per visit; absent = 1. */
  requiredWorkers?: number;
  durationMinutes: number;
  /** Absent = `visitsPerPeriod` visits per billing cycle. */
  recurrence?: ServiceRecurrence;
}

export interface PlatformPackageVehiclePrice {
  vehicleType: string;
  /** Whole rupees: ₹649 is 649. Booking converts to paise only for the payment provider. */
  price: number;
  durationMinutes: number;
}

export interface PlatformPackageVisitWindow {
  visitWindowId: string;
  label: string;
  allDay?: boolean;
  startTime?: string;
  endTime?: string;
  preferredDays?: Array<'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN'>;
  timezone?: string;
}

export interface PlatformPackageRecord {
  PK: string;
  SK: string;
  entityType: 'PlatformPackage';
  packageId: string;
  name: string;
  description?: string;
  categoryId: string;
  billingPeriod: BillingPeriod;
  currency: 'INR';
  displayOrder: number;
  status: PlatformPackageStatus;
  includedServices: PlatformPackageIncludedService[];
  vehiclePricing: PlatformPackageVehiclePrice[];
  visitWindows?: PlatformPackageVisitWindow[];
  /** Inclusive civil dates for new purchases. Absent effectiveUntil means evergreen. */
  effectiveFrom?: string;
  effectiveUntil?: string;
  /** Absent means supported. */
  autoRenewSupported?: boolean;
  version: number;
  publishedVersion?: number;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
}

export interface PlatformPackageRevision extends Omit<PlatformPackageRecord, 'entityType'> {
  entityType: 'PlatformPackageRevision';
  revisionOf: string;
}

export interface PlatformPackageSalesControl {
  PK: string;
  SK: string;
  entityType: 'PlatformPackageSalesControl';
  packageId: string;
  categoryId: string;
  communityId: string;
  enabled: boolean;
  reason: string;
  /**
   * Primary fulfilment vendor for this community sales-control row.
   * Mirrored on GSI3 reads so customer discovery can return vendorId
   * without re-deriving from fulfilmentVendorIds. Absent while awaiting supply.
   */
  vendorId?: string;
  fulfilmentVendorIds: string[];
  capacityCommitmentIds: string[];
  /** Days and hours of the linked commitments when this version was saved. Absent on older rows. */
  supply?: SalesControlSupply[];
  /** When and by whom sales were last closed. Kept until sales open again. */
  closedAt?: string;
  closedBy?: string;
  effectiveFrom?: string;
  effectiveUntil?: string;
  version: number;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
  GSI3PK?: string;
  GSI3SK?: string;
}

export interface PlatformPackageSalesControlRevision
  extends Omit<PlatformPackageSalesControl, 'entityType' | 'GSI3PK' | 'GSI3SK'> {
  entityType: 'PlatformPackageSalesControlRevision';
}

const SALES_HISTORY_LIMIT = 50;

const TABLE = () => env.DYNAMODB_TABLE_NAME;

export class PlatformPackagesRepository extends BaseRepository {
  async getPackage(packageId: string): Promise<PlatformPackageRecord | null> {
    return super.get<PlatformPackageRecord>(TABLE(), { PK: CatalogKeyBuilder.platformPackagePk(packageId), SK: CatalogKeyBuilder.platformPackageSk() });
  }

  async list(params: { categoryId?: string; status?: string; limit?: number; lastEvaluatedKey?: Record<string, unknown> }) {
    const filters: string[] = [];
    const names: Record<string, string> = { '#pk': 'PK', '#sk': 'SK' };
    const values: Record<string, unknown> = { ':pk': CatalogKeyBuilder.platformPackageIndexPk(), ':prefix': 'PACKAGE#' };
    if (params.categoryId) { names['#categoryId'] = 'categoryId'; values[':categoryId'] = params.categoryId; filters.push('#categoryId = :categoryId'); }
    if (params.status) { names['#status'] = 'status'; values[':status'] = params.status; filters.push('#status = :status'); }
    return this.queryPage<PlatformPackageRecord>({
      TableName: TABLE(), KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)',
      ExpressionAttributeNames: names, ExpressionAttributeValues: values,
      ...(filters.length ? { FilterExpression: filters.join(' AND ') } : {}),
      Limit: params.limit, ExclusiveStartKey: params.lastEvaluatedKey as any,
    });
  }

  async getRevision(packageId: string, version: number): Promise<PlatformPackageRevision | null> {
    return super.get<PlatformPackageRevision>(TABLE(), { PK: CatalogKeyBuilder.platformPackagePk(packageId), SK: CatalogKeyBuilder.platformPackageRevisionSk(version) });
  }

  async listRevisions(packageId: string): Promise<PlatformPackageRevision[]> {
    return this.queryAll<PlatformPackageRevision>({ TableName: TABLE(), KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)', ExpressionAttributeNames: { '#pk': 'PK', '#sk': 'SK' }, ExpressionAttributeValues: { ':pk': CatalogKeyBuilder.platformPackagePk(packageId), ':prefix': 'REVISION#' } });
  }

  async create(record: PlatformPackageRecord): Promise<void> {
    await this.transactWrite({ TransactItems: [
      { Put: { TableName: TABLE(), Item: record, ConditionExpression: 'attribute_not_exists(PK)' } },
      { Put: { TableName: TABLE(), Item: indexRecord(record) } },
      { Put: { TableName: TABLE(), Item: revisionRecord(record) } },
    ] });
  }

  async save(record: PlatformPackageRecord, expectedVersion: number): Promise<void> {
    await this.transactWrite({ TransactItems: [
      { Put: { TableName: TABLE(), Item: record, ConditionExpression: 'attribute_exists(PK) AND version = :version', ExpressionAttributeValues: { ':version': expectedVersion } } },
      { Put: { TableName: TABLE(), Item: indexRecord(record) } },
      { Put: { TableName: TABLE(), Item: revisionRecord(record), ConditionExpression: 'attribute_not_exists(PK)' } },
    ] });
  }

  async getSalesControl(packageId: string, communityId: string): Promise<PlatformPackageSalesControl | null> {
    return super.get<PlatformPackageSalesControl>(TABLE(), { PK: CatalogKeyBuilder.platformPackagePk(packageId), SK: CatalogKeyBuilder.platformPackageSalesSk(communityId) });
  }

  async listAllIndex(): Promise<PlatformPackageRecord[]> {
    return this.queryAll<PlatformPackageRecord>({
      TableName: TABLE(),
      KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)',
      ExpressionAttributeNames: { '#pk': 'PK', '#sk': 'SK' },
      ExpressionAttributeValues: {
        ':pk': CatalogKeyBuilder.platformPackageIndexPk(),
        ':prefix': 'PACKAGE#',
      },
    });
  }

  async listSalesControls(packageId: string): Promise<PlatformPackageSalesControl[]> {
    return this.queryAll<PlatformPackageSalesControl>({ TableName: TABLE(), KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)', ExpressionAttributeNames: { '#pk': 'PK', '#sk': 'SK' }, ExpressionAttributeValues: { ':pk': CatalogKeyBuilder.platformPackagePk(packageId), ':prefix': CatalogKeyBuilder.platformPackageSalesPrefix() } });
  }

  async listEnabledForCommunity(communityId: string, categoryId?: string | null): Promise<PlatformPackageSalesControl[]> {
    const pk = CatalogKeyBuilder.communityGsi3Pk(communityId);
    const items = await this.queryAll<PlatformPackageSalesControl>(
      categoryId
        ? {
            TableName: TABLE(),
            IndexName: 'GSI3',
            KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)',
            ExpressionAttributeNames: { '#pk': 'GSI3PK', '#sk': 'GSI3SK' },
            ExpressionAttributeValues: {
              ':pk': pk,
              ':prefix': CatalogKeyBuilder.platformPackageCommunityGsi3Prefix(categoryId),
            },
          }
        : {
            TableName: TABLE(),
            IndexName: 'GSI3',
            KeyConditionExpression: '#pk = :pk',
            ExpressionAttributeNames: { '#pk': 'GSI3PK' },
            ExpressionAttributeValues: { ':pk': pk },
          },
    );
    return items.filter(
      (item) => item.entityType === 'PlatformPackageSalesControl' && item.enabled === true,
    );
  }

  /** Writes the control and an immutable copy of the same version together. */
  async saveSalesControl(record: PlatformPackageSalesControl, expectedVersion?: number): Promise<void> {
    await this.transactWrite({ TransactItems: [
      { Put: { TableName: TABLE(), Item: record, ConditionExpression: expectedVersion === undefined ? 'attribute_not_exists(PK)' : 'version = :version', ...(expectedVersion === undefined ? {} : { ExpressionAttributeValues: { ':version': expectedVersion } }) } },
      { Put: { TableName: TABLE(), Item: salesRevisionRecord(record), ConditionExpression: 'attribute_not_exists(PK)' } },
    ] });
  }

  /** Newest first, bounded. History starts with the first save after this row type was introduced. */
  async listSalesControlHistory(packageId: string, communityId: string): Promise<PlatformPackageSalesControlRevision[]> {
    const page = await this.queryPage<PlatformPackageSalesControlRevision>({
      TableName: TABLE(),
      KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)',
      ExpressionAttributeNames: { '#pk': 'PK', '#sk': 'SK' },
      ExpressionAttributeValues: { ':pk': CatalogKeyBuilder.platformPackagePk(packageId), ':prefix': CatalogKeyBuilder.platformPackageSalesHistoryPrefix(communityId) },
      ScanIndexForward: false,
      Limit: SALES_HISTORY_LIMIT,
    });
    return page.items;
  }
}

function salesRevisionRecord(record: PlatformPackageSalesControl): PlatformPackageSalesControlRevision {
  const { GSI3PK: _pk, GSI3SK: _sk, ...data } = record;
  return { ...data, SK: CatalogKeyBuilder.platformPackageSalesHistorySk(record.communityId, record.version), entityType: 'PlatformPackageSalesControlRevision' };
}
function indexRecord(record: PlatformPackageRecord): Record<string, unknown> {
  return { ...record, PK: CatalogKeyBuilder.platformPackageIndexPk(), SK: CatalogKeyBuilder.platformPackageIndexSk(record.packageId), entityType: 'PlatformPackageIndex' };
}
function revisionRecord(record: PlatformPackageRecord): PlatformPackageRevision {
  return { ...record, SK: CatalogKeyBuilder.platformPackageRevisionSk(record.version), entityType: 'PlatformPackageRevision', revisionOf: record.packageId };
}

let repository: PlatformPackagesRepository | undefined;
export function getPlatformPackagesRepository(): PlatformPackagesRepository {
  if (!repository) repository = new PlatformPackagesRepository();
  return repository;
}
