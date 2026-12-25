import type { Server } from 'node:http';
import mongoose from 'mongoose';
import { env } from './config/env'; // first import: loads & validates .env
import { connectDb } from './config/db';
import { createApp } from './app';
import { alert } from './services/alerts';
import { seedAdmin } from './services/seed';
import { dailyRun } from './controllers/push.controller';

/**
 * Makes the database indexes match the schemas exactly (design §8.4): creates missing indexes and DROPS
 * old ones — e.g. v1's unique `nameLower_1` on categories, which would stop two groups both having "Food".
 */
async function syncIndexes(): Promise<void> {
  const dropped = await mongoose.syncIndexes();
  for (const [model, names] of Object.entries(dropped)) {
    if (Array.isArray(names) && names.length) console.log(`Indexes: dropped old ${model} indexes ${names.join(', ')}`);
  }
}

/*
 * v17.8 (R83 AC5, design §43.4): crashes reach the owner too.
 * - A promise nobody awaited that fails: alerted and logged; the server keeps running (one bad background task
 *   shouldn't take every user offline — before, Node stopped the process).
 * - An uncaught exception: the monitor hook only watches (Node still stops the process, and Render restarts it), so
 *   the email may not get out before the exit; the log and the uptime monitor still show it.
 */
process.on('unhandledRejection', (reason) => void alert('Server crash', reason, 'background task'));
process.on('uncaughtExceptionMonitor', (err) => void alert('Server crash', err, 'uncaught exception'));

/** How long a stop waits for work in progress; hosts usually end the process by force after 30 s. */
const STOP_WAIT_MS = 10_000;

/**
 * v19.2 (R100 AC7, design §59.1): the host sends SIGTERM before a deploy or restart. No new requests; the running ones and the
 * daily run get up to 10 s (then 1 s more for the notifications sent after an answer), so nothing is cut off half-way.
 */
async function stop(server: Server): Promise<void> {
  console.log('Stopping: finishing the running requests');
  const closed = new Promise<void>((done) => server.close(() => done()));
  server.closeIdleConnections();
  await Promise.race([Promise.all([closed, dailyRun()]), new Promise((r) => setTimeout(r, STOP_WAIT_MS))]);
  await new Promise((r) => setTimeout(r, 1000));
  await mongoose.disconnect().catch(() => undefined);
  process.exit(0);
}

// Start-up order (design §3, §8): env → connect DB → seed admin → listen → sync indexes (v18.7, R94 AC6: the first
// answer doesn't wait for them; a failure alerts the owner, the server keeps running and the next start tries again).
// (Default categories are now seeded per group when a group is created — R13 AC10.)
async function main(): Promise<void> {
  await connectDb(env.MONGODB_URI, env.MONGODB_DB_NAME, env.NODE_ENV === 'production');
  await seedAdmin(env.ADMIN_INITIAL_PASSWORD, env.NODE_ENV === 'production');
  if (env.BACKUP_KEY && !env.BACKUP_ENCRYPTION_KEY) {
    console.warn('⚠️  BACKUP_KEY is set but BACKUP_ENCRYPTION_KEY is not — full backups answer 503 (design §38.7)');
  }

  const app = createApp();
  // Express 5 calls this callback ALSO when listening fails, with the error — without the check it printed
  // "listening" even when Windows refused the port (EACCES: port inside a Hyper-V/WSL reserved range).
  const server = app.listen(env.PORT, (err?: Error) => {
    if (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const hint =
        code === 'EACCES'
          ? ' — Windows may have reserved this port (see `netsh interface ipv4 show excludedportrange protocol=tcp`). Use another PORT in server/.env (and client/proxy.conf.json), or restart the "winnat" service as admin.'
          : code === 'EADDRINUSE'
            ? ' — another program is already using this port.'
            : '';
      console.error(`❌ Cannot listen on port ${env.PORT}: ${err.message}${hint}`);
      process.exit(1);
    }
    console.log(`API listening on http://localhost:${env.PORT}/api`);
    syncIndexes().catch((e) => void alert('Database indexes not updated', e, 'start-up'));
  });
  process.once('SIGTERM', () => void stop(server));
}

main().catch((err: unknown) => {
  console.error('❌ Failed to start server:', err instanceof Error ? err.message : err);
  process.exit(1);
});
