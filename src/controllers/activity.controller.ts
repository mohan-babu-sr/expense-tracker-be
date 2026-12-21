import type { Request, Response } from 'express';
import { HttpError } from '../middleware/error-handler';
import { Admin } from '../models/admin.model';
import { activityView, applyBackupReport, unseenCount } from '../services/job-runs';
import type { ActivityQuery, BackupReportBody } from '../validators/activity.schema';

/*
 * Admin › Activity (v17.8 R83 AC7–AC10, design §43.8). Admin only (adminRouter); the backup report comes from the
 * Google script with the backup key (backupRouter).
 */

/** GET /api/admin/activity?job=&problems=1&before=<iso> → { tiles (first page only), items, more, unseen }. */
export async function getActivity(req: Request, res: Response): Promise<void> {
  const { job, problems, before } = req.query as unknown as ActivityQuery;
  res.json(await activityView({ job, problems, before, seenAt: req.admin!.activitySeenAt ?? null }));
}

/** GET /api/admin/activity/unseen → { unseen } — the menu badge (R83 AC9), a light call. */
export async function getActivityUnseen(req: Request, res: Response): Promise<void> {
  res.json({ unseen: await unseenCount(req.admin!.activitySeenAt ?? null) });
}

/** POST /api/admin/activity/seen → { unseen: 0 }: the admin opened the page. */
export async function markActivitySeen(req: Request, res: Response): Promise<void> {
  await Admin.updateOne({ _id: req.admin!._id }, { $set: { activitySeenAt: new Date() } });
  res.json({ unseen: 0 });
}

/** POST /api/backup/report (R83 AC10) → 204; a run id that isn't a backup run → 404. */
export async function reportBackup(req: Request, res: Response): Promise<void> {
  const body = req.body as BackupReportBody;
  if (!(await applyBackupReport(body))) throw new HttpError(404, 'Backup run not found');
  res.status(204).end();
}
