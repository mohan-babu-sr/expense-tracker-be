import { z } from 'zod';

/** v17.9 (R84 AC3, design §44.2): the list's filter chips. payments = upcoming; budgets = budget, limit, recap; group = join, owner. */
export const NOTIFICATION_FILTERS = ['all', 'unread', 'payments', 'budgets', 'group'] as const;
export type NotificationFilter = (typeof NOTIFICATION_FILTERS)[number];

/** GET /notifications?filter=&before=<iso> — `before` = the `at` of the last row shown (Load more). */
export const notificationListQuerySchema = z.strictObject({
  filter: z.enum(NOTIFICATION_FILTERS).optional(),
  before: z.iso.datetime({ offset: true, error: 'Must be a date-time' }).transform((v) => new Date(v)).optional(),
});
export type NotificationListQuery = z.infer<typeof notificationListQuerySchema>;

/** POST /notifications/:id/read, /read-all — no body (Express 5: no body → undefined → {}). */
export const notificationEmptyBodySchema = z.strictObject({}).default({});
