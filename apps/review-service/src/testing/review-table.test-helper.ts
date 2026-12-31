/* eslint-disable mvrx/no-direct-dynamodb -- test-only: provisions and inspects throwaway DynamoDB Local tables */
/**
 * Import first: the shared DynamoDB client reads region and endpoint when it is first
 * imported. Set CAPACITY_DYNAMODB_LOCAL_ENDPOINT (e.g. http://localhost:8765) to run the
 * specs that need real conditional writes and transactions; without it they are skipped.
 */
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  PutItemCommand,
  ScanCommand,
} from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

const endpoint = process.env.CAPACITY_DYNAMODB_LOCAL_ENDPOINT?.trim() || undefined;
const tableName = `review-test-${process.pid}-${Date.now()}`;

if (endpoint) {
  process.env.AWS_REGION ??= 'ap-south-1';
  process.env.AWS_ENDPOINT_URL_DYNAMODB = endpoint;
  process.env.AWS_ACCESS_KEY_ID ??= 'local';
  process.env.AWS_SECRET_ACCESS_KEY ??= 'local';
  process.env.DYNAMODB_TABLE_NAME = tableName;
}

export const describeWithDynamo = endpoint ? describe : describe.skip;

const client = endpoint ? new DynamoDBClient({ endpoint, region: process.env.AWS_REGION }) : undefined;

export type Row = Record<string, unknown> & { PK: string; SK: string };

const schema = (pk: string, sk: string) => [
  { AttributeName: pk, KeyType: 'HASH' as const },
  { AttributeName: sk, KeyType: 'RANGE' as const },
];

export const reviewTable = {
  async create(): Promise<void> {
    await client?.send(new CreateTableCommand({
      TableName: tableName,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: ['PK', 'SK', 'GSI1PK', 'GSI1SK', 'GSI2PK', 'GSI2SK'].map((name) => ({
        AttributeName: name,
        AttributeType: 'S' as const,
      })),
      KeySchema: schema('PK', 'SK'),
      GlobalSecondaryIndexes: [
        { IndexName: 'GSI1', KeySchema: schema('GSI1PK', 'GSI1SK'), Projection: { ProjectionType: 'ALL' } },
        { IndexName: 'GSI2', KeySchema: schema('GSI2PK', 'GSI2SK'), Projection: { ProjectionType: 'KEYS_ONLY' } },
      ],
    }));
  },
  async drop(): Promise<void> {
    await client?.send(new DeleteTableCommand({ TableName: tableName }));
    client?.destroy();
  },
  async put(row: object): Promise<void> {
    await client?.send(new PutItemCommand({ TableName: tableName, Item: marshall(row, { removeUndefinedValues: true }) }));
  },
  async rows(entityType?: string): Promise<Row[]> {
    const page = await client?.send(new ScanCommand({ TableName: tableName, ConsistentRead: true }));
    return (page?.Items ?? [])
      .map((item) => unmarshall(item) as Row)
      .filter((row) => !entityType || row.entityType === entityType);
  },
};
