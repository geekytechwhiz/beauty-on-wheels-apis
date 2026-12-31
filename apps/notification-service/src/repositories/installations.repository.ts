import { BaseRepository } from '@api-hub/utils';

import { env } from '../configs/env.config';
import {
  ENTITY_TYPE,
  INSTALLATION_STATUS,
  PERMISSION_STATUS,
  type DevicePlatform,
  type NotificationApp,
  type PermissionStatus,
} from '../domain/constants';
import { NotificationKeys, type InboxScope } from '../domain/keys';
import type { InstallationRecord, TokenOwnerRecord } from '../types/records';
import { isContention, withOptimisticRetry } from './contention';

/** More devices than one person plausibly uses; bounds the fan-out of one notification. */
const MAX_ACTIVE_INSTALLATIONS = 20;

export interface RegisterInstallationInput {
  scope: InboxScope;
  installationId: string;
  platform: DevicePlatform;
  permissionStatus: PermissionStatus;
  expoProjectId: string;
  appVersion: string;
  locale?: string;
  pushToken?: string;
  now: string;
}

type TransactItems = NonNullable<Parameters<BaseRepository['transactWrite']>[0]['TransactItems']>;

export class InstallationsRepository extends BaseRepository {
  async find(appId: NotificationApp, installationId: string): Promise<InstallationRecord | null> {
    return this.get<InstallationRecord>(env.TABLE_NAME, this.key(appId, installationId), { consistent: true });
  }

  /**
   * Binds the installation, and its token if it has one, to the caller. A token belongs to one
   * installation: the previous holder loses it in the same transaction, so a shared phone never
   * receives the earlier user's pushes.
   */
  async register(input: RegisterInstallationInput): Promise<InstallationRecord> {
    const { appId } = input.scope;
    return withOptimisticRetry(async () => {
      const current = await this.find(appId, input.installationId);
      const token = input.permissionStatus === PERMISSION_STATUS.GRANTED ? input.pushToken : undefined;
      const sameBinding =
        current?.status !== INSTALLATION_STATUS.REVOKED &&
        current?.userId === input.scope.userId &&
        current.scopeId === input.scope.scopeId &&
        current.pushToken === token;
      const tokenGeneration = (current?.tokenGeneration ?? 0) + (sameBinding ? 0 : 1);

      const next: InstallationRecord = {
        ...input.scope,
        ...this.key(appId, input.installationId),
        entityType: ENTITY_TYPE.INSTALLATION,
        installationId: input.installationId,
        platform: input.platform,
        permissionStatus: input.permissionStatus,
        status: token ? INSTALLATION_STATUS.ACTIVE : INSTALLATION_STATUS.INBOX_ONLY,
        expoProjectId: input.expoProjectId,
        appVersion: input.appVersion,
        locale: input.locale,
        pushToken: token,
        tokenGeneration,
        version: (current?.version ?? 0) + 1,
        createdAt: current?.createdAt ?? input.now,
        lastSeenAt: input.now,
        ...(token
          ? { GSI1PK: NotificationKeys.activeInstallationsPk(input.scope), GSI1SK: input.installationId }
          : {}),
      };

      const writes: TransactItems = [{ Put: { TableName: env.TABLE_NAME, Item: next, ...this.unchanged(current) } }];
      if (current?.pushToken && current.pushToken !== token) {
        writes.push(this.releaseToken(appId, current.pushToken, input.installationId));
      }
      if (token) writes.push(...(await this.claimToken(next, token, input.now)));
      await this.transactWrite({ TransactItems: writes });
      return next;
    });
  }

  /** Repeat-safe. An installation owned by someone else is left alone and reported as absent. */
  async revoke(appId: NotificationApp, installationId: string, userId: string, now: string): Promise<boolean> {
    return withOptimisticRetry(async () => {
      const current = await this.find(appId, installationId);
      if (!current || current.userId !== userId || current.status === INSTALLATION_STATUS.REVOKED) return false;
      const writes: TransactItems = [
        {
          Update: {
            TableName: env.TABLE_NAME,
            Key: this.key(appId, installationId),
            UpdateExpression:
              'SET #status = :revoked, revokedAt = :now, #version = #version + :one REMOVE pushToken, GSI1PK, GSI1SK',
            ConditionExpression: '#version = :version',
            ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
            ExpressionAttributeValues: {
              ':revoked': INSTALLATION_STATUS.REVOKED,
              ':now': now,
              ':one': 1,
              ':version': current.version,
            },
          },
        },
      ];
      if (current.pushToken) writes.push(this.releaseToken(appId, current.pushToken, installationId));
      await this.transactWrite({ TransactItems: writes });
      return true;
    });
  }

