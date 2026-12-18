/**
 * One-time v17.5 step (R80 AC1, design §40.1, owner decision 2026-12-18).
 * Gives every active or disabled account without `joinedAt` (approved before v13.4 kept the date) its **created
 * date** as the join date (owner 2026-12-18), so "the earliest-joined member becomes owner" has a date for everyone.
 * No change for salaries: `joinMonthOf` (R17 AC6) already used the created date when `joinedAt` was missing.
 * Pending accounts are left alone (they get the date on approval). Run once, after the v17.5 server deploy.
 *
 *   npm run migrate:v17-5              (dry run — lists the accounts it would change)
 *   npm run migrate:v17-5 -- --apply   (writes)
 *
 * Database = MONGODB_URI (+ MONGODB_DB_NAME override), exactly like the server. Idempotent: a second run changes 0.
 */
import mongoose from 'mongoose';
import { env } from '../config/env';

/** Only for an account that somehow has no `createdAt` either: 2026-12-01 00:00 in India (UTC+5:30). */
const FALLBACK = new Date('2026-12-01T00:00:00+05:30');
const NO_DATE = { status: { $in: ['active', 'disabled'] }, $or: [{ joinedAt: null }, { joinedAt: { $exists: false } }] };

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== '--apply');
  if (unknown.length) throw new Error(`Unknown argument: ${unknown[0]}`);
  const apply = args.includes('--apply');

  await mongoose.connect(env.MONGODB_URI, {
    serverSelectionTimeoutMS: 10_000,
    ...(env.MONGODB_DB_NAME ? { dbName: env.MONGODB_DB_NAME } : {}),
  });
  const db = mongoose.connection;
  const users = db.collection('users');
  console.log(`Database: ${db.name}   Mode: ${apply ? 'APPLY (writes!)' : 'dry run (no changes)'}\n`);

  // Names + status only: no mobile numbers in the console.
  const rows = await users.find(NO_DATE, { projection: { name: 1, status: 1, role: 1, createdAt: 1 } }).toArray();
  const joinDate = (row: (typeof rows)[number]) => (row['createdAt'] instanceof Date ? row['createdAt'] : FALLBACK);
  for (const row of rows) {
    console.log(`  ${row['name']} (${row['status']}, ${row['role']}) → joined ${joinDate(row).toISOString().slice(0, 10)}`);
  }
  console.log(`Accounts without a join date: ${rows.length}`);

  if (!apply) {
    console.log('\nDry run finished — nothing was changed. Re-run with --apply to set them.');
    return;
  }
  let modifiedCount = 0;
  for (const row of rows) {
    // The filter again: a second run (or an approval in between) never overwrites a date that is already there.
    const r = await users.updateOne({ _id: row._id, ...NO_DATE }, { $set: { joinedAt: joinDate(row) } });
    modifiedCount += r.modifiedCount;
  }
  const left = await users.countDocuments(NO_DATE);
  console.log(`Updated: ${modifiedCount}   Left: ${left}`);
  if (left) throw new Error('Verification failed — some accounts still have no join date (safe to re-run)');
  console.log('✔ Migration complete.');
}

main()
  .catch((err: unknown) => {
    console.error('❌', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
