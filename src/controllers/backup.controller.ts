import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import type { Request, Response } from 'express';
import { HttpError } from '../middleware/error-handler';
import { Group } from '../models/group.model';
import { env } from '../config/env';
import { backupChunks, backupKeyFromHex, type BackupStats, encryptStream } from '../services/backup';
import { familySheet } from '../services/family-sheet';
import { alert, maskText } from '../services/alerts';
import { addRunDetails, finishRun, recordRun } from '../services/job-runs';
import { todayIso } from '../services/date-utils';
import type { SheetQuery } from '../validators/backup.schema';

/**
 * GET /api/backup/full (R29 AC2, R78 AC6, R83 AC1) — the whole database minus secrets, gzipped EJSON, encrypted with
 * BACKUP_ENCRYPTION_KEY, as a download. No key → 503: plain data is never sent, and the Apps Script's failure makes
 * Google email the owner. The X-Backup-Key check happens in `backupKeyGuard` before this runs.
 *
 * v17.8 (design §43.1): streamed — database → gzip → encryption (layout 2) → response, one batch at a time. The run
 * is recorded first and its id sent as `X-Run-Id`, so the script can report "saved" for it (§43.8). Once bytes have
 * gone out an error can't become a JSON error any more: the pipeline cuts the response off, the script sees a
 * failed download (a cut-off file also fails GCM's check), and the run is marked failed.
 */
export async function getFullBackup(_req: Request, res: Response): Promise<void> {
  if (!env.BACKUP_ENCRYPTION_KEY) throw new HttpError(503, 'Backup encryption key is not set');
  const key = backupKeyFromHex(env.BACKUP_ENCRYPTION_KEY);
  const startedAt = Date.now();
  const runId = await recordRun('backup', 'sent');

  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="expense-tracker-backup-${todayIso()}.json.gz.enc"`);
  res.setHeader('Cache-Control', 'no-store');
  if (runId) res.setHeader('X-Run-Id', runId);

  const stats: BackupStats = { records: 0, counts: {} };
  let bytes = 0;
  const countBytes = new Transform({
    transform(chunk: Buffer, _enc, done) {
      bytes += chunk.length;
      done(null, chunk);
    },
  });
  try {
    await pipeline(Readable.from(backupChunks(stats)), createGzip(), encryptStream(key), countBytes, res);
  } catch (err) {
    const name = err instanceof Error ? err.name : 'Error';
    const reason = err instanceof Error ? maskText(err.message).slice(0, 300) : 'Unknown error';
    // v17.8 (R83 AC5): logged + emailed to the owner + an Activity error row, as well as this run's `failed` row.
    void alert('Backup failed', err, 'backup');
    await finishRun(runId, 'failed', { reason, errorName: name, bytes, records: stats.records, ms: Date.now() - startedAt });
    return; // the response is already destroyed by the pipeline
  }
  await addRunDetails(runId, { bytes, records: stats.records, ms: Date.now() - startedAt });
}

/** GET /api/backup/sheet?group=<code> (R29 AC4) — the family sheet's tabs for one group, found by its code. */
export async function getFamilySheet(req: Request, res: Response): Promise<void> {
  const { group: code } = req.query as unknown as SheetQuery;
  const group = await Group.findOne({ codeLower: code.toLowerCase() }, { name: 1, code: 1 }).lean();
  if (!group) throw new HttpError(404, 'No group with that code');
  res.setHeader('Cache-Control', 'no-store');
  res.json(await familySheet(group));
}
