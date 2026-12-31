/**
 * Loads a full backup (R29 AC7, design §17.2) — the file the Google Apps Script saves to Drive — into a NEW
 * database on the same Atlas cluster.
 *
 *   npm run db:restore -- --file ./expense-tracker-backup-2026-12-20.json.gz.enc --to expense_tracker_restore_20261220
 *
 * Since v17.3 backups are encrypted (`.json.gz.enc`, R78 AC6, design §38.7): the script needs BACKUP_ENCRYPTION_KEY
 * (server/.env or the shell). Older plain `.json.gz` files still restore without it. Both encrypted layouts are read
 * (layout 1 up to v17.7, layout 2 = streamed, v17.8+, design §43.1).
 *
 * Check a file without touching any database (opens it, prints what it holds — v17.8, also used by QA):
 *
 *   npm run db:restore -- --file ./expense-tracker-backup-2026-12-27.json.gz.enc --check
 *
 * Safety: the target must end in `_restore_YYYYMMDD` and must not exist yet, so the live database can never be
 * written by this script (same idea as `db:copy`). To go live with it, point MONGODB_DB_NAME at it (README).
 *
 * Backups have no PIN hashes (R29 AC2). Restored users get a random, unusable hash so sign-in fails normally
 * ("wrong PIN") until the admin resets each member's PIN; their lock counters / session versions start fresh.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import mongoose from 'mongoose';
import { DB_NAME_PATTERN, env } from '../config/env';
// Importing the models registers them, so their indexes (unique, TTL…) can be built on the new database.
import '../models/admin.model';
import '../models/budget.model';
import '../models/card.model';
import '../models/category.model';
import '../models/change.model';
import '../models/email-code.model';
import '../models/expense.model';
import '../models/extra-income.model';
import '../models/feedback.model';
import '../models/group.model';
import '../models/job-run.model';
import '../models/label.model';
import '../models/limit-month.model';
import '../models/mail-log.model';
import '../models/month-note.model';
import '../models/notification.model';
import '../models/passkey.model';
import '../models/push-log.model';
import '../models/push-subscription.model';
import '../models/regular-entry.model';
import '../models/regular-item.model';
import '../models/salary.model';
import '../models/savings-goal.model';
import '../models/transfer.model';
import '../models/upcoming.model';
import { User } from '../models/user.model';
import '../models/webauthn-challenge.model';
import '../models/withdrawal.model';
import { BACKUP_FORMAT, type BackupFile, backupKeyFromHex, decryptBackup, isEncryptedBackup } from '../services/backup';
import { hashSecret } from '../services/secret';

const BATCH_SIZE = 1000;
const RESTORE_TARGET = /_restore_\d{8}$/;

function readArg(name: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const value = i >= 0 ? process.argv[i + 1] : undefined;
  if (!value || value.startsWith('--')) throw new Error(`Missing --${name} <value>`);
  return value;
}

function readBackup(file: string): BackupFile {
  let raw: Buffer = readFileSync(file);
  if (isEncryptedBackup(raw)) {
    if (!env.BACKUP_ENCRYPTION_KEY) {
      throw new Error('This backup is encrypted: set BACKUP_ENCRYPTION_KEY (the 64-character key kept by the owner)');
    }
    raw = decryptBackup(raw, backupKeyFromHex(env.BACKUP_ENCRYPTION_KEY));
  }
  const text = gunzipSync(raw).toString('utf8');
  const data = mongoose.mongo.BSON.EJSON.parse(text, { relaxed: true }) as BackupFile;
  if (data?.format !== BACKUP_FORMAT || typeof data.collections !== 'object') {
    throw new Error(`"${file}" is not an Expense Tracker backup`);
  }
  if (data.version !== 1) throw new Error(`Unsupported backup version ${String(data.version)}`);
  return data;
}

async function main(): Promise<void> {
  const file = readArg('file');
  if (process.argv.includes('--check')) {
    const backup = readBackup(file);
    console.log(`Backup from ${backup.createdAt}: ${Object.keys(backup.collections).length} collections`);
    for (const [name, docs] of Object.entries(backup.collections)) console.log(`  ${name}: ${docs.length} documents`);
    console.log('The file opens and reads correctly. Nothing was written.');
    return;
  }
  const toName = readArg('to');
  if (!DB_NAME_PATTERN.test(toName)) throw new Error(`Invalid database name "${toName}"`);
  if (!RESTORE_TARGET.test(toName)) {
    throw new Error(`Refusing target "${toName}": it must end in _restore_YYYYMMDD (protects the live DB)`);
  }

  const backup = readBackup(file);
  console.log(`Backup from ${backup.createdAt}: ${Object.keys(backup.collections).length} collections`);

  // autoCreate/autoIndex off: otherwise Mongoose creates every model's collection on connect, and the
  // "must not exist yet" check below would always fail (found in T104).
  await mongoose.connect(env.MONGODB_URI, {
    dbName: toName,
    serverSelectionTimeoutMS: 10_000,
    autoCreate: false,
    autoIndex: false,
  });
  const db = mongoose.connection.db;
  if (!db) throw new Error('Database not connected');
  const existing = await db.listCollections({}, { nameOnly: true }).toArray();
  if (existing.length > 0) throw new Error(`Database "${toName}" already exists — pick another date suffix`);

  // Indexes first (unique constraints apply while inserting; the TTL index keeps purging deleted expenses).
  for (const name of mongoose.modelNames()) await mongoose.model(name).createIndexes();

  // Higher than any number a session from before can carry, so none of those works again (v18.2, R89 AC7).
  const tokenVersion = Math.floor(Date.now() / 1000);
  const unusablePin = await hashSecret(randomBytes(32).toString('hex'));
  const userCollection = User.collection.collectionName;
  let ok = true;
  for (const [name, docs] of Object.entries(backup.collections)) {
    const rows = (docs as Record<string, unknown>[]).map((d) =>
      name === userCollection ? { ...d, pinHash: unusablePin, failedAttempts: 0, lockedUntil: null, tokenVersion } : d,
    );
    const collection = db.collection(name);
    // Counted while writing, not afterwards: MongoDB may already have cleared rows past their date, e.g. expenses deleted more
    // than 30 days ago (v18.4, R91 AC7).
    let count = 0;
    for (let i = 0; i < rows.length; i += BATCH_SIZE) count += (await collection.insertMany(rows.slice(i, i + BATCH_SIZE))).insertedCount;
    if (rows.length === 0) await db.createCollection(name).catch(() => undefined); // keep empty collections too
    const match = count === rows.length;
    ok &&= match;
    console.log(`  ${match ? '✔' : '✖'} ${name}: ${count}/${rows.length} documents`);
  }
  if (!ok) throw new Error('Some collections did not restore completely');
  console.log(`Done. Next (only if going live with it): README → "Restoring from a backup".`);
}

main()
  .catch((err: unknown) => {
    console.error('❌', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect()); // a no-op after --check (never connected)
