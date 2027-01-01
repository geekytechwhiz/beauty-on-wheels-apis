import { BaseRepository } from '@api-hub/utils';

import { env } from '../configs/env.config';
import { AvailabilityKeyBuilder } from '../domain/keys';
import { WorkingHoursItem } from '../types/records';

export class AvailabilityRepository extends BaseRepository {
  public getTableName(): string {
    return env.DYNAMODB_TABLE_NAME;
  }

  async getWorkingHours(
    vendorId: string,
    branchId: string,
  ): Promise<WorkingHoursItem | null> {
    return this.get<WorkingHoursItem>(this.getTableName(), {
      PK: AvailabilityKeyBuilder.schedulePk(vendorId, branchId),
      SK: AvailabilityKeyBuilder.scheduleSk(),
    });
  }
}

let repository: AvailabilityRepository;

export function getAvailabilityRepository(): AvailabilityRepository {
  if (!repository) {
    repository = new AvailabilityRepository();
  }
  return repository;
}
