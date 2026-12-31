/* eslint-disable mvrx/no-direct-dynamodb, mvrx/enforce-platform-logger, mvrx/no-process-env-outside-config, no-console -- operator script: reads one table and reports to the terminal */
/**
 * Read-only. Shows whether the package-visit reviews stored in Booking could be imported by the
 * review service. There is no option to write: an import needs product approval first.
 * Prints counts and review ids, never comments or customer ids.
 *
 *   npx tsx apps/booking-service/src/scripts/report-plan-visit-reviews.ts \
 *     --table booking-service-<stage>-booking
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, type NativeAttributeValue } from '@aws-sdk/lib-dynamodb';

import type { BookingReviewRecord } from '../types/review.types';

const REVIEW_SERVICE_COMMENT_LIMIT = 1000;

/** Imported reviews keep their time and text. They have no template, and must never notify anyone. */
export interface ImportableReview {
  reviewId: string;
  planId: string;
  visitId: string;
  customerUserId: string;
  overallRating: number;
  comment?: string;
  legacyHighlightIds: string[];
  createdAt: string;
  origin: 'backfill';
}

export type LegacyReviewResult =
  | { kind: 'importable'; review: ImportableReview; notes: string[] }
  /** Reviews of one-time bookings stay in Booking. */
  | { kind: 'oneTimeBooking' }
  | { kind: 'invalid'; reason: string };

export function mapLegacyReview(record: Partial<BookingReviewRecord>): LegacyReviewResult {
  if (!record.visitId) return record.bookingId ? { kind: 'oneTimeBooking' } : { kind: 'invalid', reason: 'noSubject' };
  const { reviewId, planId, visitId, customerId, rating, comment, submittedAt } = record;
  if (!reviewId || !planId || !customerId) return { kind: 'invalid', reason: 'missingId' };
  if (!Number.isInteger(rating) || rating! < 1 || rating! > 5) return { kind: 'invalid', reason: 'ratingOutOfRange' };
  if (!submittedAt || Number.isNaN(Date.parse(submittedAt))) return { kind: 'invalid', reason: 'submittedAtInvalid' };
  return {
    kind: 'importable',
    review: {
      reviewId, planId, visitId, customerUserId: customerId, overallRating: rating!,
      ...(comment ? { comment } : {}),
      legacyHighlightIds: record.highlightIds ?? [],
      createdAt: new Date(submittedAt).toISOString(),
      origin: 'backfill',
    },
    notes: comment && comment.length > REVIEW_SERVICE_COMMENT_LIMIT ? ['commentLongerThanNewLimit'] : [],
  };
}

export async function reportPlanVisitReviews(table: string, client?: Pick<DynamoDBDocumentClient, 'send'>) {
  const doc = client ?? DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const report = { importable: 0, oneTimeBookings: 0, notes: {} as Record<string, number>, invalid: [] as Array<{ reviewId?: string; reason: string }> };
  let startKey: Record<string, NativeAttributeValue> | undefined;
  do {
    const page = await doc.send(new ScanCommand({
      TableName: table,
      ExclusiveStartKey: startKey,
      FilterExpression: 'entityType = :review',
      ExpressionAttributeValues: { ':review': 'BookingReview' },
    }));
    for (const item of (page.Items ?? []) as Array<Partial<BookingReviewRecord>>) {
      const result = mapLegacyReview(item);
      if (result.kind === 'oneTimeBooking') report.oneTimeBookings += 1;
      else if (result.kind === 'invalid') report.invalid.push({ reviewId: item.reviewId, reason: result.reason });
      else {
        report.importable += 1;
        for (const note of result.notes) report.notes[note] = (report.notes[note] ?? 0) + 1;
      }
    }
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return report;
}

async function main() {
  const index = process.argv.indexOf('--table');
  const table = index >= 0 ? process.argv[index + 1] : process.env.DYNAMODB_TABLE_NAME;
  if (!table) throw new Error('--table or DYNAMODB_TABLE_NAME is required');
  console.log(JSON.stringify(await reportPlanVisitReviews(table), null, 2));
}

if (require.main === module) {
  main().catch((error) => {
      console.error(error);
    process.exitCode = 1;
  });
}
