import { Types, type QueryFilter } from 'mongoose';
import { env } from '../config/env';
import { Admin } from '../models/admin.model';
import { Group } from '../models/group.model';
import { JobRun, type IJobRun, type Job, type JobRunDetails, type JobStatus } from '../models/job-run.model';
import { todayIso } from './date-utils';

/*
 * Admin › Activity (v17.8 R83 AC7–AC10, design §43.8).
 *
 * Writing: every helper here swallows its own errors (console.error) — the history describes a job, it must never
 * break it (a backup that fails to log is still a backup).
 *
 * Reading: stored rows + the states that mean "something should have happened and didn't", worked out now:
 * - notConfirmed: a backup `sent` more than 1 hour ago that the Google script never confirmed;
 * - missed: no daily run on a day by 10:00 IST; no backup sent for more than 8 days;
 * - off: the job isn't set up on this server (tile only).
 */

const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** R83 AC8: the script's confirmation may take this long before a sent backup counts as Not confirmed. */
export const CONFIRM_WINDOW_MS = HOUR;
/** A daily run takes seconds; one still `running` after this was cut off (server restart) → shown Failed. */
export const STUCK_RUN_MS = HOUR;
/** R83 AC8: a weekly backup older than this is Missed. */
export const BACKUP_MISSED_MS = 8 * DAY;
/** History window = the TTL (R83 AC7). */
const WINDOW_MS = 90 * DAY;
export const ACTIVITY_PAGE = 50;

// ---------------------------------------------------------------------------------------------------- writing

/** Starts a run (or records a one-off event) → its id, or null when the write failed. */
export async function recordRun(
  job: Job,
  status: JobStatus,
  fields: { at?: Date; groupId?: Types.ObjectId | null; details?: JobRunDetails; key?: string | null; endedAt?: Date | null } = {},
): Promise<string | null> {
  try {
    const doc = await JobRun.create({
      job,
      status,
      at: fields.at ?? new Date(),
      endedAt: fields.endedAt ?? null,
      groupId: fields.groupId ?? null,
      details: fields.details ?? {},
      key: fields.key ?? null,
    });
    return doc.id as string;
  } catch (err) {
    console.error('[activity] could not record a run', err);
    return null;
  }
}

/** Ends a run: its final status, merged details, endedAt = now. A null id (record failed) is ignored. */
export async function finishRun(id: string | null, status: JobStatus, details: JobRunDetails = {}): Promise<void> {
  if (!id) return;
  try {
    const set: Record<string, unknown> = { status, endedAt: new Date() };
    for (const [k, v] of Object.entries(details)) if (v !== undefined) set[`details.${k}`] = v;
    await JobRun.updateOne({ _id: id }, { $set: set });
  } catch (err) {
    console.error('[activity] could not finish a run', err);
  }
}

/**
 * Adds details to a run without touching its status or end time. The backup uses it when the download ends: the
 * Google script's "saved" report can arrive before this write, and must not be turned back into "sent".
 */
export async function addRunDetails(id: string | null, details: JobRunDetails): Promise<void> {
  if (!id) return;
  try {
    const set: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(details)) if (v !== undefined) set[`details.${k}`] = v;
    if (Object.keys(set).length) await JobRun.updateOne({ _id: id }, { $set: set });
  } catch (err) {
    console.error('[activity] could not update a run', err);
  }
}

/**
 * Error rows (R83 AC8): the same error (`key`) within the hour is one row whose `count` goes up; the first one's
 * status (emailed / not emailed) stays. → true when this call started a new row (= the first in the hour).
 */
export async function recordError(key: string, status: JobStatus, details: JobRunDetails): Promise<boolean> {
  try {
    const r = await JobRun.updateOne(
      { job: 'error', key, at: { $gte: new Date(Date.now() - HOUR) } },
      { $setOnInsert: { at: new Date(), status, details, endedAt: null, groupId: null }, $inc: { count: 1 } },
      { upsert: true },
    );
    return r.upsertedCount === 1;
  } catch (err) {
    console.error('[activity] could not record an error', err);
    return false;
  }
}

