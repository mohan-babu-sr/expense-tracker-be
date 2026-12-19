import type { Request, Response } from 'express';
import { Types } from 'mongoose';
import { HttpError } from '../middleware/error-handler';
import { Feedback } from '../models/feedback.model';
import { Group } from '../models/group.model';
import { User } from '../models/user.model';
import type { FeedbackBody, FeedbackListQuery, FeedbackReadBody } from '../validators/feedback.schema';

/*
 * Send feedback + Admin › Feedback (v17.7 R82 AC7–AC8, design §42.4).
 * Sending: active members and people with no group (pending → 403 in the route; they have Write to us).
 * The admin list shows the sender's name and group name only — never their mobile, email or ids.
 */

const PAGE = 50;

/** POST /api/me/feedback → 201 { id }. */
export async function sendFeedback(req: Request, res: Response): Promise<void> {
  const user = req.user!;
  const body = req.body as FeedbackBody;
  const doc = await Feedback.create({ ...body, userId: user._id, groupId: user.groupId ?? null });
  res.status(201).json({ id: doc.id as string });
}

const unreadCount = () => Feedback.countDocuments({ readAt: null });

/** GET /api/admin/feedback?before=<id> → { items, unread }: 50 a page, newest first. */
export async function listFeedback(req: Request, res: Response): Promise<void> {
  const { before } = req.query as unknown as FeedbackListQuery;
  const filter = before ? { _id: { $lt: new Types.ObjectId(before) } } : {};
  const [docs, unread] = await Promise.all([Feedback.find(filter).sort({ _id: -1 }).limit(PAGE).lean(), unreadCount()]);
  // One $in query each for the names (a deleted account's feedback is already gone; a deleted group → null).
  const ids = (list: (Types.ObjectId | null)[]) => [...new Set(list.filter((x): x is Types.ObjectId => !!x).map(String))];
  const [users, groups] = await Promise.all([
    User.find({ _id: { $in: ids(docs.map((d) => d.userId)) } }, { name: 1 }).lean(),
    Group.find({ _id: { $in: ids(docs.map((d) => d.groupId)) } }, { name: 1 }).lean(),
  ]);
  const userName = new Map(users.map((u) => [String(u._id), u.name]));
  const groupName = new Map(groups.map((g) => [String(g._id), g.name]));
  res.json({
    items: docs.map((d) => ({
      id: String(d._id),
      kind: d.kind,
      text: d.text,
      appVersion: d.appVersion,
      device: d.device,
      createdAt: d.createdAt,
      readAt: d.readAt,
      userName: userName.get(String(d.userId)) ?? 'Former member',
      groupName: (d.groupId && groupName.get(String(d.groupId))) ?? null,
    })),
    unread,
  });
}

/** POST /api/admin/feedback/read { ids } → { unread }: marks them read (only those still unread keep their first time). */
export async function markFeedbackRead(req: Request, res: Response): Promise<void> {
  const { ids } = req.body as FeedbackReadBody;
  await Feedback.updateMany({ _id: { $in: ids }, readAt: null }, { $set: { readAt: new Date() } });
  res.json({ unread: await unreadCount() });
}

/** DELETE /api/admin/feedback/:id → 204; unknown → 404. */
export async function deleteFeedback(req: Request, res: Response): Promise<void> {
  const r = await Feedback.deleteOne({ _id: req.params.id as string });
  if (r.deletedCount === 0) throw new HttpError(404, 'Feedback not found');
  res.status(204).end();
}
