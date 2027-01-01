import { zonedInstant } from '../domain/civil-time';
import type { NotificationPlan } from '../domain/rules';
import { findTemplate, renderTemplate } from '../domain/templates';
import type { AgendaVisit } from '../integrations/internal-lambda.client';
import { ClockRulesService } from './clock-rules.service';

describe("the manager's daily summary", () => {
  const saved = { ...process.env };
  afterAll(() => { process.env = saved; });

  const visit = (windowId: string): AgendaVisit => ({
    visitId: windowId, planId: 'plan', customerId: 'customer', vendorId: 'vendor', communityId: 'community', crewId: 'crew',
    requiredWorkers: 1, windowId, windowStart: '06:00', timezone: 'Asia/Kolkata',
  });

  async function bodies(windowIds: string[]) {
    process.env.NOTIFICATIONS_ENABLED_RULES = 'M04,M05';
    process.env.NOTIFICATIONS_SCHEDULE = 'M04=12:30,M05=12:30';
    const sent: string[] = [];
    const service = new ClockRulesService(
      { claimRun: async () => ({}), completeRun: async () => true, abandonRun: async () => true, dueIntents: async () => [] } as never,
      {
        publish: async (rule, plan) => {
          const { templateCode, variables } = plan as NotificationPlan;
          sent.push(renderTemplate(findTemplate(templateCode ?? rule.templateCode), variables ?? {}).body);
          return [];
        },
      },
      { list: async () => windowIds.map(visit) },
      { list: async () => [{ staffId: 'staff', status: 'notConfirmed', crewIds: ['crew'] }] },
      () => zonedInstant('2030-03-10', '12:31'),
    );
    expect(await service.tick()).toEqual({ created: 0, failed: 0 });
    return sent;
  }

  it('splits the washes by window when every window is a known one', async () => {
    expect(await bodies(['morning', 'night'])).toEqual([
      'Washes: 2 (Morning 1, Night 1, Weekend 0). Communities: 1. Crews: 1. Without a crew: 0. People not confirmed: 1.',
      'Washes: 2 (Morning 1, Night 1, Weekend 0). Communities: 1. Crews: 1. Without a crew: 0.',
    ]);
  });

  it('gives only the total when a vendor uses its own windows', async () => {
    expect(await bodies(['morning', 'win-wknd-morn'])).toEqual([
      'Washes: 2. Communities: 1. Crews: 1. Without a crew: 0. People not confirmed: 1.',
      'Washes: 2. Communities: 1. Crews: 1. Without a crew: 0.',
    ]);
  });
});