/** True when the same error already has a row in the last hour (alerts.ts: then no second email). */
export async function errorSeenThisHour(key: string): Promise<boolean> {
  try {
    return !!(await JobRun.exists({ job: 'error', key, at: { $gte: new Date(Date.now() - HOUR) } }));
  } catch {
    return false;
  }
}

/**
 * The Google script's report (R83 AC10, design §43.2): the run it saved (→ `saved`, size, sheet) and the tries that
 * couldn't reach the server (→ one `unreachable` row each, at the time of the try; sending the same list twice adds
 * nothing). → false when `runId` is given but is not a backup run.
 */
export async function applyBackupReport(report: {
  runId?: string;
  saved?: boolean;
  bytes?: number;
  sheet?: 'updated' | 'failed';
  reason?: string;
  unreached?: { at: Date; error: string }[];
}): Promise<boolean> {
  if (report.runId) {
    const run = await JobRun.findOne({ _id: report.runId, job: 'backup' });
    if (!run) return false;
    const set: Record<string, unknown> = {};
    if (report.saved) {
      set['status'] = 'saved';
      set['endedAt'] = new Date();
    }
    if (report.bytes !== undefined) set['details.bytes'] = report.bytes;
    if (report.sheet) set['details.sheet'] = report.sheet;
    if (report.reason) set['details.reason'] = report.reason;
    if (Object.keys(set).length) await JobRun.updateOne({ _id: run._id }, { $set: set });
  }
  for (const u of report.unreached ?? []) {
    const key = `unreached:${u.at.toISOString()}`;
    await JobRun.updateOne(
      { job: 'backup', key },
      { $setOnInsert: { status: 'unreachable', at: u.at, endedAt: null, groupId: null, details: { reason: u.error }, count: 1 } },
      { upsert: true },
    );
  }
  return true;
}

// ---------------------------------------------------------------------------------------------------- reading

/** A stored or computed status as the page shows it. */
export type ViewStatus = JobStatus | 'notConfirmed' | 'missed' | 'off';

export interface ActivityItem {
  id: string;
  job: Job;
  status: ViewStatus;
  at: Date;
  endedAt: Date | null;
  count: number;
  details: JobRunDetails;
  /** Export rows: the group's name ("A deleted group" when it is gone); null for the other jobs. */
  groupName: string | null;
  /** v17.9 (R84 AC8): what POST /activity/read takes — the row's id, or `missed:<job>:<YYYY-MM-DD>`. */
  key: string;
  /** v17.9 (R84 AC8): a problem whose details weren't opened yet. */
  unread: boolean;
}

/** v17.9 (R84 AC8, design §44.3): what the admin has read — "Mark all read" time + opened computed rows. */
export interface ActivityReadState {
  seenAt: Date | null;
  read: string[];
}

export interface ActivityTiles {
  backup: { status: ViewStatus | null; at: Date | null; nextAt: Date | null; sheet: 'updated' | 'failed' | null };
  daily: { status: ViewStatus | null; at: Date | null; nextAt: Date | null; sent: number | null; failed: number | null };
  export: { status: ViewStatus | null; at: Date | null; last7: number; failed7: number };
  error: { status: ViewStatus | null; at: Date | null; today: number; emailedToday: number; repeatsToday: number; yesterday: number };
}

export const backupEnabled = () => !!(env.BACKUP_KEY && env.BACKUP_ENCRYPTION_KEY);
export const dailyEnabled = () => env.PUSH_ENABLED && !!env.PUSH_CRON_KEY;

