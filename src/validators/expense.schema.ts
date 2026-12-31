import { z } from 'zod';
import { PAYMENT_METHODS } from '../models/expense.model';
import { LABELS_PER_EXPENSE } from '../models/label.model';
import {
  amountSchema,
  isoDateSchema,
  monthSchema,
  objectIdSchema,
  optionalTextSchema,
  pastDateSchema,
} from './common.schema';

/** Body for POST/PUT /expenses — same rules as the Angular form (R1 AC1, NFR3). */
export const expenseBodySchema = z.object({
  // 0 only when all of it came back (v26.0, R123): the controller checks that there is a refund.
  amount: z.union([z.literal(0), amountSchema], { error: 'Amount is required' }),
  categoryId: objectIdSchema,
  date: pastDateSchema,
  merchant: optionalTextSchema(50, 'Merchant'),
  note: optionalTextSchema(200, 'Note'),
  paymentMethod: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.enum(PAYMENT_METHODS, { error: `Payment method must be one of ${PAYMENT_METHODS.join(', ')}` }).optional(),
  ),
  // R13 AC9: the member who spent it. Missing / null / '' → the signed-in user (decided in the controller,
  // which also checks the id is an active member of the same group).
  userId: z.preprocess((v) => (v === '' || v === null ? undefined : v), objectIdSchema.optional()),
  // v22.0 (R114 AC15): missing = PUT leaves them (an app from before v22.0 doesn't know labels), [] = none.
  labelIds: z.array(objectIdSchema).max(LABELS_PER_EXPENSE, `At most ${LABELS_PER_EXPENSE} labels`).optional(),
  // v26.0 (R122): missing = PUT leaves it (an app from before v26.0), null / '' = another card. Ignored unless Card.
  cardId: z.preprocess((v) => (v === '' ? null : v), objectIdSchema.nullable().optional()),
  // R30: true = "Add anyway" after the possible-duplicate warning. POST only (PUT ignores it); never stored.
  allowDuplicate: z.boolean().optional(),
});
export type ExpenseBody = z.infer<typeof expenseBodySchema>;

/**
 * POST /expenses and each Add several row (T204, 2026-12-10): a NEW expense needs a shop / merchant. PUT keeps
 * expenseBodySchema (merchant optional) so expenses saved before this — and the table's quick edits on them — still
 * save; the app's edit form asks for a shop anyway.
 */
export const newExpenseBodySchema = expenseBodySchema.extend({
  amount: amountSchema,
  merchant: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim() : v),
    z
      .string({ error: 'Shop is required' })
      .min(1, 'Shop is required')
      .max(50, 'Merchant must be at most 50 characters'),
  ),
});

/** PUT /expenses/:id/refund (v26.0, R123). */
export const refundSchema = z.object({ amount: amountSchema, date: pastDateSchema }).strict();
export type RefundBody = z.infer<typeof refundSchema>;

/** Common expense filters (design §2) — shared by list, export (T5) and totals. */
export const expenseFilterSchema = z
  .object({
    month: monthSchema.optional(),
    from: isoDateSchema.optional(),
    to: isoDateSchema.optional(),
    // "id1,id2" → ['id1', 'id2']
    categoryIds: z
      .string()
      .optional()
      .transform((v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []))
      .pipe(z.array(objectIdSchema)),
    paymentMethod: z.enum(PAYMENT_METHODS).optional(),
    userId: objectIdSchema.optional(),
    q: z.string().trim().max(100).optional(),
    // R42 AC6 (v12): all (default) / yes = counted only / no = only the not-counted category.
    counted: z.enum(['all', 'yes', 'no']).default('all'),
    // v22.0 (R114 AC6): without a month or range it covers all dates.
    labelId: objectIdSchema.optional(),
    // v26.0 (R122 AC7)
    cardId: objectIdSchema.optional(),
  })
  .refine((f) => !f.from || !f.to || f.from <= f.to, { message: '"from" must be on or before "to"', path: ['to'] });
export type ExpenseFilter = z.infer<typeof expenseFilterSchema>;

/** Export (R95): at most this many ticked (or unticked after Select all) expenses in one request. */
export const EXPORT_MAX_IDS = 500;
const exportIds = z.array(objectIdSchema).max(EXPORT_MAX_IDS, `At most ${EXPORT_MAX_IDS} expenses at once`);

/** POST /expenses/export: the list's filter; `ids` = only these; `exceptIds` = the filter without these. */
export const expenseExportSchema = z.intersection(
  expenseFilterSchema,
  z.object({ ids: exportIds.min(1, 'Select at least one expense').optional(), exceptIds: exportIds.optional() }),
);
export type ExpenseExportBody = z.infer<typeof expenseExportSchema>;

