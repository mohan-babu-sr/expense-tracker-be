# Expense Tracker — Server

The REST API of the Expense Tracker. Built with **Node + Express 5 (TypeScript)**, **Mongoose 9** and **MongoDB Atlas**.
Zod checks every request. Sessions are signed cookies (JWT). Passkeys use SimpleWebAuthn, phone notifications Web Push, and emails Brevo.

- Live: <https://expense-tracker-be-y6cu.onrender.com/api/health>. Browsers reach it through the Vercel site's `/api` rewrite.
- Client: the Angular app in the `expense-tracker-claude-fe` repo.
- Version: `src/config/version.ts`, shown in error alerts. Keep it equal to the client's.

## Getting started

Requires Node 24 (`nvm use 24.24.0`) and a MongoDB Atlas cluster. Render reads the version from `engines` in `package.json`; a `NODE_VERSION`
variable in Render's Environment would win over it. On Node older than 20.19 the server doesn't start (`web-push` 4 is an ES module).

```bash
npm install
cp .env.example .env       # then fill in the values (see below)
npm run dev                # check http://localhost:3000/api/health
```

The first start creates the `admin` account. Its password is `ADMIN_INITIAL_PASSWORD` (default `admin`) and must be changed at the first sign-in. With `NODE_ENV=production` the server
doesn't start with the default: set your own. Then choose another name than `admin` in the app: Settings › Password and admin name. If you forget it, look in
the `admins` collection.

> **Check `MONGODB_DB_NAME` before you start.** If `.env` points at the live database, local testing changes real data.

## Environment variables (`.env`)

`src/config/env.ts` checks them at start-up; a missing or wrong value stops the server with a clear message.
Never commit `.env`, and use **different** secrets locally and on Render. `.env.example` explains each value.

| Variable | Required | Notes |
| --- | --- | --- |
| `MONGODB_URI` | yes | Atlas connection string (`mongodb+srv://...`) |
| `MONGODB_DB_NAME` | no | Replaces the database named in the URI. Locally `expense_tracker_dev`; not set on Render (live database). |
| `PORT` | no | Default `3000` |
| `NODE_ENV` | production | `development` (default) or `production`, which turns on Secure cookies and requires the values marked "production" below. On Render anything else stops the start |
| `JWT_SECRET` | yes | At least 32 characters. Signs the session cookies. |
| `ADMIN_INITIAL_PASSWORD` | no | First admin password (default `admin`, refused in production while there is no admin) |
| `WEBAUTHN_RP_ID`, `WEBAUTHN_ORIGINS` | production | Passkeys: the site's domain, and its full address(es) separated by commas. Local default: `localhost`, `http://localhost:4200`. |
| `WEBAUTHN_RP_NAME` | no | Default `Expense Tracker` |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | production | Phone notifications: `npx web-push generate-vapid-keys`. Not set locally → notifications are off. |
| `VAPID_SUBJECT` | no | `https://` or `mailto:` address (default: the live site) |
| `PUSH_CRON_KEY` | production | At least 32 characters. Protects `POST /api/push/daily` (`X-Cron-Key` header). |
| `BREVO_API_KEY`, `MAIL_FROM_EMAIL` | production | Email codes. The sender must be verified in Brevo. Not set locally → codes are printed in the console. |
| `MAIL_FROM_NAME`, `MAIL_DAILY_LIMIT` | no | Defaults: `Expense Tracker`, `250` emails a day (at most 40% for sign-up codes) |
| `ALERT_EMAIL` | no | Gets server error alerts, at most 5 a day. Not set → errors are only logged. |
| `BACKUP_KEY` | no | At least 32 characters. Protects `/api/backup/*` (`X-Backup-Key` header). Not set → those addresses answer 404. |
| `BACKUP_ENCRYPTION_KEY` | with `BACKUP_KEY` | 64 hex characters. Encrypts the full backup; without it the full backup answers 503. **Keep a copy in a password manager: no backup can be opened without it.** |

`PUSH_DRY_RUN`, `PUSH_OUTBOX_FILE`, `MAIL_DRY_RUN`, `MAIL_OUTBOX_FILE` and `QA_HOOKS` are for the automated tests only.