/** `YYYY-MM-DD` + `HH:MM` in India time → the instant. */
const istAt = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** The next Sunday 06:00 IST after `now` (the Google script's trigger, design §43.2). */
export function nextBackupAt(now: Date): Date {
  const today = todayIso(now);
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  let at = istAt(addDays(today, (7 - weekday) % 7), '06:00');
  if (at <= now) at = new Date(at.getTime() + 7 * DAY);
  return at;
}

/** The next 09:00 IST after `now` (cron-job.org's daily job, design §16.6). */
export function nextDailyAt(now: Date): Date {
  const today = istAt(todayIso(now), '09:00');
  return today > now ? today : new Date(today.getTime() + DAY);
}

/** Which statuses are problems (R83 AC8: every amber or red row). */
const PROBLEM_STATUSES: ViewStatus[] = ['failed', 'unreachable', 'problems', 'refused', 'notConfirmed', 'missed', 'emailed', 'notEmailed'];
export const isProblem = (s: ViewStatus) => PROBLEM_STATUSES.includes(s);

/** Mongo filter for stored rows that are problems at `now` (computed Missed rows are added separately). */
function problemFilter(now: Date): QueryFilter<IJobRun> {
  return {
    $or: [
      { status: { $in: ['failed', 'unreachable', 'problems', 'refused'] } },
      { job: 'error' },
      { job: 'backup', status: 'sent', at: { $lt: new Date(now.getTime() - CONFIRM_WINDOW_MS) } },
      { job: 'daily', status: 'running', at: { $lt: new Date(now.getTime() - STUCK_RUN_MS) } },
    ],
  };
}

function viewStatus(doc: Pick<IJobRun, 'job' | 'status' | 'at'>, now: Date): ViewStatus {
  const age = now.getTime() - doc.at.getTime();
  if (doc.job === 'backup' && doc.status === 'sent' && age > CONFIRM_WINDOW_MS) return 'notConfirmed';
  // T347: a daily run still "running" after an hour was cut off (the server restarted or went to sleep mid-run).
  if (doc.job === 'daily' && doc.status === 'running' && age > STUCK_RUN_MS) return 'failed';
  return doc.status;
}

/**
 * The computed Missed rows of the history window, newest first:
 * - daily: every India day from the first daily row's day to today with no daily row, once 10:00 IST has passed;
 * - backup: every gap of more than 8 days between backups that went out (sent / saved), counted from the first
 *   backup row; one Missed row at "last + 8 days" per gap.
 * Nothing before a job's first row (a new server isn't "missing" years of runs) and nothing while the job is off.
 */
async function missedItems(now: Date): Promise<ActivityItem[]> {
  const since = new Date(now.getTime() - WINDOW_MS);
  const out: ActivityItem[] = [];
  const item = (job: Job, at: Date, details: JobRunDetails): ActivityItem => ({
    id: `missed-${job}-${at.toISOString()}`,
    job,
    status: 'missed',
    at,
    endedAt: null,
    count: 1,
    details,
    groupName: null,
    key: `missed:${job}:${todayIso(at)}`,
    unread: false, // set by activityView, which knows what the admin has read
  });

  if (dailyEnabled()) {
    const runs = await JobRun.find({ job: 'daily', at: { $gte: since } }, { at: 1 }).sort({ at: 1 }).lean();
    if (runs.length) {
      const days = new Set(runs.map((r) => todayIso(r.at)));
      const today = todayIso(now);
      for (let day = todayIso(runs[0]!.at); day <= today; day = addDays(day, 1)) {
        const deadline = istAt(day, '10:00');
        if (!days.has(day) && deadline <= now) out.push(item('daily', deadline, { reason: 'noRun' }));
      }
    }
  }

  if (backupEnabled()) {
    const runs = await JobRun.find({ job: 'backup', at: { $gte: since } }, { at: 1, status: 1 }).sort({ at: 1 }).lean();
    if (runs.length) {
      const points = [runs[0]!.at, ...runs.filter((r) => r.status === 'sent' || r.status === 'saved').map((r) => r.at)];
      points.push(now); // the open gap up to now
      for (let i = 1; i < points.length; i++) {
        const from = points[i - 1]!.getTime();
        if (points[i]!.getTime() - from > BACKUP_MISSED_MS) out.push(item('backup', new Date(from + BACKUP_MISSED_MS), { reason: 'noBackup' }));
      }
    }
  }
  return out.sort((a, b) => b.at.getTime() - a.at.getTime());
}

async function groupNames(ids: (Types.ObjectId | null)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((x): x is Types.ObjectId => !!x).map(String))];
  if (!wanted.length) return new Map();
  const groups = await Group.find({ _id: { $in: wanted } }, { name: 1 }).lean();
  return new Map(groups.map((g) => [String(g._id), g.name]));
}

