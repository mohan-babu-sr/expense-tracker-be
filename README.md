# Expense Tracker — Server

The REST API for the Expense Tracker. Built with **Node + Express 5 (TypeScript)**, **Mongoose** and **MongoDB Atlas**.
Requests are validated with Zod. Sessions are cookie-based (JWT). Passkeys use SimpleWebAuthn and phone notifications use Web Push.

- Live: <https://expense-tracker-be-y6cu.onrender.com/api/health>. The browser reaches it through the Vercel site's `/api` rewrite.
- Client: the Angular app in `../client` (repo `expense-tracker-claude-fe`).

## Getting started

Requires Node 20+ and a MongoDB Atlas cluster.

```bash
npm install
cp .env.example .env       # then fill in the values (see below)
npm run dev                # http://localhost:3000 — check http://localhost:3000/api/health
```

When the server starts for the first time, it creates an `admin` account. Its password is `ADMIN_INITIAL_PASSWORD` (default `admin`), and it must be changed at the first sign-in.

## Environment variables (`.env`)

`src/config/env.ts` validates the environment at start-up. A missing or bad value stops the server with a clear message.
Keep `.env` private and never commit it. Use **different** secrets locally and on Render.

| Variable | Required | Notes |
| --- | --- | --- |
| `MONGODB_URI` | yes | Atlas connection string (`mongodb+srv://...`) |
| `MONGODB_DB_NAME` | no | Overrides the DB in the URI. Use `expense_tracker_dev` locally. Leave unset on Render (live DB). |
| `PORT` | no | Default `3000` |
| `NODE_ENV` | no | `development` (default) or `production`. Production turns on Secure cookies and the strict checks below. |
| `JWT_SECRET` | yes | At least 32 characters. Signs the session cookies. |
| `ADMIN_INITIAL_PASSWORD` | no | First admin password (default `admin`) |
| `WEBAUTHN_RP_ID`, `WEBAUTHN_ORIGINS` | production | Passkeys. RP ID = the site domain the browser shows. ORIGINS = comma-separated page origins. Local defaults: `localhost` and `http://localhost:4200`. |
| `WEBAUTHN_RP_NAME` | no | Default `Expense Tracker` |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | production | Web Push key pair from `npx web-push generate-vapid-keys`. If they are unset in development, push is turned off. |
| `VAPID_SUBJECT` | no | `https://` or `mailto:` URL (default: the live site) |
| `PUSH_CRON_KEY` | production | At least 32 characters. Protects `POST /api/push/daily` (sent as the `X-Cron-Key` header). |
| `BACKUP_KEY` | no | At least 32 characters. Protects `GET /api/backup/*` (sent as the `X-Backup-Key` header). If it is unset, those endpoints answer 404. |

To generate a secret: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`

> Check `MONGODB_DB_NAME` before you run anything that writes data. If `.env` points at the live database, local testing changes real data.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Dev server with reload (`tsx watch`) |
| `npm run build` | Compiles TypeScript into `dist/` |
| `npm start` | Runs the compiled server (`node dist/index.js`) |
| `npm run db:copy -- --from expense_tracker --to expense_tracker_dev` | Copies a database. The target must end in `_dev` (it is replaced) or `_backup_YYYYMMDD` (it must not exist yet). |
| `npm run db:restore -- --file <backup.json.gz> --to expense_tracker_restore_YYYYMMDD` | Restores a Drive backup into a **new** database. Restored members must have their PIN reset by the admin. Add `--check` instead of `--to` to only open the file and list what it holds (no database touched). |
| `npm run migrate:v2` / `migrate:v3` / `migrate:v4` | One-time data migrations from earlier versions. Each one does a dry run unless you add `-- --apply`. |

On Windows PowerShell, call `npm.cmd run <script> -- --flags`. Plain `npm` can drop the flags after `--`.

To go live with a restored database, set `MONGODB_DB_NAME` on Render to the restored database name and redeploy.

## API overview

Everything is under `/api`. Group data needs a signed-in, active group member. Every query is scoped to the caller's group.

| Path | Purpose |
| --- | --- |
| `GET /health` | Status and DB connection (also used by the keep-awake ping) |
| `/auth` | Register, sign in (member and admin), sign out (this device or all devices), current user |
| `/me` | Change PIN, salary unlock (PIN or passkey), notification settings, push subscriptions (and test push) |
| `/webauthn` | Passkey registration, passkey list and passkey sign-in |
| `/admin` | Admin only: users (approve, disable, PIN reset, remove passkeys), groups |
| `/groups` | Current group, approve or reject pending members |
| `/categories` | Default and custom categories |
| `/expenses` | CRUD with filters, CSV export, merchant suggestions, add-form hints |
| `/budgets` | Category budgets and per-person limits |
| `/dashboard` | Summary, charts, calendar, coming up, month recap |
| `/upcoming` | Planned expenses |
| `/plan`, `/regular-items`, `/savings` | Salary, regular expenses, extra income, savings goal and withdrawals |
| `/push` | VAPID public key and the cron-protected daily run |
| `/backup` | Monthly full backup and family sheet for the Google Apps Script (`../tools/google-backup`) |

## Project structure

```
src/
  index.ts        Start-up: connect to MongoDB, seed, listen
  app.ts          Express app: middleware, /api router, error handling
  config/         env.ts (validated env), db.ts
  routes/         One router per area, mounted in routes/index.ts
  controllers/    Request handlers
  services/       Business logic (plan, savings, budgets, push, backup, sessions, CSV, ...)
  models/         Mongoose schemas
  validators/     Zod request schemas
  middleware/     auth, validate, backup key, async handler, 404, error handler
  scripts/        db:copy, db:restore, migrations
```

## Deployment (Render)

The contents of this folder are the root of the `expense-tracker-be` repo, deployed as a Render web service.

- Build command: `npm install --include=dev && npm run build`. `NODE_ENV=production` would otherwise skip the devDependencies that TypeScript needs.
- Start command: `npm start`
- Env: everything required for production above, plus `TZ=Asia/Kolkata`. Date logic uses the server's local day.
- Cron jobs (cron-job.org):
  - ping `GET /api/health` every 10 minutes to keep the free instance awake
  - call `POST /api/push/daily` with `X-Cron-Key` for the daily notifications
