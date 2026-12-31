import { HydratedDocument, Schema, Types, model } from 'mongoose';

/** v17.9 (R84 AC1, design §44.1): the kinds of phone notification the app sends — one per sender. */
export const NOTIFICATION_KINDS = ['upcoming', 'regular', 'budget', 'limit', 'recap', 'join', 'owner', 'transfer', 'expense', 'card', 'savings', 'auto'] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/** Kept 90 days, then the TTL index deletes them (R84 AC1). */
export const NOTIFICATION_TTL_SECONDS = 90 * 24 * 60 * 60;

/**
 * One row of a member's Notifications list (the bell) — v17.9, R84, design §44.1. Written by `sendToUser` only when
 * at least one of the member's devices accepted the push, with the push's own words. The member's own data: deleted
 * with the account and when they leave their group, in Export my data, left out of the full backup.
 */
export interface INotification {
  userId: Types.ObjectId;
  kind: NotificationKind;
  title: string;
  body: string;
  /** In-app path the row opens — the same one the phone notification opens. */
  url: string;
  at: Date;
  /** null = unread (R84 AC4: until the row is opened or Mark all read). */
  readAt: Date | null;
}

export type NotificationDoc = HydratedDocument<INotification>;

const notificationSchema = new Schema<INotification>({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  kind: { type: String, enum: NOTIFICATION_KINDS, required: true },
  title: { type: String, required: true },
  body: { type: String, default: '' },
  url: { type: String, required: true },
  at: { type: Date, required: true, default: () => new Date() },
  readAt: { type: Date, default: null },
});

notificationSchema.index({ at: 1 }, { expireAfterSeconds: NOTIFICATION_TTL_SECONDS }); // TTL clean-up
notificationSchema.index({ userId: 1, at: -1 }); // the list, newest first
notificationSchema.index({ userId: 1, readAt: 1 }); // the bell's unread count

export const Notification = model<INotification>('Notification', notificationSchema, 'notifications');