/** GET /admin/activity — one page of the history (+ the tiles on the first page) and the unseen count. */
export async function activityView(opts: {
  job?: Job;
  problems?: boolean;
  before?: Date;
  state: ActivityReadState;
  now?: Date;
}): Promise<{ tiles: ActivityTiles | null; items: ActivityItem[]; more: boolean; unseen: number }> {
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - WINDOW_MS);
  const before = opts.before ?? new Date(now.getTime() + 1);

  const filter: QueryFilter<IJobRun> = { at: { $gte: since, $lt: before } };
  if (opts.job) filter.job = opts.job;
  if (opts.problems) Object.assign(filter, problemFilter(now));

  const [stored, missedAll] = await Promise.all([
    JobRun.find(filter).sort({ at: -1, _id: -1 }).limit(ACTIVITY_PAGE + 1).lean(),
    missedItems(now),
  ]);
  const missed = missedAll.filter((m) => m.at < before && (!opts.job || m.job === opts.job));
  const names = await groupNames(stored.map((d) => d.groupId));

  const { seenAt } = opts.state;
  const merged: ActivityItem[] = [
    ...stored.map((d) => {
      const status = viewStatus(d, now);
      return {
        id: String(d._id),
        job: d.job,
        status,
        at: d.at,
        endedAt: d.endedAt,
        count: d.count ?? 1,
        details: d.details ?? {},
        groupName: d.job === 'export' ? (d.groupId && names.get(String(d.groupId))) || 'A deleted group' : null,
        key: String(d._id),
        unread: isProblem(status) && !d.readAt && (!seenAt || d.at > seenAt),
      };
    }),
    ...missed.map((m) => ({ ...m, unread: missedUnread(m, opts.state) })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime());

  return {
    tiles: opts.before ? null : await tiles(now, missedAll),
    items: merged.slice(0, ACTIVITY_PAGE),
    more: merged.length > ACTIVITY_PAGE || stored.length > ACTIVITY_PAGE,
    unseen: await unseenCount(opts.state, now, missedAll),
  };
}

const missedUnread = (m: ActivityItem, { seenAt, read }: ActivityReadState) =>
  (!seenAt || m.at > seenAt) && !read.includes(m.key);

/**
 * One problem opened (R84 AC8) → the new read state, or null when there is no such stored row. A row that isn't a
 * problem (yet) is left alone: a backup still `sent` may become Not confirmed later and must then be unread.
 */
export async function markActivityRead(
  adminId: Types.ObjectId,
  key: string,
  state: ActivityReadState,
  now = new Date(),
): Promise<ActivityReadState | null> {
  if (!key.startsWith('missed:')) {
    if (!(await JobRun.exists({ _id: key }))) return null;
    await JobRun.updateOne({ _id: key, readAt: null, ...problemFilter(now) }, { $set: { readAt: now } });
    return state;
  }
  // Two atomic steps, so opening two rows at once keeps both keys; keys older than the history are dropped.
  const oldest = todayIso(new Date(now.getTime() - WINDOW_MS));
  const stale = state.read.filter((k) => k.slice(-10) < oldest);
  if (stale.length) await Admin.updateOne({ _id: adminId }, { $pull: { activityRead: { $in: stale } } });
  const doc = await Admin.findByIdAndUpdate(adminId, { $addToSet: { activityRead: key } }, { returnDocument: 'after' }).lean();
  return { seenAt: state.seenAt, read: doc?.activityRead ?? [...state.read, key] };
}

