import type { Request, Response } from 'express';
import { Types, isValidObjectId } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { RegularEntry } from '../models/regular-entry.model';
import { RegularItem } from '../models/regular-item.model';
import { Salary } from '../models/salary.model';
import { User } from '../models/user.model';
import { changesOf, factsOf, logChange } from '../services/changes';
import { addMonths, currentMonth } from '../services/date-utils';
import { round2 } from '../services/money';
import { isPlanMonth, isSalaryExpected, monthLabel, monthPlan, planStartOf, toEntryView } from '../services/plan';
import type { PlanQuery, RegularEntryBody, SalaryBody, SalaryStatusQuery } from '../validators/plan.schema';
import { activeIn } from '../services/members';

/* Monthly plan — design §12.4. Every member may read and write (R17 AC2, R18 AC5); all queries group-scoped. */

/** GET /api/plan?month= → PlanMonth (R17–R19 AC1–AC3). */
export async function getPlan(req: Request, res: Response): Promise<void> {
  const month = (req.query as PlanQuery).month ?? currentMonth();
  res.json(await monthPlan(groupIdOf(req), month));
}

/**
 * GET /api/plan/salary-status?month=&userId= → { started, missing, previousAmount } (v13.3, ARCH-EXP-003).
 * The "salary first" check before Add (R17 AC3) — 2 small queries instead of the whole month plan. `missing` uses
 * the same rule as the server's gate (assertSalaryEntered). `previousAmount` (last month's salary, for "Same as last
 * month") is only ever sent for the caller's OWN salary (R22: no one else's amount without a PIN).
 */
export async function getSalaryStatus(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const { month = currentMonth(), userId } = req.query as SalaryStatusQuery;
  const me = String(req.user!._id);
  const who = userId ?? me;
  const started = isPlanMonth(await planStartOf(groupId), month);
  const [entered, expected, previous] = await Promise.all([
    started ? Salary.exists({ groupId, month, userId: who }) : null,
    started ? isSalaryExpected(groupId, who, month) : false, // R17 AC6 v13.4
    who === me ? Salary.findOne({ groupId, month: addMonths(month, -1), userId: who }, { amount: 1 }).lean() : null,
  ]);
  res.json({ started, missing: started && expected && !entered, previousAmount: previous?.amount ?? null });
}

/**
 * PUT /api/plan/salaries/:userId?month= — set one member's salary for a month (R17 AC1–AC2, AC5) → PlanMonth.
 * userId must be an ACTIVE member of the caller's group, else 404 (same rule as member limits) — or, for a
 * correction (R17 AC5 v13.4), a former member who already has a salary in this group and month.
 * Months before the plan start are refused: they are never counted, so a salary there would only confuse.
 */
export async function setSalary(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const userId = req.params.userId as string;
  const month = (req.query as PlanQuery).month ?? currentMonth();
  const { amount } = req.body as SalaryBody;

  const [member, existing] = isValidObjectId(userId)
    ? await Promise.all([
        User.exists({ _id: userId, ...activeIn(groupId) }),
        Salary.exists({ groupId, month, userId }),
      ])
    : [null, null];
  if (!member && !existing) throw new HttpError(404, 'Member not found');

  const start = await planStartOf(groupId);
  if (start === null || month < start) {
    const when = start ? `starts in ${monthLabel(start)}` : 'has not started yet';
    throw new HttpError(400, `The monthly plan ${when}`, { month: 'Before the plan start' });
  }

  // Upsert on the unique { groupId, month, userId } key: first save creates, later saves edit (R17 AC5).
  const before = await Salary.findOneAndUpdate(
    { groupId, month, userId },
    { amount: round2(amount), updatedBy: req.user!.id },
    { upsert: true, runValidators: true, returnDocument: 'before' },
  );
  // v19.6 (R104 AC10): that it changed, never the amount.
  if (before?.amount !== round2(amount)) {
    await logChange(req, { area: 'savings', thing: 'salary', action: before ? 'changed' : 'set', aboutId: new Types.ObjectId(userId), month, lines: [{ key: 'month', now: month }] });
  }
  res.json(await monthPlan(groupId, month));
}

/**
 * PUT /api/plan/regular-entries/:id — this month's amount (that month only) and/or the Paid tick (R18 AC3).
 * Paid keeps the first payer/time when ticked again; unticking clears both.
 */
export async function updateRegularEntry(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const id = req.params.id as string;
  const { amount, paid } = req.body as RegularEntryBody;

  const entry = isValidObjectId(id) ? await RegularEntry.findOne({ _id: id, groupId }) : null;
  if (!entry) throw new HttpError(404, 'Regular entry not found');

  const before = { amount: entry.amount, paid: !!entry.paidAt };
  if (amount !== undefined) entry.amount = round2(amount);
  if (paid === true && !entry.paidAt) {
    entry.paidAt = new Date();
    entry.paidBy = req.user!._id;
  } else if (paid === false) {
    // v26.2 (R126 AC12): unticked by hand stays unticked, the daily run has had its turn.
    if (entry.paidAt) entry.autoAt = new Date();
    entry.paidAt = null;
    entry.paidBy = null;
  }
  await entry.save();
  const row = { area: 'regular', thing: 'regularMonth', name: entry.name, month: entry.month } as const;
  await logChange(req, { ...row, action: 'changed', lines: changesOf({ amount: before.amount }, { amount: entry.amount }) });
  if (before.paid !== !!entry.paidAt) await logChange(req, { ...row, action: entry.paidAt ? 'paid' : 'unpaid', lines: factsOf({ amount: entry.amount, month: entry.month }) });

  const [item, payer] = await Promise.all([
    RegularItem.findById(entry.itemId, { every: 1, dueDay: 1, auto: 1, autoFrom: 1 }).lean(),
    entry.paidBy ? User.findById(entry.paidBy, { name: 1 }).lean() : null,
  ]);
  const payerName = new Map(payer ? [[payer._id.toString(), payer.name]] : []);
  res.json(toEntryView(entry, item, payerName));
}
