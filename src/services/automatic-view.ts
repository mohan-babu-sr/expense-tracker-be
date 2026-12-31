import type { HydratedDocument, Types } from 'mongoose';
import type { PaymentMethod } from '../models/expense.model';
import { Upcoming, type IUpcoming } from '../models/upcoming.model';
import { User } from '../models/user.model';
import { cardFor, type CardOnExpense } from './card-names';
import { toIsoDate, todayIso } from './date-utils';
import { isSalaryMissing } from './plan';

const DAY_MS = 86_400_000;

/** A payment added by itself can be undone until the end of the next day, India time (v26.2, R126 AC7). */
export const undoEndsAt = (doneAt: Date): Date => new Date(Date.parse(`${todayIso(doneAt)}T00:00:00+05:30`) + 2 * DAY_MS);

export interface AutoView {
  auto: { userId: string; userName: string; method: PaymentMethod | null; card: CardOnExpense | null } | null;
  /** Undone: by hand this time. */
  autoPaused?: true;
  /** Not added, and why. `name` = whose salary. */
  autoWait?: { why: 'salary' | 'similar'; name?: string; amount?: number };
  byItself?: true;
  undoUntil?: Date;
  /** Of a done one: when the next one is due. */
  nextDue?: string;
  /** For its payer, who may change it. */
  expenseId?: string;
}

/** What `viewer` sees of the automatic part of these payments (design §83.3). */
export async function autoViews(viewer: Types.ObjectId, items: readonly HydratedDocument<IUpcoming>[]): Promise<Map<string, AutoView>> {
  const autos = items.filter((i) => i.auto && i.autoPayer);
  const paid = (i: IUpcoming) => ({ cardId: i.autoCardId, userId: i.autoPayer! });
  const nextIds = items.flatMap((i) => (i.byItself && i.nextId ? [i.nextId] : []));
  const [users, cardOf, nexts] = await Promise.all([
    User.find({ _id: { $in: autos.map((i) => i.autoPayer) } }, { name: 1 }).lean(),
    cardFor(viewer, autos.map(paid)),
    nextIds.length ? Upcoming.find({ _id: { $in: nextIds }, deletedAt: null }, { dueDate: 1 }).lean() : [],
  ]);
  const nameOf = new Map(users.map((u) => [String(u._id), u.name]));
  const nextDue = new Map(nexts.map((n) => [String(n._id), toIsoDate(n.dueDate)]));
  const views = new Map<string, AutoView>();
  for (const i of items) {
    const name = nameOf.get(String(i.autoPayer)) ?? 'Former member';
    const view: AutoView = { auto: i.auto && i.autoPayer ? { userId: String(i.autoPayer), userName: name, method: i.autoMethod ?? null, card: cardOf(paid(i)) } : null };
    if (view.auto && !i.doneAt) {
      if (i.autoPaused) view.autoPaused = true;
      // The salary may have been entered since this morning.
      else if (i.autoWait?.why === 'similar') view.autoWait = { why: 'similar', amount: i.autoWait.amount };
      else if (i.autoWait && (await isSalaryMissing(i.groupId, String(i.autoPayer), toIsoDate(i.dueDate).slice(0, 7)))) view.autoWait = { why: 'salary', name };
    }
    if (i.byItself && i.doneAt) {
      view.byItself = true;
      view.undoUntil = undoEndsAt(i.doneAt);
      const next = i.nextId && nextDue.get(String(i.nextId));
      if (next) view.nextDue = next;
      if (i.expenseId && i.autoPayer?.equals(viewer)) view.expenseId = String(i.expenseId);
    }
    views.set(i.id as string, view);
  }
  return views;
}

/** Payments as an answer sends them. */
export async function withAuto(viewer: Types.ObjectId, items: readonly HydratedDocument<IUpcoming>[]): Promise<Record<string, unknown>[]> {
  const views = await autoViews(viewer, items);
  return items.map((i) => ({ ...(i.toJSON() as unknown as Record<string, unknown>), ...views.get(i.id as string) }));
}
