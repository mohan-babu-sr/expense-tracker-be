import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Transform } from 'node:stream';
import mongoose from 'mongoose';
import { Admin } from '../models/admin.model';
import { EmailCode } from '../models/email-code.model';
import { JobRun } from '../models/job-run.model';
import { Notification } from '../models/notification.model';
import { MailLog } from '../models/mail-log.model';
import { Passkey } from '../models/passkey.model';
import { PushLog } from '../models/push-log.model';
import { PushSubscription } from '../models/push-subscription.model';
import { User } from '../models/user.model';
import { WebauthnChallenge } from '../models/webauthn-challenge.model';

/**
 * Full backup (R29 AC2, design §17.2) — every collection needed to rebuild the app, all groups, as relaxed EJSON
 * (ObjectIds and Dates survive the round trip) gzipped and encrypted. Uses the raw driver: new collections are
 * included automatically and nothing passes through Mongoose's toJSON. Streamed since v17.8 (R83 AC1).
 */
export const BACKUP_FORMAT = 'expense-tracker-backup';
export const BACKUP_VERSION = 1;

/**
 * Left out: secrets and device-specific data that are useless (or dangerous) after a restore (R29 AC2), and the
 * operational logs (email counters, push log, v17.8 Activity history `job_runs` — R83 AC7), and v17.9 the members'
 * Notifications lists (R84 AC9: copies of pushes, kept 90 days — like the push log).
 * Names come from the models, so a renamed collection can't silently slip into the file.
 */
export const EXCLUDED_COLLECTIONS: ReadonlySet<string> = new Set(
  [Admin, Passkey, WebauthnChallenge, PushSubscription, PushLog, EmailCode, MailLog, JobRun, Notification].map((m) => m.collection.collectionName),
);

/** Per-user secrets / counters removed from every user document (a short PIN's bcrypt hash is brute-forceable). */
export const EXCLUDED_USER_FIELDS = ['pinHash', 'failedAttempts', 'lockedUntil', 'tokenVersion'] as const;

export interface BackupFile {
  format: typeof BACKUP_FORMAT;
  version: number;
  createdAt: string;
  /** collection name → documents (EJSON-serialisable). */
  collections: Record<string, unknown[]>;
}

/** What one streamed backup held (for its Activity row, R83 AC7). */
export interface BackupStats {
  records: number;
  counts: Record<string, number>;
}

/** Text is handed on in pieces of about this size: big enough for gzip to work well, small enough for memory. */
const CHUNK_CHARS = 64 * 1024;
const BATCH_SIZE = 500;

/**
 * v17.8 (R83 AC1, design §43.1): the full backup as a stream of text pieces, one collection and one batch of
 * documents at a time — the whole database is never in memory (Render's free plan has 512 MB). The text is exactly
 * the version-1 file `{"format":…,"version":1,"createdAt":…,"collections":{"name":[doc,…],…}}`, so restores and
 * old files keep working. Fills `stats` as it goes. Used as the source of a `stream.pipeline`, which only asks for
 * the next piece when gzip / the cipher / the network have room (back-pressure).
 */
export async function* backupChunks(stats: BackupStats = { records: 0, counts: {} }): AsyncGenerator<string> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('Database not connected');
  const { EJSON } = mongoose.mongo.BSON;

  const userCollection = User.collection.collectionName;
  const infos = await db.listCollections({ type: 'collection' }, { nameOnly: true }).toArray();
  const names = infos
    .map((c) => c.name)
    .filter((n) => !n.startsWith('system.') && !EXCLUDED_COLLECTIONS.has(n))
    .sort();

  const head = { format: BACKUP_FORMAT, version: BACKUP_VERSION, createdAt: new Date().toISOString() };
  let buf = JSON.stringify(head).slice(0, -1) + ',"collections":{';
  for (const [i, name] of names.entries()) {
    buf += `${i ? ',' : ''}${JSON.stringify(name)}:[`;
    const projection = name === userCollection ? Object.fromEntries(EXCLUDED_USER_FIELDS.map((f) => [f, 0])) : {};
    let n = 0;
    for await (const doc of db.collection(name).find({}, { projection }).batchSize(BATCH_SIZE)) {
      buf += (n ? ',' : '') + EJSON.stringify(doc, { relaxed: true });
      n++;
      if (buf.length >= CHUNK_CHARS) {
        yield buf;
        buf = '';
      }
    }
    buf += ']';
    stats.counts[name] = n;
    stats.records += n;
  }
  yield buf + '}}';
}

