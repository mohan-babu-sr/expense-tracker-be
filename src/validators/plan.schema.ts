import { z } from 'zod';
import { REMIND_DAYS } from '../models/upcoming.model';
import { EXTRA_INCOME_SOURCES } from '../models/extra-income.model';
import { amountSchema, monthSchema, objectIdSchema, optionalTextSchema, pastDateSchema, zeroOrAmount } from './common.schema';

/** `?month=YYYY-MM` (default: current month) — plan endpoints (design §12.4). */
export const planQuerySchema = z.object({
  month: monthSchema.optional(),
});
export type PlanQuery = z.infer<typeof planQuerySchema>;

/** GET /plan/salary-status?month=&userId= (v13.3, design §12.4) — default: this month, the signed-in member. */
export const salaryStatusQuerySchema = z.object({
  month: monthSchema.optional(),
  userId: objectIdSchema.optional(),
});
export type SalaryStatusQuery = z.infer<typeof salaryStatusQuerySchema>;

/** PUT /plan/salaries/:userId body — R17 AC1: ≥ 0 (0 = no income), at most 2 decimals. */
export const salaryBodySchema = z.object({
  amount: z
    .number({ error: 'Amount is required' })
    .min(0, 'Salary cannot be negative')
    .max(1_00_00_00_000, 'Amount is too large')
    .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, {
      message: 'Amount can have at most 2 decimals',
    }),
});
export type SalaryBody = z.infer<typeof salaryBodySchema>;

const MONTH_ORDER_MSG = 'End month must be on or after the start month';

/** POST / PUT /regular-items body — R18 AC1. */
export const regularItemBodySchema = z
  .object({
    name: z
      .string({ error: 'Name is required' })
      .trim()
      .min(1, 'Name is required')
      .max(40, 'Name must be at most 40 characters'),
    amount: amountSchema,
    every: z.union([z.literal(1), z.literal(3), z.literal(4), z.literal(6), z.literal(12)], {
      error: 'Repeats every must be 1, 3, 4, 6 or 12 months',
    }),
    startMonth: monthSchema,
    endMonth: monthSchema.nullable().optional().transform((v) => v ?? null),
    note: optionalTextSchema(200, 'Note'),
    // R92 AC1. Left out (an app from before v18.5) → the item keeps what it has.
    dueDay: z.number({ error: 'Choose a day from 1 to 31' }).int().min(1, 'Choose a day from 1 to 31').max(31, 'Choose a day from 1 to 31').nullable().optional(),
    remindDays: z.union(REMIND_DAYS.map((d) => z.literal(d)), { error: 'Remind must be 0, 1, 3 or 7 days' }).optional(),
    /** v26.2 (R126 AC12). Left out: as it was. */
    auto: z.boolean().optional(),
  })
  .refine((b) => b.endMonth === null || b.endMonth >= b.startMonth, { message: MONTH_ORDER_MSG, path: ['endMonth'] });
export type RegularItemBody = z.infer<typeof regularItemBodySchema>;

/** PUT /plan/regular-entries/:id body — this month's amount and/or the Paid tick (R18 AC3). */
export const regularEntryBodySchema = z
  .object({
    amount: amountSchema.optional(),
    paid: z.boolean().optional(),
  })
  .refine((b) => b.amount !== undefined || b.paid !== undefined, { message: 'Nothing to change' });
export type RegularEntryBody = z.infer<typeof regularEntryBodySchema>;

/** POST /savings/withdrawals body — R19 AC5. */
export const withdrawalBodySchema = z.object({
  amount: amountSchema,
  date: pastDateSchema,
  reason: z
    .string({ error: 'Reason is required' })
    .trim()
    .min(1, 'Reason is required')
    .max(100, 'Reason must be at most 100 characters'),
  // v26.2 (R127 AC4): the goal, or null = not in a goal. Left out (an older app): only the savings as a whole count.
  goalId: objectIdSchema.nullable().optional(),
  /** The goal has done its work. */
  finish: z.boolean().optional(),
});
export type WithdrawalBody = z.infer<typeof withdrawalBodySchema>;

const MORE_THAN_TARGET = { message: 'More than the target', path: ['saved'] };

/** One amount of PUT /savings/goals/amounts: `from` = what the app showed, so a change by somebody else in between is noticed. */
export const goalAmountsBodySchema = z.object({
  goals: z
    .array(z.object({ id: objectIdSchema, from: z.number(), to: zeroOrAmount }))
    .min(1, 'Nothing to change')
    .max(10)
    .refine((all) => new Set(all.map((g) => g.id)).size === all.length, { message: 'Each goal once' }),
  /** Money shared out: remembered for "As last time". */
  share: z.boolean().optional(),
});
export type GoalAmountsBody = z.infer<typeof goalAmountsBodySchema>;

/**
 * PUT /savings/goal body — R37 AC1, design §19.6. "Not in the past" needs the stored goal (an unchanged, already
 * passed month may be kept while editing), so that check lives in the controller.
 */
export const savingsGoalBodySchema = z.object({
  name: z
    .string({ error: 'Name is required' })
    .trim()
    .min(1, 'Name is required')
    .max(40, 'Name must be at most 40 characters'),
  target: amountSchema,
  targetMonth: monthSchema.nullable().optional().transform((v) => v ?? null),
});
export type SavingsGoalBody = z.infer<typeof savingsGoalBodySchema>;

/** POST /savings/goals (v26.2, R127). */
export const newGoalBodySchema = savingsGoalBodySchema.extend({ saved: zeroOrAmount.default(0) }).refine((b) => b.saved <= b.target, MORE_THAN_TARGET);
export type NewGoalBody = z.infer<typeof newGoalBodySchema>;

/** PUT /savings/goals/:id. `saved` only when it was changed, with what the app showed before. */
export const goalBodySchema = savingsGoalBodySchema
  .extend({ saved: zeroOrAmount.optional(), from: z.number().optional() })
  .refine((b) => b.saved === undefined || b.saved <= b.target, MORE_THAN_TARGET);
export type GoalBody = z.infer<typeof goalBodySchema>;

/** POST /savings/extra-income body — R20 AC1. The plan-start check needs the group, so it lives in the controller. */
export const extraIncomeBodySchema = z.object({
  amount: amountSchema,
  date: pastDateSchema,
  source: z.enum(EXTRA_INCOME_SOURCES, { error: 'Pick a source' }),
  note: optionalTextSchema(100, 'Note'),
});
export type ExtraIncomeBody = z.infer<typeof extraIncomeBodySchema>;