  /** The index is eventually consistent; callers re-read the installation before sending. */
  async listActive(scope: InboxScope): Promise<InstallationRecord[]> {
    return this.query<InstallationRecord>({
      TableName: env.TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk',
      ExpressionAttributeValues: { ':pk': NotificationKeys.activeInstallationsPk(scope) },
      Limit: MAX_ACTIVE_INSTALLATIONS,
    });
  }

  /**
   * The provider says this token is dead. Only the generation that was sent to is disabled, so a
   * late receipt cannot remove a token registered since.
   */
  async disableToken(appId: NotificationApp, installationId: string, tokenGeneration: number): Promise<boolean> {
    const current = await this.find(appId, installationId);
    if (!current?.pushToken || current.tokenGeneration !== tokenGeneration) return false;
    try {
      await this.transactWrite({
        TransactItems: [
          this.dropToken(appId, installationId, current.pushToken),
          this.releaseToken(appId, current.pushToken, installationId),
        ],
      });
      return true;
    } catch (error) {
      // The installation was re-registered meanwhile, so the token is no longer the dead one.
      if (isContention(error)) return false;
      throw error;
    }
  }

  private async claimToken(next: InstallationRecord, token: string, now: string): Promise<TransactItems> {
    const key = { PK: NotificationKeys.tokenOwnerPk(next.appId, token), SK: NotificationKeys.tokenOwnerSk };
    const owner = await this.get<TokenOwnerRecord>(env.TABLE_NAME, key, { consistent: true });
    const Item: TokenOwnerRecord = {
      ...key,
      entityType: ENTITY_TYPE.TOKEN_OWNER,
      installationId: next.installationId,
      tokenGeneration: next.tokenGeneration,
      updatedAt: now,
    };
    const writes: TransactItems = [
      {
        Put: {
          TableName: env.TABLE_NAME,
          Item,
          ...(owner
            ? {
                ConditionExpression: 'installationId = :owner',
                ExpressionAttributeValues: { ':owner': owner.installationId },
              }
            : { ConditionExpression: 'attribute_not_exists(PK)' }),
        },
      },
    ];
    if (owner && owner.installationId !== next.installationId) {
      const previous = await this.find(next.appId, owner.installationId);
      if (previous?.pushToken === token) writes.push(this.dropToken(next.appId, owner.installationId, token));
    }
    return writes;
  }

  private dropToken(appId: NotificationApp, installationId: string, token: string): TransactItems[number] {
    return {
      Update: {
        TableName: env.TABLE_NAME,
        Key: this.key(appId, installationId),
        UpdateExpression: 'SET #status = :inboxOnly, #version = #version + :one REMOVE pushToken, GSI1PK, GSI1SK',
        ConditionExpression: 'pushToken = :token',
        ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
        ExpressionAttributeValues: { ':inboxOnly': INSTALLATION_STATUS.INBOX_ONLY, ':one': 1, ':token': token },
      },
    };
  }

  private releaseToken(appId: NotificationApp, token: string, installationId: string): TransactItems[number] {
    return {
      Delete: {
        TableName: env.TABLE_NAME,
        Key: { PK: NotificationKeys.tokenOwnerPk(appId, token), SK: NotificationKeys.tokenOwnerSk },
        ConditionExpression: 'attribute_not_exists(PK) OR installationId = :installationId',
        ExpressionAttributeValues: { ':installationId': installationId },
      },
    };
  }

  private unchanged(current: InstallationRecord | null) {
    return current
      ? {
          ConditionExpression: '#version = :version',
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: { ':version': current.version },
        }
      : { ConditionExpression: 'attribute_not_exists(PK)' };
  }

  private key(appId: NotificationApp, installationId: string) {
    return { PK: NotificationKeys.installationPk(appId, installationId), SK: NotificationKeys.metaSk };
  }
}

let repository: InstallationsRepository | undefined;

export function getInstallationsRepository(): InstallationsRepository {
  repository ??= new InstallationsRepository();
  return repository;
}
