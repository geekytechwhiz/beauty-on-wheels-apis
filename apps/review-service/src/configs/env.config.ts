const text = (name: string) => (process.env[name] ?? '').trim();
const flag = (name: string) => text(name).toLowerCase() === 'true';

/** Read on access, so a changed Lambda environment or a test override is always honoured. */
export const env = {
  get TABLE_NAME() { return text('DYNAMODB_TABLE_NAME'); },
  get EVENT_BUS_NAME() { return text('EVENT_BUS_NAME'); },
  get BOOKING_VISIT_SNAPSHOT_FUNCTION() { return text('BOOKING_VISIT_SNAPSHOT_FUNCTION'); },
  get CURSOR_SIGNING_SECRET() { return text('CURSOR_SIGNING_SECRET'); },
};

/** `*` for every community, otherwise a comma-separated list. Empty means none. */
function communityEnabled(communityId: string | undefined): boolean {
  const allowed = text('REVIEW_COMMUNITIES').split(',').map((value) => value.trim()).filter(Boolean);
  return allowed.includes('*') || Boolean(communityId && allowed.includes(communityId));
}

/** Every switch is off unless it is exactly `true`. */
export const flags = {
  /** Customer issue reports. Turn on only when someone handles the cases. */
  qualityCaseEnabled: (communityId?: string) => flag('QUALITY_CASE_ENABLED') && communityEnabled(communityId),
  /** Reviews also need case handling: a low rating nobody follows up must not be accepted. */
  reviewWriteEnabled: (communityId?: string) => flag('REVIEW_WRITE_ENABLED') && flags.qualityCaseEnabled(communityId),
  reviewEditEnabled: (communityId?: string) => flag('REVIEW_EDIT_ENABLED') && flags.reviewWriteEnabled(communityId),
  /** Off: every visit uses the global template. */
  dynamicTemplatesEnabled: () => flag('DYNAMIC_TEMPLATES_ENABLED'),
};
