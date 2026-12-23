import type { Request, Response } from 'express';
import { HttpError } from '../middleware/error-handler';
import { Admin } from '../models/admin.model';
import { activityView, applyBackupReport, markActivityRead, unseenCount, type ActivityReadState } from '../services/job-runs';
import type { ActivityQuery, ActivityReadBody, BackupReportBody } from '../validators/activity.schema';

/*
 * Admin › Activity (v17.8 R83 AC7–AC10, design §43.8). Admin only (adminRouter); the backup report comes from the
 * Google script with the backup key (backupRouter).
 */

/** What this admin has read (v17.9 R84 AC8). */
const readState = (req: Request): ActivityReadState => ({
  seenAt: req.admin!.activitySeenAt ?? null,
  read: req.admin!.activityRead ?? [],
});

/** GET /api/admin/activity?job=&problems=1&before=<iso> → { tiles (first page only), items, more, unseen }. */
export async function getActivity(req: Request, res: Response): Promise<void> {
  const { job, problems, before } = req.query as unknown as ActivityQuery;
  res.json(await activityView({ job, problems, before, state: readState(req) }));
}

/** GET /api/admin/activity/unseen → { unseen } — the menu badge (R83 AC9), a light call. */
export async function getActivityUnseen(req: Request, res: Response): Promise<void> {
  res.json({ unseen: await unseenCount(readState(req)) });
}

/** POST /api/admin/activity/read { key } → { unseen }: the admin opened one problem's details (R84 AC8). */
export async function readActivity(req: Request, res: Response): Promise<void> {
  const { key } = req.body as ActivityReadBody;
  const state = await markActivityRead(req.admin!._id, key, readState(req));
  if (!state) throw new HttpError(404, 'Activity row not found');
  res.json({ unseen: await unseenCount(state) });
}

/** POST /api/admin/activity/read-all → { unseen: 0 } (Mark all read). `/seen` is its v17.8 name. */
export async function readAllActivity(req: Request, res: Response): Promise<void> {
  await Admin.updateOne({ _id: req.admin!._id }, { $set: { activitySeenAt: new Date(), activityRead: [] } });
  res.json({ unseen: 0 });
}

/** POST /api/backup/report (R83 AC10) → 204; a run id that isn't a backup run → 404. */
export async function reportBackup(req: Request, res: Response): Promise<void> {
  const body = req.body as BackupReportBody;
  if (!(await applyBackupReport(body))) throw new HttpError(404, 'Backup run not found');
  res.status(204).end();
}
