/**
 * Import first in capacity specs: the shared DynamoDB client reads region and
 * endpoint when it is first imported. Set CAPACITY_DYNAMODB_LOCAL_ENDPOINT
 * (e.g. http://localhost:8765) to run the store-backed specs against DynamoDB Local.
 */
export const DYNAMODB_LOCAL_ENDPOINT = process.env.CAPACITY_DYNAMODB_LOCAL_ENDPOINT?.trim() || undefined;

process.env.AWS_REGION ??= 'ap-south-1';
process.env.DYNAMODB_TABLE_NAME = `availability-capacity-test-${process.pid}-${Date.now()}`;
process.env.CAPACITY_INVENTORY_MODE ??= 'shadow';

if (DYNAMODB_LOCAL_ENDPOINT) {
  process.env.AWS_ENDPOINT_URL_DYNAMODB = DYNAMODB_LOCAL_ENDPOINT;
  process.env.AWS_ACCESS_KEY_ID ??= 'local';
  process.env.AWS_SECRET_ACCESS_KEY ??= 'local';
}
