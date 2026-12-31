import { EventSchemaError } from '@api-hub/middleware';
import type { LambdaRequest } from '@api-hub/utils';
import { z } from 'zod';

import {
  DEVICE_PLATFORM,
  NOTIFICATION_APP,
  NOTIFICATION_CATEGORY,
  PERMISSION_STATUS,
} from '../domain/constants';

export const MAX_PAGE_SIZE = 50;
const DEFAULT_PAGE_SIZE = 20;

const AppIdSchema = z.enum(NOTIFICATION_APP);

/** A random id created by the app, not a hardware identifier. */
const InstallationIdSchema = z.string().regex(/^[A-Za-z0-9-]{16,64}$/, 'Must be 16-64 letters, digits or hyphens');

const RegisterDeviceSchema = z
  .object({
    installationId: InstallationIdSchema,
    appId: AppIdSchema,
    platform: z.enum(DEVICE_PLATFORM),
    permissionStatus: z.enum(PERMISSION_STATUS),
    expoPushToken: z
      .string()
      .max(256)
      .regex(/^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]+\]$/, 'Must be an Expo push token')
      .optional(),
    expoProjectId: z.string().trim().min(1).max(64),
    appVersion: z.string().trim().min(1).max(32),
    locale: z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/, 'Must be a locale such as en-IN').optional(),
  })
  .strict();

const RevokeDeviceSchema = z.object({ installationId: InstallationIdSchema, appId: AppIdSchema });

const InboxScopeSchema = z.object({ appId: AppIdSchema });

const ListInboxSchema = z.object({
  appId: AppIdSchema,
  category: z.enum(NOTIFICATION_CATEGORY).optional(),
  unread: z.enum(['true', 'false']).transform((value) => value === 'true').optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  nextToken: z.string().min(1).max(512).optional(),
});

const MarkReadSchema = z.object({ appId: AppIdSchema, notificationId: z.uuid() });

export type RegisterDeviceCommand = z.infer<typeof RegisterDeviceSchema>;
export type RevokeDeviceCommand = z.infer<typeof RevokeDeviceSchema>;
export type InboxScopeQuery = z.infer<typeof InboxScopeSchema>;
export type ListInboxQuery = z.infer<typeof ListInboxSchema>;
export type MarkReadCommand = z.infer<typeof MarkReadSchema>;

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new EventSchemaError('Request validation failed', result.error);
  return result.data;
}

const path = (request: LambdaRequest) => request.event?.pathParameters ?? request.pathParameters ?? {};
const query = (request: LambdaRequest) => request.event?.queryStringParameters ?? {};

/** The path id is applied last, so a body cannot name a different installation. */
export const parseRegisterDevice = (request: LambdaRequest): RegisterDeviceCommand =>
  parse(RegisterDeviceSchema, { ...(request.body ?? {}), installationId: path(request).installationId });

export const parseRevokeDevice = (request: LambdaRequest): RevokeDeviceCommand =>
  parse(RevokeDeviceSchema, { appId: query(request).appId, installationId: path(request).installationId });

export const parseInboxScope = (request: LambdaRequest): InboxScopeQuery =>
  parse(InboxScopeSchema, { appId: query(request).appId });

export const parseListInbox = (request: LambdaRequest): ListInboxQuery => parse(ListInboxSchema, query(request));

export const parseMarkRead = (request: LambdaRequest): MarkReadCommand =>
  parse(MarkReadSchema, { appId: query(request).appId, notificationId: path(request).notificationId });
