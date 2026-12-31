import type { Types } from 'mongoose';
import { SavingsGoal, type GoalStage, type ISavingsGoal } from '../models/savings-goal.model';
import type { UserDoc } from '../models/user.model';
import { User } from '../models/user.model';
import { todayIso } from './date-utils';
import { activeIn } from './members';
import { round2 } from './money';
import { getSavings, type Savings } from './savings';

/*
 * Savings goals (v26.2, R127, design §83.4). The group shares its savings out itself: a goal holds what was put in, and what is left over
 * is "not in a goal yet" (`pot`). The pot is never stored, so an old expense or a salary changes only the pot, never a goal.
 */

export interface GoalView {
  id: string;
  name: string;
  target: number;
  targetMonth: string | null;
  /** Money in this goal. */
  saved: number;
  lastAdd: number | null;
  /** The animation I haven't seen yet. */
  cheer: 'half' | 'full' | null;
  finishedOn: string | null;
  updatedBy: { id: string; name: string } | null;
  updatedAt: string;
}

export interface Goals {
  /** Oldest first. */
  open: GoalView[];
  /** Newest first. */
  finished: GoalView[];
  /** Not in a goal yet; below 0 = the goals hold more than was saved. */
  pot: number;
}

export type GoalRow = Omit<ISavingsGoal, 'put'> & { _id: Types.ObjectId; put: number; saved: number };

export const stageOf = (saved: number, target: number): GoalStage => (saved >= target ? 100 : saved >= target / 2 ? 50 : 0);

/** What a goal's withdrawals took. */
export const takenFrom = (savings: Pick<Savings, 'withdrawals'>, goalId: unknown): number =>
  round2(savings.withdrawals.reduce((sum, w) => (w.goalId === String(goalId) ? sum + w.amount : sum), 0));

/** The goals with the money in each. One from before v26.2 gets the savings there are, at most its target (AC7). */
export async function goalRows(groupId: Types.ObjectId, savings: Savings): Promise<{ rows: GoalRow[]; pot: number }> {
  const read = () => SavingsGoal.find({ groupId }).sort({ createdAt: 1, _id: 1 }).lean();
  let docs = await read();
  const savedIn = (d: (typeof docs)[number]) => (d.finishedAt ? 0 : round2((d.put ?? 0) - takenFrom(savings, d._id)));
  const total = () => round2(docs.reduce((sum, d) => sum + savedIn(d), 0));
  if (docs.some((d) => d.put === undefined)) {
    for (const d of docs.filter((x) => x.put === undefined)) {
      const put = round2(Math.min(Math.max(savings.overall - total(), 0), d.target));
      // Only the first of two readers writes it. No animation: nobody did anything just now.
      await SavingsGoal.updateOne({ _id: d._id, put: { $exists: false } }, { $set: { put, stage: stageOf(put, d.target) } }, { timestamps: false });
      d.put = put;
    }
    docs = await read();
  }
  return { rows: docs.map((d) => ({ ...d, put: d.put ?? 0, saved: savedIn(d) })), pot: round2(savings.overall - total()) };
}

export async function goalsOf(groupId: Types.ObjectId, savings: Savings, me?: Types.ObjectId): Promise<Goals> {
  const { rows, pot } = await goalRows(groupId, savings);
  const names = new Map((await User.find({ _id: { $in: rows.map((r) => r.updatedBy) } }, { name: 1 }).lean<Pick<UserDoc, '_id' | 'name'>[]>()).map((u) => [String(u._id), u.name]));
  const views = rows.map((r): GoalView => {
    // Shown only while it is still true: the money may have been taken out again since.
    const reached = stageOf(r.saved, r.target);
    const mine = !!me && !!r.cheer?.for.some((id) => String(id) === String(me)) && !r.finishedAt && reached >= (r.cheer.kind === 'full' ? 100 : 50);
    const by = names.get(String(r.updatedBy));
    return {
      id: String(r._id),
      name: r.name,
      target: r.target,
      targetMonth: r.targetMonth ?? null,
      saved: r.saved,
      lastAdd: r.lastAdd ?? null,
      cheer: mine ? r.cheer!.kind : null,
      finishedOn: r.finishedAt ? todayIso(r.finishedAt) : null,
      updatedBy: by ? { id: String(r.updatedBy), name: by } : null,
      updatedAt: r.updatedAt.toISOString(),
    };
  });
  return {
    open: views.filter((v) => !v.finishedOn),
    finished: views.filter((v) => v.finishedOn).sort((a, b) => b.finishedOn!.localeCompare(a.finishedOn!)),
    pot,
  };
}

/** The one to talk about when there is room for one: the first that still needs money. */
export const mainGoal = (goals: Goals): GoalView | null => goals.open.find((g) => g.saved < g.target) ?? goals.open[0] ?? null;

/** Fields to save when a goal holds `saved` now: half or full reached for the first time is celebrated by everybody (AC8). */
export async function reached(goal: { groupId: Types.ObjectId; stage: GoalStage }, saved: number, target: number): Promise<Partial<Pick<ISavingsGoal, 'stage' | 'cheer'>>> {
  const stage = stageOf(saved, target);
  if (stage <= goal.stage) return {};
  const members = await User.find(activeIn(goal.groupId), { _id: 1 }).lean();
  return { stage, cheer: { kind: stage === 100 ? 'full' : 'half', for: members.map((m) => m._id) } };
}

export async function goalsNow(groupId: Types.ObjectId): Promise<Goals> {
  return goalsOf(groupId, await getSavings(groupId));
}