A key of 64 hex characters: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Development server with reload |
| `npm run build` | Compiles TypeScript into `dist/` |
| `npm start` | Runs the compiled server |
| `npm run db:copy -- --from expense_tracker --to expense_tracker_dev` | Copies a database. The target must end in `_dev` (it is **replaced**) or in `_backup_YYYYMMDD` (must not exist yet). |
| `npm run db:restore -- --file <backup.json.gz.enc> --check` | Opens a backup and lists what it holds. Touches no database. |
| `npm run db:restore -- --file <backup.json.gz.enc> --to expense_tracker_restore_YYYYMMDD` | Restores a backup into a **new** database |

On Windows PowerShell, write `npm.cmd run <script> -- --flags`; plain `npm` can drop what follows `--`.

**After a restore:** set `MONGODB_DB_NAME` on Render to the new database, change `JWT_SECRET`, sign in as `admin` with the first
password, reset every member's PIN, and delete again whoever deleted their account after the backup was made.

There are no unit tests here on purpose. The API tests and the lint setup are kept in the main project folder, `tools/qa` and `tools/lint`,
which are not part of this repo.

## API overview

Every address starts with `/api`. Group data needs a signed-in, approved member, and every query is limited to that member's group.

| Address | Purpose |
| --- | --- |
| `GET /health` | 200, or 503 when the database isn't connected |
| `/auth` | Create an account (email code), sign in with PIN or email code, forgot PIN, admin sign-in, sign out (here or everywhere), who am I |
| `/webauthn` | Add a passkey, sign in with one |
| `/me` | Own account: name, PIN, email, passkeys, notification devices and choices, consent, export, feedback, join, create or leave a group, delete |
| `/groups` | The group, join requests, settings; owner: name, invite code, make owner, remove a member |
| `/categories` | Categories; deleting a used one moves its expenses (owner) |
| `/expenses` | Add, change, delete, restore; filters, many at once, Excel export, suggestions |
| `/upcoming` | Payments to come: mark done, undo, restore |
| `/budgets` | Category budgets and limits per month (only the owner changes them), transfers between members |
| `/changes` | Who changed what in the group; read only |
| `/dashboard` | Home: summary, `/insights`, `/running`, `/recap` |
| `/plan`, `/regular-items`, `/savings` | Salaries, regular payments, month notes, extra income, withdrawals, goal |
| `/notifications` | The bell's list, own rows only |
| `/admin` | Admin only: users, groups, feedback, activity, password |
| `/push` | Public key; `POST /push/daily` (cron key) |
| `/backup` | Full backup, family sheet, report (backup key) |

Errors look like `{ message, errors?, code? }`. Sign-in, email, export and similar addresses have request limits (429).

## Project structure

```
src/
  index.ts        Start-up: environment → database → admin account → listen → indexes
  app.ts          Express app: headers, body parsing, /api, error handling
  config/         env.ts (checked environment), db.ts, version.ts
  routes/         Addresses, limits and who may call; group data is protected in one place (index.ts)
  validators/     Zod schema for each request
  controllers/    Read the request, run the action, send the answer
  services/       Rules used in more than one place: plan, savings, budgets, reminders, push, mail, backup, ...
  models/         Mongoose schemas and indexes
  middleware/     Sign-in checks, rate limits, validation, backup key, error handler
  scripts/        db:copy, db:restore
```

- **Indexes:** right after start-up the database's indexes are made equal to the schemas; one removed from a schema is dropped. If this fails, you get an alert and the server keeps running.
- **Shared rules:** use `countedIn` (expenses that count), `activeIn` (active members), `openIn` (open payments) and `makeLimiter` instead of writing them again.
- **Group settings** are read once per request (`services/group-settings.ts`). Call `forgetGroupSettings()` after changing one.
- **Dates** are calendar days in India time, whatever the host's time zone.

## Deployment (Render)

This folder is the root of the `expense-tracker-be` repo, deployed as a Render web service. Deploy the server before the client.

- Build: `npm install --include=dev && npm run build` (with `NODE_ENV=production`, npm would otherwise skip TypeScript)
- Start: `npm start`
- Environment: everything marked "production" above, plus the backup keys and `ALERT_EMAIL`

These call the API on a schedule:

| Service | When | Address |
| --- | --- | --- |
| UptimeRobot | every 5 minutes | `GET /api/health`: keeps the free server awake and reports outages |
| cron-job.org | daily, 09:00 India time | `POST /api/push/daily` with `X-Cron-Key`: reminders and month recap |
| Google Apps Script | Sunday, about 06:00 | `/api/backup/*` with `X-Backup-Key`: encrypted backup and family sheet into Google Drive |
