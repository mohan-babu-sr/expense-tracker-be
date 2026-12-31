import { Router } from 'express';
import mongoose from 'mongoose';
import { env } from '../config/env';
import { requireAuth, requireMember } from '../middleware/auth';
import { adminRouter } from './admin.routes';
import { authRouter, meRouter } from './auth.routes';
import { backupRouter } from './backup.routes';
import { groupRouter } from './group.routes';
import { notificationRouter } from './notification.routes';
import { budgetRouter } from './budget.routes';
import { cardRouter } from './card.routes';
import { changeRouter } from './change.routes';
import { categoryRouter } from './category.routes';
import { dashboardRouter } from './dashboard.routes';
import { expenseRouter } from './expense.routes';
import { labelRouter } from './label.routes';
import { planRouter, regularItemRouter, savingsRouter } from './plan.routes';
import { pushRouter } from './push.routes';
import { upcomingRouter } from './upcoming.routes';
import { webauthnRouter } from './webauthn.routes';

export const apiRouter = Router();

/**
 * GET /api/health — the uptime monitor's check (v17.8 R83 AC4, design §43.4; every 5 minutes, also keeps the free
 * server awake). `db` comes from mongoose's readyState (1 = connected) — no database query. Not connected → 503, so
 * the monitor tells the owner when the app OR its database is down.
 */
apiRouter.get('/health', (_req, res) => {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({ status: 'down', db: 'disconnected' });
    return;
  }
  res.json({ status: 'ok', db: 'connected' });
});

/**
 * Test only (v17.8 design §43.7): GET /api/test/boom throws, so QA can check the error alert. Mounted only with
 * QA_HOOKS=1 (set only by tools/qa), never in production, and only on a database whose name ends in `_dev`.
 * `?db=1` (v18.4, R91 AC1): the driver's error for a database that doesn't answer.
 * `?tag=` (letters only) goes into the message, so each test run is a new error (the hourly dedupe would hide it).
 */
if (env.NODE_ENV !== 'production' && process.env.QA_HOOKS === '1' && (env.MONGODB_DB_NAME ?? '').endsWith('_dev')) {
  apiRouter.get('/test/boom', (req) => {
    const tag = typeof req.query['tag'] === 'string' ? req.query['tag'].replace(/[^a-z]/gi, '').slice(0, 20) : '';
    if (req.query['db'] === '1') throw new mongoose.mongo.MongoNetworkTimeoutError(`No answer ${tag}`);
    throw new Error(`Boom from the test route ${tag}`.trim());
  });
}

apiRouter.use('/auth', authRouter);
apiRouter.use('/me', meRouter);
apiRouter.use('/webauthn', webauthnRouter); // passkeys (R26) — own guards inside
apiRouter.use('/backup', backupRouter); // weekly Google Drive backup (R29) — backup key, no session
apiRouter.use('/push', pushRouter); // notifications (R28) — public key + cron-protected daily run
apiRouter.use('/admin', adminRouter); // own guards inside (admin only, password change first)

/**
 * Everything below is group data (R13 AC8): signed in (401) AND an active member (403), and the
 * controllers scope every query with req.groupId. Applied here, once, so no route can forget it.
 */
const memberOnly = [requireAuth, requireMember];
apiRouter.use('/groups', memberOnly, groupRouter);
apiRouter.use('/categories', memberOnly, categoryRouter);
apiRouter.use('/labels', memberOnly, labelRouter); // v22.0 (R114)
apiRouter.use('/expenses', memberOnly, expenseRouter);
apiRouter.use('/cards', memberOnly, cardRouter); // v26.0 (R122): bills are the card owner's only
apiRouter.use('/budgets', memberOnly, budgetRouter);
apiRouter.use('/dashboard', memberOnly, dashboardRouter);
apiRouter.use('/changes', memberOnly, changeRouter); // v19.6 (R104): who changed what
apiRouter.use('/upcoming', memberOnly, upcomingRouter);
apiRouter.use('/plan', memberOnly, planRouter);
apiRouter.use('/regular-items', memberOnly, regularItemRouter);
apiRouter.use('/savings', memberOnly, savingsRouter);
apiRouter.use('/notifications', memberOnly, notificationRouter); // v17.9 (R84): the bell — own rows only