/**
 * Backup encryption (R78 AC6, design §38.7; layout 2 since v17.8, §43.1). AES-256-GCM both hides the data and
 * detects any change to it: a wrong key or a damaged / cut-off file fails instead of giving junk.
 *   layout 1 (v17.3–v17.7): `ETBK` · 1 · 12-byte IV · 16-byte tag · ciphertext
 *   layout 2 (v17.8+):      `ETBK` · 2 · 12-byte IV · ciphertext · 16-byte tag
 * GCM's tag is only known once all the data has gone through, so a streamed file carries it at the end.
 */
export const ENCRYPTED_MAGIC = Buffer.from('ETBK', 'ascii');
const LAYOUT_TAG_FIRST = 1;
const LAYOUT_TAG_LAST = 2;
const IV_BYTES = 12; // the size GCM is designed for
const TAG_BYTES = 16;
const PREFIX_BYTES = ENCRYPTED_MAGIC.length + 1 + IV_BYTES;

/** The env value (64 hex characters) → the 32-byte key. */
export function backupKeyFromHex(hex: string): Buffer {
  const key = Buffer.from(hex, 'hex');
  if (key.length !== 32) throw new Error('BACKUP_ENCRYPTION_KEY must be 64 hex characters (32 bytes)');
  return key;
}

export function isEncryptedBackup(data: Buffer): boolean {
  return data.length >= ENCRYPTED_MAGIC.length && data.subarray(0, ENCRYPTED_MAGIC.length).equals(ENCRYPTED_MAGIC);
}

/** A stream that encrypts what goes through it into a layout-2 file. */
export function encryptStream(key: Buffer): Transform {
  const iv = randomBytes(IV_BYTES); // new for every file: reusing an IV with the same key breaks GCM
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  let started = false;
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      if (!started) {
        started = true;
        this.push(Buffer.concat([ENCRYPTED_MAGIC, Buffer.from([LAYOUT_TAG_LAST]), iv]));
      }
      done(null, cipher.update(chunk));
    },
    flush(done) {
      const head = started ? [] : [ENCRYPTED_MAGIC, Buffer.from([LAYOUT_TAG_LAST]), iv];
      done(null, Buffer.concat([...head, cipher.final(), cipher.getAuthTag()]));
    },
  });
}

/** An encrypted file (layout 1 or 2) → the gzip. Throws "Wrong key or damaged file" when GCM's check fails. */
export function decryptBackup(data: Buffer, key: Buffer): Buffer {
  if (!isEncryptedBackup(data) || data.length < PREFIX_BYTES + TAG_BYTES) {
    throw new Error('Not an encrypted Expense Tracker backup');
  }
  const layout = data[ENCRYPTED_MAGIC.length];
  const iv = data.subarray(ENCRYPTED_MAGIC.length + 1, PREFIX_BYTES);
  let tag: Buffer;
  let body: Buffer;
  if (layout === LAYOUT_TAG_FIRST) {
    tag = data.subarray(PREFIX_BYTES, PREFIX_BYTES + TAG_BYTES);
    body = data.subarray(PREFIX_BYTES + TAG_BYTES);
  } else if (layout === LAYOUT_TAG_LAST) {
    tag = data.subarray(data.length - TAG_BYTES);
    body = data.subarray(PREFIX_BYTES, data.length - TAG_BYTES);
  } else {
    throw new Error(`Unsupported encrypted backup format ${String(layout)}`);
  }
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new Error('Wrong key or damaged file');
  }
}
