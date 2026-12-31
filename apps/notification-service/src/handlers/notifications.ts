import { noContentResponse, withApiHandler } from '@api-hub/middleware';
import type { LambdaRequest } from '@api-hub/utils';

import { getNotificationsController } from '../controllers/notifications.controller';

const controller = getNotificationsController();

export const handleRegisterDevice = withApiHandler(
  { operation: 'registerNotificationDevice' },
  async (request: LambdaRequest) => controller.registerDevice(request),
);

export const handleRevokeDevice = withApiHandler(
  { operation: 'revokeNotificationDevice', useLegacyResponseFormat: true },
  async (request: LambdaRequest) => {
    await controller.revokeDevice(request);
    return noContentResponse();
  },
);

export const handleListNotifications = withApiHandler(
  { operation: 'listMyNotifications' },
  async (request: LambdaRequest) => controller.list(request),
);

export const handleGetUnreadCount = withApiHandler(
  { operation: 'getMyUnreadNotificationCount' },
  async (request: LambdaRequest) => controller.unreadCount(request),
);

export const handleMarkRead = withApiHandler(
  { operation: 'markMyNotificationRead' },
  async (request: LambdaRequest) => controller.markRead(request),
);

export const handleMarkAllRead = withApiHandler(
  { operation: 'markAllMyNotificationsRead' },
  async (request: LambdaRequest) => controller.markAllRead(request),
);
