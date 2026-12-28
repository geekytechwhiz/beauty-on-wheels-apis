import { z } from 'zod';
import { LambdaRequest } from '@api-hub/utils';
import { EventSchemaError } from '@api-hub/middleware';

const staffId = z.string().trim().min(1);
const MAX_TEAM_MEMBERS = 50;
const equipmentIds = z.array(z.string().trim().min(1).max(64)).max(20);

export const CreateCrewRequestSchema = z.object({
  name: z.string().trim().min(2).max(100),
  vanLabel: z.string().trim().min(1).max(80),
  /** A team may start empty and grow; services that need several people say so themselves. */
  staffIds: z.array(staffId).max(MAX_TEAM_MEMBERS).default([]),
  equipmentIds: equipmentIds.optional(),
}).strict();

export const UpdateCrewRequestSchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  vanLabel: z.string().trim().min(1).max(80).optional(),
  staffIds: z.array(staffId).max(MAX_TEAM_MEMBERS).optional(),
  equipmentIds: equipmentIds.optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  // This is a planning guardrail, not a capacity commitment. Zero deliberately
  // means that the manager has closed this crew to additional planned visits.
  planningVisitLimit: z.number().int().nonnegative().optional(),
  revision: z.number().int().nonnegative().optional(),
}).strict();

function parse<S extends z.ZodType>(schema: S, req: LambdaRequest): z.output<S> {
  const result = schema.safeParse(req.body);
  if (!result.success) {
    throw new EventSchemaError('Request validation failed', result.error);
  }
  req.body = result.data;
  return result.data;
}

export const validateCreateCrewRequest = (req: LambdaRequest) =>
  parse(CreateCrewRequestSchema, req);

export const validateUpdateCrewRequest = (req: LambdaRequest) =>
  parse(UpdateCrewRequestSchema, req);
