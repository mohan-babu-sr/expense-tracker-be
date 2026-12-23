import { z } from 'zod';
import { JOBS } from '../models/job-run.model';
import { objectIdSchema } from './common.schema';

/** An ISO date-time with its zone ("2026-12-20T00:32:10.000Z") → Date. */
const instant = z.iso.datetime({ offset: true, error: 'Must be a date-time' }).transform((v) => new Date(v));

/**
 * GET /admin/activity?job=&problems=1&before=<iso> (v17.8 R83 AC7, design §43.8). `before` = the `at` of the last
 * row shown → the next page.
 */
export const activityQuerySchema = z.object({
  job: z.enum(JOBS).optional(),
  problems: z.enum(['1', 'true']).optional().transform((v) => !!v),
  before: instant.optional(),
});
export type ActivityQuery = z.infer<typeof activityQuerySchema>;

/**
 * POST /admin/activity/read { key } (v17.9 R84 AC8, design §44.3): a stored row's id, or a computed Missed row's key.
 */
export const activityReadSchema = z.strictObject({
  key: z.union([objectIdSchema, z.string().regex(/^missed:(backup|daily):\d{4}-\d{2}-\d{2}$/)], { error: 'Unknown activity key' }),
});
export type ActivityReadBody = z.infer<typeof activityReadSchema>;

/**
 * POST /backup/report (R83 AC10, design §43.2) — sent by the Google script after it saved the backup, with the tries
 * that couldn't reach the server since its last good run. Strict: anything else → 400.
 */
export const backupReportSchema = z
  .strictObject({
    runId: objectIdSchema.optional(),
    saved: z.boolean().optional(),
    bytes: z.number().int().min(0).max(2_000_000_000).optional(),
    sheet: z.enum(['updated', 'failed']).optional(),
    reason: z.string().trim().max(300).optional(),
    unreached: z
      .array(z.strictObject({ at: instant, error: z.string().trim().max(300).default('') }))
      .max(20)
      .optional(),
  })
  // Only the last 90 days (older rows would be deleted at once by the TTL) and never in the future.
  .refine((r) => (r.unreached ?? []).every((u) => u.at.getTime() <= Date.now() + 60_000 && u.at.getTime() > Date.now() - 90 * 864e5), {
    message: 'A try is outside the last 90 days',
    path: ['unreached'],
  })
  .refine((r) => r.runId || r.unreached?.length, { message: 'Nothing to report', path: ['runId'] });
export type BackupReportBody = z.infer<typeof backupReportSchema>;
