import { createLogger } from '@api-hub/observability';
import { ForbiddenError, ValidationError } from '@api-hub/utils';

import { env } from '../configs/env.config';
import { getInstallationsRepository, type InstallationsRepository } from '../repositories/installations.repository';
import type { RegisterDeviceCommand, RevokeDeviceCommand } from '../schemas/notifications.schema';
import type { DeviceRegistration } from '../types/api-types';
import { getRecipientScopeService, type RecipientScopeService } from './recipient-scope.service';

const logger = createLogger({ service: 'notification-devices-service', redactPII: true });

export class DevicesService {
  constructor(
    private readonly installations: InstallationsRepository = getInstallationsRepository(),
    private readonly scopes: Pick<RecipientScopeService, 'resolve'> = getRecipientScopeService(),
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async register(userId: string, command: RegisterDeviceCommand): Promise<DeviceRegistration> {
    if (command.expoPushToken && !env.expoProjectIds(command.appId).includes(command.expoProjectId)) {
      throw new ValidationError('expoProjectId is not allowed for this app');
    }
    const scope = await this.scopes.resolve(userId, command.appId);
    if (!scope) throw new ForbiddenError('No active access to this app');

    const saved = await this.installations.register({
      scope,
      installationId: command.installationId,
      platform: command.platform,
      permissionStatus: command.permissionStatus,
      expoProjectId: command.expoProjectId,
      appVersion: command.appVersion,
      locale: command.locale,
      pushToken: command.expoPushToken,
      now: this.clock().toISOString(),
    });
    logger.info({
      event: 'device_registered',
      appId: saved.appId,
      platform: saved.platform,
      status: saved.status,
      tokenGeneration: saved.tokenGeneration,
    });
    return {
      installationId: saved.installationId,
      appId: saved.appId,
      status: saved.status,
      tokenGeneration: saved.tokenGeneration,
    };
  }

  /**
   * Needs only the user id, so someone removed from a vendor can still sign out cleanly. The
   * result is the same whether or not the installation exists, which reveals nothing about others.
   */
  async revoke(userId: string, command: RevokeDeviceCommand): Promise<void> {
    const revoked = await this.installations.revoke(
      command.appId,
      command.installationId,
      userId,
      this.clock().toISOString(),
    );
    logger.info({ event: 'device_revoke', appId: command.appId, revoked });
  }
}

let service: DevicesService | undefined;

export function getDevicesService(): DevicesService {
  service ??= new DevicesService();
  return service;
}
