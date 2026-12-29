import { z } from 'zod';
import { LABELS_PER_EXPENSE } from '../models/label.model';
import { amountSchema, entryDateSchema, objectIdSchema } from './common.schema';
import { BULK_MAX_IDS } from './expense.schema';

const TRIP_MAX_DAYS = 366;

const tripSchema = z
  .strictObject({
    from: entryDateSchema,
    to: entryDateSchema,
    budget: z.preprocess((v) => (v === null ? undefined : v), amountSchema.optional()),
  })
  .refine((t) => t.from <= t.to, { message: 'The last day must be on or after the first day', path: ['to'] })
  .refine((t) => (Date.parse(t.to) - Date.parse(t.from)) / 86_400_000 < TRIP_MAX_DAYS, { message: 'A trip can be at most a year long', path: ['to'] });

/** POST / PUT /labels (R114 AC1–AC2). PUT: no `trip` = stays as it is, null = a plain label again. */
export const labelBodySchema = z.strictObject({
  name: z.string({ error: 'Name is required' }).trim().min(1, 'Name is required').max(30, 'Name must be at most 30 characters'),
  trip: tripSchema.nullable().optional(),
});
export type LabelBody = z.infer<typeof labelBodySchema>;

const labelIds = z.array(objectIdSchema).max(LABELS_PER_EXPENSE, `At most ${LABELS_PER_EXPENSE} labels at once`).default([]);
const expenseId = objectIdSchema;

/**
 * POST /expenses/labels (AC7, AC16): `ids` + the same `add` / `remove` for all, or `items`, each with its own (Undo). Strict: this is
 * the only call that touches somebody else's expense, so it must not take anything else.
 */
export const expenseLabelsSchema = z
  .strictObject({
    ids: z.array(expenseId).min(1, 'Select at least one expense').max(BULK_MAX_IDS, `At most ${BULK_MAX_IDS} expenses at once`).optional(),
    add: labelIds,
    remove: labelIds,
    items: z
      .array(z.strictObject({ id: expenseId, add: labelIds, remove: labelIds }))
      .min(1, 'Select at least one expense')
      .max(BULK_MAX_IDS, `At most ${BULK_MAX_IDS} expenses at once`)
      .optional(),
  })
  .superRefine((b, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    if (!b.ids === !b.items) return issue('ids', 'Send ids or items');
    const rows = b.items ?? [{ add: b.add, remove: b.remove }];
    if (b.items && (b.add.length || b.remove.length)) issue('add', 'Items have their own labels');
    if (rows.some((r) => !r.add.length && !r.remove.length)) issue('add', 'Choose a label');
    if (rows.some((r) => r.add.some((id) => r.remove.includes(id)))) issue('add', 'A label is both added and removed');
    const ids = b.items ? b.items.map((i) => i.id) : b.ids!;
    if (new Set(ids).size !== ids.length) issue('ids', 'An expense is listed twice');
  });
export type ExpenseLabelsBody = z.infer<typeof expenseLabelsSchema>;
