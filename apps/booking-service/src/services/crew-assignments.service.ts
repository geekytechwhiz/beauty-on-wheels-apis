import { ConditionalWriteConflictError, LambdaRequest, NotFoundError } from '@api-hub/utils';
import { createChildLogger, createLogger } from '@api-hub/observability';

import { actorDetails } from '../auth/vendor-operations';
import { buildAssignmentHistoryEntry } from '../domain/crew-assignment';
import { withoutCrewAssignment } from '../domain/package-visit';
import { assertNoPendingTransfer } from '../domain/v2-visit-rules';
import { BookingError } from '../errors';
import { OperationalAccessGateway, getOperationalAccessGateway } from '../integrations/vendor.client';
import {
  CustomerPlansRepository,
  getCustomerPlansRepository,
} from '../repositories/customer-plans.repository';
import { PACKAGE_VISIT_STATUS } from '../types/package-visit.types';

const baseLogger = createLogger({ service: 'crew-assignments', redactPII: true });

export class CrewAssignmentsService {
  private readonly logger = createChildLogger(baseLogger, { service: 'CrewAssignmentsService' });

  constructor(
    private readonly plans: CustomerPlansRepository = getCustomerPlansRepository(),
    private readonly vendors: OperationalAccessGateway = getOperationalAccessGateway(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  async remove(request: LambdaRequest): Promise<{
    visitId: string;
    crewId: string;
    idempotent: boolean;
  }> {
    const vendorId = pathVendorId(request);
    const actor = await actorDetails(request, vendorId, this.vendors);
    const visitId = request.pathParameters?.visitId?.trim() ?? '';
    if (!visitId) throw new BookingError('VISIT_NOT_FOUND', 'Visit not found', 404, 'visitId', false);
    const visit = await this.plans.getVisitById(visitId);
    if (!visit) throw new NotFoundError('Visit not found');
    if (visit.vendorId !== vendorId) {
      throw new BookingError('CROSS_VENDOR_VISIT', 'Visit belongs to a different vendor', 403, 'visitId', false);
    }
    assertNoPendingTransfer(visit);
    if (!visit.crewAssignment) {
      return { visitId, crewId: '', idempotent: true };
    }
    if (visit.status !== PACKAGE_VISIT_STATUS.SCHEDULED) {
      throw new BookingError(
        'VISIT_NOT_ASSIGNABLE',
        `A ${visit.status} visit assignment cannot be removed`,
        409,
        'visitId',
        false,
      );
    }
    const now = this.now().toISOString();
    const crewId = visit.crewAssignment.crewId;
    const next = withoutCrewAssignment({ ...visit, updatedAt: now, version: visit.version + 1 });
    const history = buildAssignmentHistoryEntry({
      visit,
      next,
      // Stable event id: one UNASSIGNED history row per prior assignment timestamp.
      eventId: `UNASSIGNED#${visit.crewAssignment.assignedAt}#${crewId}`,
      event: 'UNASSIGNED',
      actorId: actor.userId,
      now,
    });
    try {
      await this.plans.saveVisitAssignmentWithHistory({
        next,
        expectedVersion: visit.version,
        fromStatus: PACKAGE_VISIT_STATUS.SCHEDULED,
        history,
      });
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        const refreshed = await this.plans.getVisitById(visitId);
        if (refreshed && !refreshed.crewAssignment) {
          return { visitId, crewId, idempotent: true };
        }
        throw new BookingError(
          'ASSIGNMENT_CONFLICT',
          'A visit changed while it was being assigned. Reload and retry',
          409,
          'visitId',
          true,
        );
      }
      throw error;
    }
    this.logger.info({ event: 'crew_assignment_removed', vendorId, visitId, actorId: actor.userId });
    return { visitId, crewId, idempotent: false };
  }
}

function pathVendorId(request: LambdaRequest): string {
  return request.pathParameters?.vendorId?.trim() ?? '';
}

let service: CrewAssignmentsService;

export function getCrewAssignmentsService(): CrewAssignmentsService {
  if (!service) service = new CrewAssignmentsService();
  return service;
}
