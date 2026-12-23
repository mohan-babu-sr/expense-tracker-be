import { HydratedDocument, Schema, Types, model } from 'mongoose';

/**
 * Admin › Activity history (v17.8 R83 AC7–AC10, design §43.8): one row per run of a job that works without anyone
 * watching — the weekly backup, the daily reminders, a member's Export my data, a server error.
 * Kept 90 days (TTL index). Never holds a person: no user id, name, mobile or email — an export row keeps only its
 * group (owner 2026-12-21: shown as "User · <group>"); error rows keep the masked path and the error's first lines.
 *
 * Stored statuses only. "Not confirmed", "Missed" and "Off" mean "something should have happened and didn't", so they
 * are worked out when the page is read (services/job-runs.ts → activityView), not stored.
 */
export const JOBS = ['backup', 'daily', 'export', 'error'] as const;
export type Job = (typeof JOBS)[number];

export const JOB_STATUSES = {
  backup: ['sent', 'saved', 'unreachable', 'failed'],
  daily: ['running', 'done', 'problems', 'failed'],
  export: ['done', 'failed', 'refused'],
  error: ['emailed', 'notEmailed'],
} as const satisfies Record<Job, readonly string[]>;
export type JobStatus = (typeof JOB_STATUSES)[Job][number];

/** R83 AC7: 90 days, then MongoDB deletes the row by itself. */
export const JOB_RUN_TTL_SECONDS = 90 * 24 * 60 * 60;

/** Free-form numbers and short texts about a run. Error texts are masked and cut before they are stored. */
export interface JobRunDetails {
  bytes?: number;
  records?: number;
  ms?: number;
  /** Backup: was the family sheet updated too (reported by the Google script). */
  sheet?: 'updated' | 'failed';
  sent?: number;
  failed?: number;
  recap?: number;
  /** Why: refused export (`wrongProof` / `limit`), a backup the script couldn't save, an unreachable try's error… */
  reason?: string;
  /** Error rows: method + path with ids replaced, e.g. "GET /api/expenses/:id". */
  where?: string;
  errorName?: string;
  message?: string;
}

export interface IJobRun {
  job: Job;
  status: JobStatus;
  /** When it started / happened. */
  at: Date;
  endedAt: Date | null;
  /** Export rows only: the group, never the person. */
  groupId: Types.ObjectId | null;
  details: JobRunDetails;
  /** Error rows: the dedupe key of the hourly upsert; unreachable backup tries: `unreached:<iso>`. */
  key: string | null;
  /** Error rows: how many times the same error happened within the hour. 1 for everything else. */
  count: number;
  /** v17.9 (R84 AC8): when the admin opened this problem's details; null = not opened. Only problems are ever marked. */
  readAt: Date | null;
}

export type JobRunDoc = HydratedDocument<IJobRun>;

const allStatuses = [...new Set(Object.values(JOB_STATUSES).flat())];

const jobRunSchema = new Schema<IJobRun>(
  {
    job: { type: String, enum: JOBS, required: true },
    status: { type: String, enum: allStatuses, required: true },
    at: { type: Date, required: true, default: () => new Date() },
    endedAt: { type: Date, default: null },
    groupId: { type: Schema.Types.ObjectId, ref: 'Group', default: null },
    details: { type: Schema.Types.Mixed, default: () => ({}) },
    key: { type: String, default: null },
    count: { type: Number, default: 1 },
    readAt: { type: Date, default: null },
  },
  { minimize: false },
);

jobRunSchema.index({ at: 1 }, { expireAfterSeconds: JOB_RUN_TTL_SECONDS }); // TTL; also serves the newest-first list
jobRunSchema.index({ job: 1, at: -1 }); // a job's filter + "latest of each job" for the tiles
jobRunSchema.index({ job: 1, key: 1, at: -1 }); // the hourly error upsert

export const JobRun = model<IJobRun>('JobRun', jobRunSchema, 'job_runs');
