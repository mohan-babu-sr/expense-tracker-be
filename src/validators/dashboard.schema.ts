import { z } from 'zod';
import { isoDateSchema, monthSchema } from './common.schema';

/** GET /dashboard?month=YYYY-MM (default: current month) — R7 AC5. */
export const dashboardQuerySchema = z.object({
  month: monthSchema.optional(),
});
export type DashboardQuery = z.infer<typeof dashboardQuerySchema>;

/** GET /dashboard/recap (R32) — `date` only on a test server (PUSH_DRY_RUN), like POST /push/daily. */
export const recapQuerySchema = z.strictObject({
  date: isoDateSchema.optional(),
});
export type RecapQuery = z.infer<typeof recapQuerySchema>;
