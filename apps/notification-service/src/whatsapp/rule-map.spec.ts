import { WHATSAPP_RULE_MAP, whatsappTypeForRule } from './rule-map';

describe('WhatsApp rule map', () => {
  it.each([
    ['C01', 'PACKAGE_ACTIVATED'],
    ['C02', 'WASH_SCHEDULE_CONFIRMED'],
    ['C03', 'WASH_REMINDER'],
    ['C05', 'WASH_COMPLETED'],
    ['C07', 'WASH_CANCELLED'],
    ['C06', 'WASH_RESCHEDULED'],
    ['C08', 'CUSTOMER_ACTION_REQUIRED'],
    ['C09', 'RENEWAL_REMINDER'],
    ['C10', 'SUBSCRIPTION_RENEWED'],
    ['C11', 'PAYMENT_FAILED'],
    ['C12', 'SUBSCRIPTION_CANCELLED'],
    ['M01', 'PARTNER_NEW_PROPOSAL'],
    ['M04', 'MANAGER_DAILY_WORKLOAD'],
    ['M07', 'CAPACITY_SHORTAGE'],
    ['M08', 'CAPACITY_SHORTAGE'],
    ['M09', 'CAPACITY_SHORTAGE'],
    ['M10', 'OPERATIONAL_EXCEPTION'],
    ['S01', 'STAFF_AVAILABILITY'],
    ['S02', 'STAFF_AVAILABILITY'],
    ['S03', 'CREW_DAILY_WORKLOAD'],
    ['S05', 'CREW_SCHEDULE_CHANGED'],
    ['S06', 'CREW_SCHEDULE_CHANGED'],
  ])('maps %s to %s', (ruleCode, notificationType) => {
    expect(whatsappTypeForRule(ruleCode)).toBe(notificationType);
  });

  it('does not invent mappings for wash delay or refund completed', () => {
    expect(whatsappTypeForRule('C04')).toBeUndefined();
    expect(Object.values(WHATSAPP_RULE_MAP)).not.toContain('WASH_DELAYED');
    expect(Object.values(WHATSAPP_RULE_MAP)).not.toContain('REFUND_COMPLETED');
  });
});
