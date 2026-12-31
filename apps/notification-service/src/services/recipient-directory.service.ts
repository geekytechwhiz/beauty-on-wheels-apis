import { SUPPRESSION_REASON, type SuppressionReason } from '../domain/constants';
import { customerScope, managerScope, staffScope, type InboxScope } from '../domain/keys';
import type { NotificationPlan, Recipient } from '../domain/rules';
import { VendorRecipientsClient } from '../integrations/internal-http.client';
import { VisitAgendaClient } from '../integrations/internal-lambda.client';

/** Turns a recipient into inboxes using the owners' current records. */
export class RecipientDirectory {
  constructor(
    private readonly vendors: Pick<VendorRecipientsClient, 'get'> = new VendorRecipientsClient(),
    private readonly agenda: Pick<VisitAgendaClient, 'list'> = new VisitAgendaClient(),
  ) {}

  async resolve(recipient: Recipient): Promise<InboxScope[]> {
    if (recipient.kind === 'customer') return [customerScope(recipient.userId)];
    const { vendorId } = recipient;
    const { managerUserIds, crews } = await this.vendors.get(vendorId);
    if (recipient.kind === 'managers') return managerUserIds.map((userId) => managerScope(userId, vendorId));

    const members = crews
      .filter((crew) => recipient.kind !== 'crew' || crew.crewId === recipient.crewId)
      .flatMap((crew) => crew.staff)
      .filter((member) => recipient.kind !== 'staff' || member.staffId === recipient.staffId)
      .filter((member) => recipient.kind !== 'staffUser' || member.userId === recipient.userId);
    // One person can be on several crews.
    return [...new Map(members.map((member) => [member.staffId, member])).values()].map((member) =>
      staffScope(member.userId, vendorId, member.staffId),
    );
  }

  /** Why the plan should not be sent, judged on live schedules. Undefined when it should. */
  async objection(plan: NotificationPlan): Promise<SuppressionReason | undefined> {
    if (!plan.requiresWork) return undefined;
    const { vendorId, date, staffId } = plan.requiresWork;
    const { crews } = await this.vendors.get(vendorId);
    const crewIds = new Set(crews.filter((crew) => crew.staff.some((member) => member.staffId === staffId)).map((crew) => crew.crewId));
    if (crewIds.size === 0) return SUPPRESSION_REASON.NOT_APPLICABLE;
    const visits = await this.agenda.list(date, vendorId);
    return visits.some((visit) => visit.crewId && crewIds.has(visit.crewId)) ? undefined : SUPPRESSION_REASON.NOT_APPLICABLE;
  }
}

let directory: RecipientDirectory | undefined;

export function getRecipientDirectory(): RecipientDirectory {
  directory ??= new RecipientDirectory();
  return directory;
}
