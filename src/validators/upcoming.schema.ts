import { z } from 'zod';
import { PAYMENT_METHODS } from '../models/expense.model';
import { OUTCOMES, REMIND_DAYS, REPEATS } from '../models/upcoming.model';
import { amountSchema, entryDateSchema, objectIdSchema, optionalTextSchema, pastDateSchema } from './common.schema';

/** POST / PUT /upcoming body — R14 AC1. Past due dates are allowed (they show as overdue). */
export const upcomingBodySchema = z.object({
  title: z.string({ error: 'Title is required' }).trim().min(1, 'Title is required').max(60, 'Title must be at most 60 characters'),
  categoryId: objectIdSchema,
  amount: amountSchema,
  dueDate: entryDateSchema,
  repeat: z.enum(REPEATS, { error: `Repeat must be one of ${REPEATS.join(', ')}` }).default('none'),
  note: optionalTextSchema(200, 'Note'),
  // R87 AC6. Optional: an app from before v18.1 doesn't send it — a new item gets 3, an edited one keeps its own.
  remindDays: z.union(REMIND_DAYS.map((d) => z.literal(d)), { error: 'Remind must be 0, 1, 3 or 7 days' }).optional(),
  // v26.2 (R126). null = off; left out (an older app): as it was.
  auto: z
    .object({
      userId: objectIdSchema,
      method: z.enum(PAYMENT_METHODS).nullable().optional(),
      cardId: objectIdSchema.nullable().optional(),
    })
    .nullable()
    .optional(),
});
export type UpcomingBody = z.infer<typeof upcomingBodySchema>;

/**
 * POST /upcoming/:id/done (R87 AC2–AC3, design §47.2). No outcome = an app from before v18.1: done, nothing added.
 * The expense's category and shop come from the item; the person can change only the amount, the date and Paid by.
 */
export const upcomingDoneSchema = z.preprocess(
  (v) => v ?? {},
  z
    .object({
      outcome: z.enum(OUTCOMES, { error: `Outcome must be one of ${OUTCOMES.join(', ')}` }).optional(),
      expense: z
        .object({
          amount: amountSchema,
          date: pastDateSchema,
          userId: objectIdSchema,
          allowDuplicate: z.boolean().optional(),
        })
        .optional(),
      /** `regular` only (v19.7, R105 AC5): what was really paid; missing = as planned. */
      regularAmount: amountSchema.optional(),
    })
    .refine((b) => !(b.outcome === 'added' || b.outcome === 'not_counted') || !!b.expense, {
      message: 'The amount, date and payer are required',
      path: ['expense'],
    }),
);
export type UpcomingDoneBody = z.infer<typeof upcomingDoneSchema>;

/** GET /upcoming/in-regular (v26.2, R126 AC4): is this bill in Plan › Regular that month? */
export const inRegularQuerySchema = z.object({ title: z.string().trim().min(1).max(60), date: entryDateSchema });

/** GET /upcoming?status=open|done (default open). */
export const upcomingQuerySchema = z.object({
  status: z.enum(['open', 'done']).default('open'),
});
export type UpcomingQuery = z.infer<typeof upcomingQuerySchema>;
