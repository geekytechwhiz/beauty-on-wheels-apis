import {
  GetCommand,
  PutCommand,
  UpdateCommand,
  QueryCommand,
  DeleteCommand,
  BatchGetCommand,
  QueryCommandInput,
  UpdateCommandInput,
  TransactWriteCommand,
  type GetCommandOutput,
  type PutCommandOutput,
  type UpdateCommandOutput,
  type DeleteCommandOutput,
  type QueryCommandOutput,
  type BatchGetCommandInput,
  type BatchGetCommandOutput,
  type TransactWriteCommandInput,
  type TransactWriteCommandOutput,
} from '@aws-sdk/lib-dynamodb';

import { ddbDocClient } from '../configs/db.config';
import { sendDoc } from '../configs/dynamodb-send';
import { createLogger, createChildLogger } from '@api-hub/observability';
import {
  BatchGetIncompleteError,
  ConditionalWriteConflictError,
} from '../errors/app.error';
import {
  getTransactCancellationReasons,
  hasTransactConditionalFailure,
  transactConditionalFailureIndexes,
} from './transact-write-errors';

const baseLogger = createLogger({
  service: 'dynamo-repository',
  redactPII: true,
});

export abstract class BaseRepository {
  private readonly logger = createChildLogger(baseLogger, {
    service: this.constructor.name,
  });

  protected async get<T>(
    table: string,
    key: any,
    options?: { consistent?: boolean },
  ): Promise<T | null> {
    this.logger.debug({ event: 'dynamodb_get', table, key });

    const result = await sendDoc<GetCommandOutput>(
      ddbDocClient,
      new GetCommand({
        TableName: table,
        Key: key,
        ConsistentRead: options?.consistent === true ? true : undefined,
      }),
    );

    return (result.Item as T) || null;
  }

  protected async transactWrite(
    params: TransactWriteCommandInput,
  ): Promise<void> {
    this.logger.debug({
      event: 'dynamodb_transact_write',
      itemCount: params.TransactItems?.length,
    });

    try {
      await sendDoc<TransactWriteCommandOutput>(
        ddbDocClient,
        new TransactWriteCommand(params),
      );

      this.logger.info({
        event: 'dynamodb_transact_write_success',
        itemCount: params.TransactItems?.length,
      });
    } catch (err: unknown) {
      if (hasTransactConditionalFailure(err)) {
        const failedTransactItemIndexes =
          transactConditionalFailureIndexes(err);

        this.logger.warn({
          event: 'dynamodb_transact_conditional_failed',
          itemCount: params.TransactItems?.length,
          failedTransactItemIndexes,
        });

        throw new ConditionalWriteConflictError(err, {
          cancellationReasons: getTransactCancellationReasons(err),
          failedTransactItemIndexes,
        });
      }

      this.logger.error({
        event: 'dynamodb_transact_write_failed',
        itemCount: params.TransactItems?.length,
        error: err instanceof Error ? err.message : String(err),
      });

      throw err;
    }
  }

  protected async put<T>(
    table: string,
    item: T,
    condition?: string,
  ): Promise<void> {
    this.logger.debug({
      event: 'dynamodb_put_attempt',
      table,
      hasCondition: !!condition,
    });

    try {
      await sendDoc<PutCommandOutput>(
        ddbDocClient,
        new PutCommand({
          TableName: table,
          Item: item as Record<string, any>,
          ConditionExpression: condition,
        }),
      );

      this.logger.info({
        event: 'dynamodb_put_success',
        table,
      });
    } catch (err: any) {
      if (err.name === 'ConditionalCheckFailedException') {
        this.logger.warn({
          event: 'dynamodb_conditional_check_failed',
          table,
          reason: 'conditional_expression_failed',
        });

        // 👇 IMPORTANT: rethrow a DOMAIN-SAFE error
        throw new ConditionalWriteConflictError(err);
      }

      this.logger.error({
        event: 'dynamodb_put_failed',
        table,
        error: err.message,
      });

      throw err;
    }
  }

  protected async update(params: UpdateCommandInput): Promise<void> {
    this.logger.debug({
      event: 'dynamodb_update',
      table: params?.TableName,
      key: params?.Key,
    });

    await sendDoc<UpdateCommandOutput>(ddbDocClient, new UpdateCommand(params));
  }

  protected async delete(table: string, key: any): Promise<void> {
    this.logger.debug({ event: 'dynamodb_delete', table, key });

    await sendDoc<DeleteCommandOutput>(
      ddbDocClient,
      new DeleteCommand({
        TableName: table,
        Key: key,
      }),
    );
  }