/** Problems not opened yet and newer than the last Mark all read (R84 AC8); never = the whole 90 days. */
export async function unseenCount(state: ActivityReadState, now = new Date(), missed?: ActivityItem[]): Promise<number> {
  const from = new Date(Math.max(state.seenAt?.getTime() ?? 0, now.getTime() - WINDOW_MS));
  const [stored, computed] = await Promise.all([
    JobRun.countDocuments({ at: { $gt: from, $lte: now }, readAt: null, ...problemFilter(now) }),
    missed ?? missedItems(now),
  ]);
  return stored + computed.filter((m) => m.at > from && missedUnread(m, state)).length;
}

async function tiles(now: Date, missed: ActivityItem[]): Promise<ActivityTiles> {
  const today = todayIso(now);
  const startOfToday = istAt(today, '00:00');
  const startOfYesterday = new Date(startOfToday.getTime() - DAY);
  const weekAgo = new Date(now.getTime() - 7 * DAY);
  const latest = (job: Job) => JobRun.findOne({ job }).sort({ at: -1 }).lean();

  const [backup, daily, lastExport, exports7, errorsToday, errorsYesterday] = await Promise.all([
    latest('backup'),
    latest('daily'),
    latest('export'),
    JobRun.find({ job: 'export', at: { $gte: weekAgo } }, { status: 1 }).lean(),
    JobRun.find({ job: 'error', at: { $gte: startOfToday } }, { status: 1, count: 1, at: 1 }).sort({ at: -1 }).lean(),
    JobRun.countDocuments({ job: 'error', at: { $gte: startOfYesterday, $lt: startOfToday } }),
  ]);

  // A Missed newer than the latest row wins the tile (e.g. no backup for 8 days, no daily run by 10:00 today).
  const newestMissed = (job: Job) => missed.find((m) => m.job === job) ?? null;
  const pick = (job: Job, row: { at: Date } | null, status: ViewStatus | null) => {
    const m = newestMissed(job);
    return m && (!row || m.at > row.at) ? { status: 'missed' as ViewStatus, at: m.at } : { status, at: row?.at ?? null };
  };

  const backupTile = backupEnabled()
    ? { ...pick('backup', backup, backup ? viewStatus(backup, now) : null), nextAt: nextBackupAt(now), sheet: backup?.details?.sheet ?? null }
    : { status: 'off' as ViewStatus, at: backup?.at ?? null, nextAt: null, sheet: null };
  const dailyTile = dailyEnabled()
    ? {
        ...pick('daily', daily, daily ? viewStatus(daily, now) : null),
        nextAt: nextDailyAt(now),
        sent: daily?.details?.sent ?? null,
        failed: daily?.details?.failed ?? null,
      }
    : { status: 'off' as ViewStatus, at: daily?.at ?? null, nextAt: null, sent: null, failed: null };

  const failed7 = exports7.filter((e) => e.status === 'failed').length;
  const repeats = errorsToday.reduce((n, e) => n + Math.max(0, (e.count ?? 1) - 1), 0);
  return {
    backup: backupTile,
    daily: dailyTile,
    export: {
      status: failed7 ? 'failed' : lastExport ? lastExport.status : null,
      at: lastExport?.at ?? null,
      last7: exports7.length,
      failed7,
    },
    error: {
      status: errorsToday.length ? errorsToday[0]!.status : null,
      at: errorsToday[0]?.at ?? null,
      today: errorsToday.length,
      emailedToday: errorsToday.filter((e) => e.status === 'emailed').length,
      repeatsToday: repeats,
      yesterday: errorsYesterday,
    },
  };
}
