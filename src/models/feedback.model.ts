import { HydratedDocument, Schema, Types, model } from 'mongoose';

/**
 * Send feedback (v17.7 R82 AC7–AC8, design §42.4): one message to the app's admin — an idea, a bug or something else.
 * Kept 12 months (TTL index), deleted with the sender's account (services/account.ts → removeAccount).
 * No `toJSON` here: the admin list builds its own items (no user / group ids).
 */
export const FEEDBACK_KINDS = ['idea', 'bug', 'other'] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];
/** R82 AC8: 12 months, then MongoDB deletes it by itself. */
export const FEEDBACK_TTL_SECONDS = 365 * 24 * 60 * 60;

export interface IFeedback {
  userId: Types.ObjectId;
  /** The sender's group when they sent it; null = someone with no group yet (R81 AC7). */
  groupId: Types.ObjectId | null;
  kind: FeedbackKind;
  text: string;
  /** APP_VERSION of the sender's app, e.g. "17.7". */
  appVersion: string;
  /** "iPhone · installed app" — the client's deviceLabel(), no user-agent string. */
  device: string;
  /** When the admin first saw it; null = unread. */
  readAt: Date | null;
  createdAt: Date;
}

export type FeedbackDoc = HydratedDocument<IFeedback>;

const feedbackSchema = new Schema<IFeedback>({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  groupId: { type: Schema.Types.ObjectId, ref: 'Group', default: null },
  kind: { type: String, enum: FEEDBACK_KINDS, required: true },
  text: { type: String, required: true, trim: true, minlength: 1, maxlength: 1000 },
  appVersion: { type: String, required: true, maxlength: 10 },
  device: { type: String, required: true, maxlength: 60 },
  readAt: { type: Date, default: null },
  createdAt: { type: Date, required: true, default: () => new Date() },
});

// TTL clean-up after 12 months. The list sorts by _id (time-ordered), so no separate createdAt sort index is needed.
feedbackSchema.index({ createdAt: 1 }, { expireAfterSeconds: FEEDBACK_TTL_SECONDS });
feedbackSchema.index({ readAt: 1 }); // the unread count (readAt: null)

export const Feedback = model<IFeedback>('Feedback', feedbackSchema);