  protected async query<T>(params: QueryCommandInput): Promise<T[]> {
    this.logger.debug({
      event: 'dynamodb_query',
      table: params?.TableName,
      index: params?.IndexName,
    });

    const result = await sendDoc<QueryCommandOutput>(
      ddbDocClient,
      new QueryCommand(params),
    );

    return (result.Items as T[]) || [];
  }

  /** Single DynamoDB Query page; preserves {@link QueryCommandOutput.LastEvaluatedKey} for pagination. */
  protected async queryPage<T>(
    params: QueryCommandInput,
  ): Promise<{ items: T[]; lastEvaluatedKey?: Record<string, unknown> }> {
    this.logger.debug({
      event: 'dynamodb_query_page',
      table: params?.TableName,
      index: params?.IndexName,
    });

    const result = await sendDoc<QueryCommandOutput>(
      ddbDocClient,
      new QueryCommand(params),
    );
    this.logger.debug({
      event: 'dynamodb_query_page_result',
      itemCount: result.Items?.length ?? 0,
      hasMore: result.LastEvaluatedKey !== undefined,
    });

    return {
      items: (result.Items as T[]) || [],
      lastEvaluatedKey: result.LastEvaluatedKey as
        | Record<string, unknown>
        | undefined,
    };
  }

  protected async queryAll<T>(params: QueryCommandInput): Promise<T[]> {
    const items: T[] = [];
    let lastKey;

    do {
      const result: QueryCommandOutput = await sendDoc<QueryCommandOutput>(
        ddbDocClient,
        new QueryCommand({
          ...params,
          ExclusiveStartKey: lastKey as any,
        }),
      );

      if (result.Items) {
        items.push(...(result.Items as T[]));
      }

      lastKey = result.LastEvaluatedKey;
    } while (lastKey);

    return items;
  }

  protected async queryOne<T>(params: QueryCommandInput): Promise<T | null> {
    const items = await this.query<T>({
      ...params,
      Limit: 1,
    });

    return items.length ? items[0] : null;
  }

  /** Issues one BatchGetItem call; overridable so tests can inject throttling. */
  protected async sendBatchGetRequest(
    requestItems: BatchGetCommandInput['RequestItems'],
  ): Promise<BatchGetCommandOutput> {
    return sendDoc<BatchGetCommandOutput>(
      ddbDocClient,
      new BatchGetCommand({ RequestItems: requestItems }),
    );
  }

  /**
   * BatchGet that retries `UnprocessedKeys` with bounded, jittered exponential
   * backoff and throws {@link BatchGetIncompleteError} rather than returning a
   * partial result. Callers stay responsible for the 100-key request limit.
   */
  protected async batchGet<T>(params: {
    RequestItems: BatchGetCommandInput['RequestItems'];
  }): Promise<T[]> {
    const items: T[] = [];
    let pending = params.RequestItems;
    for (let attempt = 1; ; attempt += 1) {
      const result = await this.sendBatchGetRequest(pending);
      for (const responses of Object.values(result.Responses ?? {})) {
        items.push(...(responses as T[]));
      }
      const unprocessed = result.UnprocessedKeys ?? {};
      const remaining = Object.values(unprocessed).reduce(
        (total, request) => total + (request?.Keys?.length ?? 0),
        0,
      );
      if (remaining === 0) return items;
      if (attempt >= BATCH_GET_MAX_ATTEMPTS) {
        this.logger.error({
          event: 'dynamodb_batch_get_incomplete',
          unprocessedKeys: remaining,
          attempts: attempt,
        });
        throw new BatchGetIncompleteError(remaining, attempt);
      }
      this.logger.warn({
        event: 'dynamodb_batch_get_retry',
        unprocessedKeys: remaining,
        attempt,
      });
      await sleep(batchGetBackoffMs(attempt));
      pending = unprocessed;
    }
  }
}

const BATCH_GET_MAX_ATTEMPTS = 6;
const BATCH_GET_BASE_DELAY_MS = 25;
const BATCH_GET_MAX_DELAY_MS = 800;

function batchGetBackoffMs(attempt: number): number {
  const ceiling = Math.min(
    BATCH_GET_BASE_DELAY_MS * 2 ** (attempt - 1),
    BATCH_GET_MAX_DELAY_MS,
  );
  return Math.floor(ceiling / 2 + Math.random() * (ceiling / 2));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
