import { z } from 'zod';
import { FEEDBACK_KINDS } from '../models/feedback.model';
import { objectIdSchema } from './common.schema';

/** The client's APP_VERSION ("17.7") — shared with POST /me/export. */
export const appVersionSchema = z.string().regex(/^[0-9A-Za-z.-]{1,10}$/, 'Invalid app version');

/** POST /me/feedback (v17.7 R82 AC7, design §42.4). Strict: extra fields → 400. */
export const feedbackSchema = z.strictObject({
  kind: z.enum(FEEDBACK_KINDS),
  text: z
    .string({ error: 'Write a message' })
    .trim()
    .min(1, 'Write a message')
    .max(1000, 'At most 1000 characters'),
  appVersion: appVersionSchema,
  device: z.string().trim().min(1).max(60),
});
export type FeedbackBody = z.infer<typeof feedbackSchema>;

/** GET /admin/feedback?before=<id> — the next page (older than that id). */
export const feedbackListQuerySchema = z.object({ before: objectIdSchema.optional() });
export type FeedbackListQuery = z.infer<typeof feedbackListQuerySchema>;

/** POST /admin/feedback/read { ids } — at most one page (50). */
export const feedbackReadSchema = z.strictObject({ ids: z.array(objectIdSchema).min(1).max(50) });
export type FeedbackReadBody = z.infer<typeof feedbackReadSchema>;
