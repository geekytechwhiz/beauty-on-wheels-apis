import { EntityIdGenerator } from '@api-hub/utils';

export function newHoldId(): string {
  return EntityIdGenerator.HoldId();
}
