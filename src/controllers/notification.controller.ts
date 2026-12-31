import type { Request, Response } from 'express';
import type { QueryFilter, Types } from 'mongoose';
import { HttpError } from '../middleware/error-handler';
import { Notification, type INotification, type NotificationKind } from '../models/notification.model';
import type { NotificationFilter, NotificationListQuery } from '../validators/notification.schema';

/**
 * The member's Notifications list — the bell (v17.9, R84 AC2–AC4, design §44.2). Mounted behind requireAuth +
 * requireMember, and EVERY query is scoped by the signed-in user's id: another member's row is simply not found (404).
 */

/** 30 rows a page, newest first (R84 AC3). */
export const NOTIFICATION_PAGE = 30;

/** The filter chips → kinds (design §44.2). */
const KINDS_OF: Readonly<Record<Exclude<NotificationFilter, 'all' | 'unread'>, NotificationKind[]>> = {
  payments: ['upcoming', 'regular', 'card', 'auto'],
  budgets: ['budget', 'limit', 'recap', 'transfer', 'expense', 'savings'],
  group: ['join', 'owner'],
};

const unreadCount = (userId: Types.ObjectId) => Notification.countDocuments({ userId, readAt: null });

/** GET /api/notifications?filter=&before= → { items, more, unread }. */
export async function listNotifications(req: Request, res: Response): Promise<void> {
  const userId = req.user!._id;
  const { filter = 'all', before } = req.query as unknown as NotificationListQuery;
  const query: QueryFilter<INotification> = { userId };
  if (filter === 'unread') query.readAt = null;
  else if (filter !== 'all') query.kind = { $in: KINDS_OF[filter] };
  if (before) query.at = { $lt: before };
  const [docs, unread] = await Promise.all([
    Notification.find(query).sort({ at: -1, _id: -1 }).limit(NOTIFICATION_PAGE + 1).lean(),
    unreadCount(userId),
  ]);
  res.json({
    items: docs.slice(0, NOTIFICATION_PAGE).map((d) => ({
      id: d._id.toString(),
      kind: d.kind,
      title: d.title,
      body: d.body,
      url: d.url,
      at: d.at,
      readAt: d.readAt,
    })),
    more: docs.length > NOTIFICATION_PAGE,
    unread,
  });
}

/** GET /api/notifications/unread → { unread } — the bell's count (a light call). */
export async function getNotificationsUnread(req: Request, res: Response): Promise<void> {
  res.json({ unread: await unreadCount(req.user!._id) });
}

/** POST /api/notifications/:id/read → { unread }. Already read: unchanged (keeps its first time), 200. */
export async function readNotification(req: Request, res: Response): Promise<void> {
  const userId = req.user!._id;
  const row = await Notification.findOne({ _id: req.params['id'], userId }, { readAt: 1 });
  if (!row) throw new HttpError(404, 'Notification not found');
  if (!row.readAt) await Notification.updateOne({ _id: row._id, readAt: null }, { $set: { readAt: new Date() } });
  res.json({ unread: await unreadCount(userId) });
}

/** POST /api/notifications/read-all → { unread: 0 } (Mark all read). */
export async function readAllNotifications(req: Request, res: Response): Promise<void> {
  await Notification.updateMany({ userId: req.user!._id, readAt: null }, { $set: { readAt: new Date() } });
  res.json({ unread: 0 });
}

/** DELETE /api/notifications → 204 (Clear all: the member's whole list, on all their devices). */
export async function clearNotifications(req: Request, res: Response): Promise<void> {
  await Notification.deleteMany({ userId: req.user!._id });
  res.status(204).end();
}
