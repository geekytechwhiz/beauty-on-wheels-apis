/* eslint-disable mvrx/no-direct-dynamodb -- test-only: provisions and inspects throwaway DynamoDB Local tables */
import { DYNAMODB_LOCAL_ENDPOINT } from './capacity-test-env.test-helper';

import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  ScanCommand,
} from '@aws-sdk/client-dynamodb';
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';

import { MemoryDynamo } from '../../repositories/memory-dynamo.test-helper';
import { resetCapacityInventoryConfigForTests } from '../config';

type Item = Record<string, unknown> & { PK: string; SK: string };

export interface CapacityTestStore {
  readonly mode: 'memory' | 'dynamodbLocal';
  reset(): Promise<void>;
  dump(): Promise<Item[]>;
  teardown(): Promise<void>;
}

let tableCounter = 0;

/**
 * Backing store for capacity specs: an in-memory DynamoDB fake by default, or
 * a fresh DynamoDB Local table per test when CAPACITY_DYNAMODB_LOCAL_ENDPOINT
 * is set. Only DynamoDB Local exercises real conditional-write and
 * transaction semantics; the fake models them.
 */
export function createCapacityTestStore(): CapacityTestStore {
  if (DYNAMODB_LOCAL_ENDPOINT) return createLocalStore(DYNAMODB_LOCAL_ENDPOINT);
  return createMemoryStore();
}

function createMemoryStore(): CapacityTestStore {
  const memory = new MemoryDynamo({ binaryOrder: true });
  const ddbMock = mockClient(DynamoDBDocumentClient);
  const install = () => {
    ddbMock.reset();
    ddbMock.on(GetCommand).callsFake(async (input) =>
      memory.exclusive(() => ({ Item: memory.get(input.Key as { PK: string; SK: string }) })),
    );
    ddbMock.on(PutCommand).callsFake(async (input) => {
      await memory.exclusive(() => memory.put(input as unknown as Record<string, unknown>));
      return {};
    });
    ddbMock.on(QueryCommand).callsFake(async (input) =>
      memory.exclusive(() => memory.query(input as unknown as Record<string, unknown>)),
    );
    ddbMock.on(BatchGetCommand).callsFake(async (input) =>
      memory.exclusive(() => memory.batchGet(input as never)),
    );
    ddbMock.on(TransactWriteCommand).callsFake(async (input) => {
      await memory.exclusive(() =>
        memory.transact(input as { TransactItems?: Array<Record<string, Record<string, unknown>>> }),
      );
      return {};
    });
  };
  install();
  return {
    mode: 'memory',
    async reset() {
      memory.reset();
      install();
      resetCapacityInventoryConfigForTests();
    },
    async dump() {
      return memory.dump();
    },
    async teardown() {
      ddbMock.restore();
    },
  };
}

function createLocalStore(endpoint: string): CapacityTestStore {
  const client = new DynamoDBClient({ endpoint, region: process.env.AWS_REGION });
  const baseName = process.env.DYNAMODB_TABLE_NAME as string;
  let current: string | undefined;

  const drop = async () => {
    if (!current) return;
    await client.send(new DeleteTableCommand({ TableName: current })).catch(() => undefined);
    current = undefined;
  };

  return {
    mode: 'dynamodbLocal',
    async reset() {
      await drop();
      tableCounter += 1;
      current = `${baseName}-${tableCounter}`;
      process.env.DYNAMODB_TABLE_NAME = current;
      resetCapacityInventoryConfigForTests();
      await client.send(
        new CreateTableCommand({
          TableName: current,
          BillingMode: 'PAY_PER_REQUEST',
          AttributeDefinitions: [
            { AttributeName: 'PK', AttributeType: 'S' },
            { AttributeName: 'SK', AttributeType: 'S' },
            { AttributeName: 'GSI1PK', AttributeType: 'S' },
            { AttributeName: 'GSI1SK', AttributeType: 'S' },
          ],
          KeySchema: [
            { AttributeName: 'PK', KeyType: 'HASH' },
            { AttributeName: 'SK', KeyType: 'RANGE' },
          ],
          GlobalSecondaryIndexes: [
            {
              IndexName: 'GSI1',
              KeySchema: [
                { AttributeName: 'GSI1PK', KeyType: 'HASH' },
                { AttributeName: 'GSI1SK', KeyType: 'RANGE' },
              ],
              Projection: { ProjectionType: 'ALL' },
            },
          ],
        }),
      );
    },
    async dump() {
      if (!current) return [];
      const items: Item[] = [];
      let start: Record<string, never> | undefined;
      do {
        // Test-only inspection of a throwaway table.
        const page = await client.send(new ScanCommand({ TableName: current, ExclusiveStartKey: start }));
        items.push(...(page.Items ?? []).map((item) => unmarshall(item) as Item));
        start = page.LastEvaluatedKey as Record<string, never> | undefined;
      } while (start);
      return items;
    },
    async teardown() {
      await drop();
      client.destroy();
    },
  };
}
