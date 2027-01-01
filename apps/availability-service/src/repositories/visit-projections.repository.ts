import { BaseRepository } from '@api-hub/utils';

import { env } from '../configs/env.config';
import { VisitProjection } from '../domain/visit-projection';

const ENTITY = 'VisitConfig';

interface ProjectionItem extends VisitProjection {
  PK: string;
  SK: string;
  entityType: typeof ENTITY;
}

export class VisitProjectionRepository extends BaseRepository {
  public getTableName(): string {
    return env.DYNAMODB_TABLE_NAME;
  }

  async list(vendorId: string): Promise<VisitProjection[]> {
    const items = await this.queryAll<ProjectionItem>({
      TableName: this.getTableName(),
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: {
        ':pk': `VENDOR#${vendorId}`,
        ':prefix': 'VISIT_CONFIG#',
      },
    });
    return items.filter((item) => item.entityType === ENTITY).map(strip);
  }
}

function strip(item: ProjectionItem): VisitProjection {
  const { PK: _pk, SK: _sk, entityType: _entity, ...projection } = item;
  return projection;
}

let repository: VisitProjectionRepository | undefined;

export function getVisitProjectionRepository(): VisitProjectionRepository {
  if (!repository) {
    repository = new VisitProjectionRepository();
  }
  return repository;
}
