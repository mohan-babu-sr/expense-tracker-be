import { z } from 'zod';
import { isoDateSchema, monthSchema } from './common.schema';

/** GET /dashboard?month=YYYY-MM (default: current month) — R7 AC5. */
export const dashboardQuerySchema = z.object({
  month: monthSchema.optional(),
});
export type DashboardQuery = z.infer<typeof dashboardQuerySchema>;

/** GET /dashboard/year?year=YYYY (v23.3, R118 AC1): the month sheet on Home. */
export const yearQuerySchema = z.object({
  year: z.string().regex(/^20\d{2}$/, 'Year must be YYYY'),
});
export type YearQuery = z.infer<typeof yearQuerySchema>;

/** GET /dashboard/recap (R32) — `date` only on a test server (PUSH_DRY_RUN), like POST /push/daily. */
export const recapQuerySchema = z.strictObject({
  date: isoDateSchema.optional(),
  /** v17.9 (R84 AC7, design §44.1): that month's recap (the notification's link) — checked in the controller. */
  month: monthSchema.optional(),
});
export type RecapQuery = z.infer<typeof recapQuerySchema>;
