import { timingSafeEqual } from 'crypto';

import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';

import { env } from '../configs/env.config';
import { isProductionStage } from '../whatsapp/integration-test';
import { ClockRulesService } from '../services/clock-rules.service';
import { getIngestService } from '../services/ingest.service';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Authenticated DEV/local hooks for synthetic events and a selected operational date. */
export const handleInternalNotificationEvent = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const denied = deny(event);
  if (denied) return denied;
  const body = parseBody(event.body);
  if (!body || typeof body.eventType !== 'string' || !body.payload || typeof body.payload !== 'object') {
    return json(400, { message: 'eventType and payload are required' });
  }
  const timestamp = typeof body.timestamp === 'string' && body.timestamp.trim() ? body.timestamp : new Date().toISOString();
  const results = await getIngestService().ingest({
    eventId: typeof body.eventId === 'string' && body.eventId.trim() ? body.eventId : `synthetic-${Date.now()}`,
    eventType: body.eventType,
    timestamp,
    payload: body.payload,
    correlationId: typeof body.correlationId === 'string' ? body.correlationId : `synthetic-${Date.now()}`,
  });
  return json(200, { synthetic: true, eventType: body.eventType, results });
};

export const handleInternalClockRules = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const denied = deny(event);
  if (denied) return denied;
  const body = parseBody(event.body);
  const operationalDate = typeof body?.operationalDate === 'string' ? body.operationalDate.trim() : '';
  if (!DATE.test(operationalDate)) {
    return json(400, { message: 'operationalDate must be YYYY-MM-DD' });
  }
  const result = await new ClockRulesService().tickForOperationalDate(operationalDate);
  return json(200, { operationalDate, ...result });
};

function deny(event: APIGatewayProxyEvent): APIGatewayProxyResult | undefined {
  if (isProductionStage()) return json(403, { message: 'Internal notification test hooks are disabled in production' });
  const expected = env.INTERNAL_SERVICE_TOKEN.trim();
  if (!expected) return json(503, { message: 'INTERNAL_SERVICE_TOKEN is not configured' });
  const header = event.headers?.Authorization ?? event.headers?.authorization ?? '';
  const provided = header.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? '';
  if (!provided || !safeEqual(provided, expected)) return json(401, { message: 'Caller is not authorized' });
  return undefined;
}

function parseBody(raw: string | null): Record<string, unknown> | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function json(statusCode: number, body: unknown): APIGatewayProxyResult {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}
