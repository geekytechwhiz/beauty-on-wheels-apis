import { withApiHandler } from '@api-hub/middleware';
import { LambdaRequest, NotFoundError, ValidationError } from '@api-hub/utils';

import { internal } from '../capacity-inventory/handlers/capacity-internal';
import { getStaffAvailabilityService } from '../staff-availability/staff-availability.service';

function route(request: LambdaRequest): string {
  const event = request.event as { resource?: string; path?: string; httpMethod?: string } | undefined;
  const resource = event?.resource ?? event?.path ?? '';
  return `${(event?.httpMethod ?? '').toUpperCase()} ${resource}`;
}

/** One function serves the staff and manager availability routes. */
export const handleStaffAvailability = withApiHandler(
  { operation: 'staffAvailability' },
  async (request: LambdaRequest) => {
    const service = getStaffAvailabilityService();
    const key = route(request);
    if (key.startsWith('GET ') && key.endsWith('/staff-availability')) return service.listForManager(request);
    if (key === 'GET /staff/me/availability') return service.listMine(request);
    if (key === 'GET /staff/me/availability/{date}') return service.getMyDay(request);
    if (key === 'PUT /staff/me/availability/{date}') return service.declareMyDay(request);
    throw new NotFoundError('Route not found');
  },
);

/** IAM invoke for Partner BFF planning (tab=availability). No HTTP route. */
export const getVendorStaffAvailability = internal<{ vendorId?: string; fromDate?: string; toDate?: string }>(
  'getVendorStaffAvailability',
  async (input) => {
    const vendorId = typeof input.vendorId === 'string' ? input.vendorId.trim() : '';
    const fromDate = typeof input.fromDate === 'string' ? input.fromDate : '';
    const toDate = typeof input.toDate === 'string' ? input.toDate : fromDate;
    if (!vendorId) throw new ValidationError('vendorId is required');
    return getStaffAvailabilityService().vendorView(vendorId, fromDate, toDate);
  },
);

/** IAM invoke for WhatsApp quick-reply availability answers. */
export const declareStaffAvailabilityInternal = internal<{
  vendorId?: string;
  staffId?: string;
  userId?: string;
  date?: string;
  status?: string;
}>('declareStaffAvailabilityInternal', async (input) => {
  const vendorId = typeof input.vendorId === 'string' ? input.vendorId.trim() : '';
  const staffId = typeof input.staffId === 'string' ? input.staffId.trim() : '';
  const userId = typeof input.userId === 'string' ? input.userId.trim() : '';
  const date = typeof input.date === 'string' ? input.date.trim() : '';
  const status = input.status === 'unavailable' ? 'unavailable' : input.status === 'available' ? 'available' : '';
  if (!vendorId || !staffId || !userId || !date || !status) {
    throw new ValidationError('vendorId, staffId, userId, date and status are required');
  }
  return getStaffAvailabilityService().declareForStaff({ vendorId, staffId, userId, date, status });
});
