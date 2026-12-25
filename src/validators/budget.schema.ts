import { z } from 'zod';
import { amountSchema, monthSchema, objectIdSchema } from './common.schema';

/** v19.6 (R104 AC1): from the month on, or only that month. Missing = an app from before: from the current month on. */
const monthsSchema = z.enum(['on', 'only']).optional();

/**
 * PUT /budgets body — a category budget (R8 AC1). v3: `categoryId` is required; the overall budget is
 * computed from the member limits (R15 AC3), so `null` is rejected.
 */
export const budgetBodySchema = z.object({
  categoryId: objectIdSchema,
  /** null = remove (v19.6). */
  amount: amountSchema.nullable(),
  month: monthSchema.optional(),
  months: monthsSchema,
});
export type BudgetBody = z.infer<typeof budgetBodySchema>;

/** GET /budgets?month=YYYY-MM (default: current month). Also used by PUT /budgets/members/:userId. */
export const budgetQuerySchema = z.object({
  month: monthSchema.optional(),
});
export type BudgetQuery = z.infer<typeof budgetQuerySchema>;

/** PUT /budgets/members/:userId body — the member's monthly limit; null = no limit (R15 AC1). */
export const memberLimitBodySchema = z.object({
  limit: amountSchema.nullable(),
  months: monthsSchema,
});
export type MemberLimitBody = z.infer<typeof memberLimitBodySchema>;
