import type { LambdaRequest } from '@api-hub/utils';

import {
  parseInboxScope,
  parseListInbox,
  parseMarkRead,
  parseRegisterDevice,
  parseRevokeDevice,
} from '../schemas/notifications.schema';
import { getDevicesService, type DevicesService } from '../services/devices.service';
import { getInboxService, type InboxService } from '../services/inbox.service';
import { requireUserId } from '../services/recipient-scope.service';

export class NotificationsController {
  constructor(
    private readonly devices: DevicesService = getDevicesService(),
    private readonly inbox: InboxService = getInboxService(),
  ) {}

  async registerDevice(request: LambdaRequest) {
    return this.devices.register(requireUserId(request), parseRegisterDevice(request));
  }

  async revokeDevice(request: LambdaRequest) {
    return this.devices.revoke(requireUserId(request), parseRevokeDevice(request));
  }

  async list(request: LambdaRequest) {
    return this.inbox.list(requireUserId(request), parseListInbox(request));
  }

  async unreadCount(request: LambdaRequest) {
    return this.inbox.unreadCount(requireUserId(request), parseInboxScope(request).appId);
  }

  async markRead(request: LambdaRequest) {
    return this.inbox.markRead(requireUserId(request), parseMarkRead(request));
  }

  async markAllRead(request: LambdaRequest) {
    return this.inbox.markAllRead(requireUserId(request), parseInboxScope(request).appId);
  }
}

let controller: NotificationsController | undefined;

export function getNotificationsController(): NotificationsController {
  controller ??= new NotificationsController();
  return controller;
}