/** GET /expenses/merchants?q= (R1 AC1a). Empty q → most-used merchants. */
export const merchantQuerySchema = z.object({
  q: z.string().trim().max(50).optional(),
  /** v23.0 (R115 AC8): `category` = each shop with the category of its latest expense. */
  with: z.literal('category').optional(),
});
export type MerchantQuery = z.infer<typeof merchantQuerySchema>;

/** GET /expenses/hints?merchant= (R33 AC1–AC2). No merchant → only my last payment method. */
export const hintsQuerySchema = z.object({
  merchant: z.string().trim().max(50).optional(),
});
export type HintsQuery = z.infer<typeof hintsQuerySchema>;

const PAGE_SIZES = [10, 25, 50];

/** GET /expenses query = filters + pagination (NFR1). */
export const expenseListQuerySchema = z.intersection(
  expenseFilterSchema,
  z.object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce
      .number()
      .refine((v) => PAGE_SIZES.includes(v), { message: 'pageSize must be 10, 25 or 50' })
      .default(10),
  }),
);
export type ExpenseListQuery = z.infer<typeof expenseListQuerySchema>;

/** Add several (R55, design §25.8): at most this many rows in one batch. */
export const BATCH_MAX_ROWS = 100;

/**
 * POST /expenses/batch (R55 AC6). Each row is checked with expenseBodySchema in the controller, so one bad row can
 * be reported by its index instead of failing the whole body here. `skip`: row indexes to leave out (the user
 * chose "Skip these" after the possible-duplicate list).
 */
export const expenseBatchSchema = z.object({
  rows: z
    .array(z.unknown())
    .min(1, 'Add at least one expense')
    .max(BATCH_MAX_ROWS, `At most ${BATCH_MAX_ROWS} expenses at once`),
  allowDuplicates: z.boolean().optional(),
  skip: z.array(z.number().int().min(0)).max(BATCH_MAX_ROWS).optional(),
});
export type ExpenseBatchBody = z.infer<typeof expenseBatchSchema>;

/** Select many (R58, design §25.11): at most this many expenses in one change / delete. */
export const BULK_MAX_IDS = 100;

/** What "Change category / payment method / date" sets — one or more; paymentMethod null = none. */
const bulkFieldsSchema = z
  .object({
    categoryId: objectIdSchema.optional(),
    paymentMethod: z
      .enum(PAYMENT_METHODS, { error: `Payment method must be one of ${PAYMENT_METHODS.join(', ')}` })
      .nullable()
      .optional(),
    date: pastDateSchema.optional(),
    // v26.0 (R122 AC5): only with paymentMethod Card; null = another card.
    cardId: objectIdSchema.nullable().optional(),
  })
  .strict()
  .refine((f) => f.cardId === undefined || f.paymentMethod === 'Card', { message: 'A card needs the payment method Card', path: ['cardId'] })
  .refine((f) => Object.keys(f).length > 0, { message: 'Choose what to change' });
export type ExpenseBulkFields = z.infer<typeof bulkFieldsSchema>;

/**
 * POST /expenses/bulk (R58 AC3–AC5). `ids` + `changes` (one change for all), or `items` (each its own earlier
 * values — how Undo of a change puts things back). delete / restore take `ids`. `dryRun`: say what it would do to
 * closed months, change nothing.
 */
export const expenseBulkSchema = z
  .object({
    action: z.enum(['update', 'delete', 'restore']),
    ids: z.array(objectIdSchema).min(1, 'Select at least one expense').max(BULK_MAX_IDS, `At most ${BULK_MAX_IDS} expenses at once`).optional(),
    changes: bulkFieldsSchema.optional(),
    items: z
      .array(z.object({ id: objectIdSchema, fields: bulkFieldsSchema }))
      .min(1, 'Select at least one expense')
      .max(BULK_MAX_IDS, `At most ${BULK_MAX_IDS} expenses at once`)
      .optional(),
    dryRun: z.boolean().optional(),
  })
  .superRefine((b, ctx) => {
    const byItems = b.action === 'update' && !!b.items;
    if (byItems ? b.ids || b.changes : !b.ids) {
      ctx.addIssue({ code: 'custom', path: ['ids'], message: byItems ? 'Send ids + changes or items, not both' : 'Select at least one expense' });
    }
    if (b.action === 'update' && !byItems && !b.changes) ctx.addIssue({ code: 'custom', path: ['changes'], message: 'Choose what to change' });
    if (b.action !== 'update' && (b.changes || b.items)) ctx.addIssue({ code: 'custom', path: ['changes'], message: 'Only a change has changes' });
    const ids = b.items ? b.items.map((i) => i.id) : (b.ids ?? []);
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', path: ['ids'], message: 'An expense is listed twice' });
  });
export type ExpenseBulkBody = z.infer<typeof expenseBulkSchema>;
