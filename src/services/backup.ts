import { gzipSync } from 'node:zlib';
import mongoose from 'mongoose';
import { Admin } from '../models/admin.model';
import { EmailCode } from '../models/email-code.model';
import { MailLog } from '../models/mail-log.model';
import { Passkey } from '../models/passkey.model';
import { PushLog } from '../models/push-log.model';
import { PushSubscription } from '../models/push-subscription.model';
import { User } from '../models/user.model';
import { WebauthnChallenge } from '../models/webauthn-challenge.model';

/**
 * Full backup (R29 AC2, design §17.2) — every collection needed to rebuild the app, all groups, as relaxed EJSON
 * (ObjectIds and Dates survive the round trip) gzipped. Uses the raw driver: new collections are included
 * automatically and nothing passes through Mongoose's toJSON.
 */
export const BACKUP_FORMAT = 'expense-tracker-backup';
export const BACKUP_VERSION = 1;

/**
 * Left out: secrets and device-specific data that are useless (or dangerous) after a restore (R29 AC2).
 * Names come from the models, so a renamed collection can't silently slip into the file.
 */
export const EXCLUDED_COLLECTIONS: ReadonlySet<string> = new Set(
  [Admin, Passkey, WebauthnChallenge, PushSubscription, PushLog, EmailCode, MailLog].map((m) => m.collection.collectionName),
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

export async function fullBackup(): Promise<{ file: BackupFile; counts: Record<string, number> }> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('Database not connected');

  const userCollection = User.collection.collectionName;
  const infos = await db.listCollections({ type: 'collection' }, { nameOnly: true }).toArray();
  const names = infos
    .map((c) => c.name)
    .filter((n) => !n.startsWith('system.') && !EXCLUDED_COLLECTIONS.has(n))
    .sort();

  const collections: Record<string, unknown[]> = {};
  const counts: Record<string, number> = {};
  for (const name of names) {
    const projection = name === userCollection ? Object.fromEntries(EXCLUDED_USER_FIELDS.map((f) => [f, 0])) : {};
    const docs = await db.collection(name).find({}, { projection }).toArray();
    collections[name] = docs;
    counts[name] = docs.length;
  }

  return {
    file: { format: BACKUP_FORMAT, version: BACKUP_VERSION, createdAt: new Date().toISOString(), collections },
    counts,
  };
}

/** Relaxed EJSON → gzip: ObjectIds / Dates stay tagged (`{"$oid":…}`, `{"$date":…}`), numbers stay plain JSON numbers. */
export function encodeBackup(file: BackupFile): Buffer {
  const json = mongoose.mongo.BSON.EJSON.stringify(file, { relaxed: true });
  return gzipSync(Buffer.from(json, 'utf8'));
}
