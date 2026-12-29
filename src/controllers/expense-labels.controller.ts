import type { Request, Response } from 'express';
import { Types } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { Expense, type IExpense } from '../models/expense.model';
import { LABELS_PER_EXPENSE } from '../models/label.model';
import type { ChangeLine } from '../models/change.model';
import { logExpenses } from '../services/changes';
import { assertLabels, labelNames, labelsInUse } from '../services/labels';
import { tripAlertsAfterResponse } from '../services/trip-alerts';
import type { ExpenseLabelsBody } from '../validators/label.schema';

type ExpenseDoc = IExpense & { _id: Types.ObjectId };

/** One expense: the line "Labels" with before and after. Many: which labels were put on or taken off. */
async function logLabels(req: Request, changed: { doc: ExpenseDoc; after: ExpenseDoc; add: string[]; remove: string[] }[]): Promise<void> {
  if (!changed.length) return;
  const owners = [...new Set(changed.map(({ doc }) => String(doc.userId)))];
  const about = owners.length === 1 && owners[0] !== req.user!.id ? changed[0]!.doc.userId : undefined;
  let lines: ChangeLine[];
  if (changed.length === 1) {
    const { doc, after } = changed[0]!;
    const namesOf = await labelNames([doc, after]);
    lines = [{ key: 'labels', was: namesOf(doc) ?? null, now: namesOf(after) ?? null }];
  } else {
    const all = (key: 'add' | 'remove') => ({ labelIds: [...new Set(changed.flatMap((c) => c[key]))].map((id) => new Types.ObjectId(id)) });
    const [added, removed] = [all('add'), all('remove')];
    const namesOf = await labelNames([added, removed]);
    const text = [namesOf(added) && `${namesOf(added)} added`, namesOf(removed) && `${namesOf(removed)} taken off`].filter(Boolean).join(', ');
    lines = [{ key: 'labels', now: text }];
  }
  await logExpenses(req, 'changed', changed.map((c) => c.after), lines, about);
}

/**
 * POST /api/expenses/labels — puts labels on up to 100 expenses or takes them off (R114 AC7, AC16, design §73.3). Any member, any
 * expense of the group: labels are the one thing that isn't protected by R23. Answers the calls that undo it.
 */
export async function labelExpenses(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const body = req.body as ExpenseLabelsBody;
  const items = body.items ?? body.ids!.map((id) => ({ id, add: body.add, remove: body.remove }));

  const docs = await Expense.find({ _id: { $in: items.map((i) => i.id) }, groupId, deletedAt: null }).lean<ExpenseDoc[]>();
  if (docs.length !== items.length) throw new HttpError(404, 'Some of these expenses are gone — refresh and try again');
  await assertLabels(groupId, [...new Set(items.flatMap((i) => [...i.add, ...i.remove]))], 'add');

  const used = await labelsInUse(groupId, docs.flatMap((d) => d.labelIds ?? []));
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  const changed = items.flatMap((item) => {
    const doc = byId.get(item.id)!;
    const before = (doc.labelIds ?? []).map(String);
    const add = [...new Set(item.add)].filter((id) => !before.includes(id));
    const remove = [...new Set(item.remove)].filter((id) => before.includes(id));
    if (!add.length && !remove.length) return [];
    const now = [...before.filter((id) => !remove.includes(id)), ...add];
    // Deleted labels that Undo may bring back don't count.
    if (add.length && now.filter((id) => used.has(id) || add.includes(id)).length > LABELS_PER_EXPENSE) {
      const message = `An expense can have at most ${LABELS_PER_EXPENSE} labels`;
      throw new HttpError(400, items.length === 1 ? message : `${message}, and some of these have ${LABELS_PER_EXPENSE} already`);
    }
    return [{ doc, after: { ...doc, labelIds: now.map((id) => new Types.ObjectId(id)) }, add, remove }];
  });

  if (changed.length) {
    await Expense.bulkWrite(
      changed.map(({ doc, after }) => ({
        updateOne: {
          filter: { _id: doc._id, groupId, deletedAt: null },
          update: after.labelIds.length ? { $set: { labelIds: after.labelIds } } : { $unset: { labelIds: '' } },
        },
      })),
      { ordered: true },
    );
    await logLabels(req, changed);
    tripAlertsAfterResponse(res, groupId, changed.map(({ add }) => ({ labelIds: add.map((id) => new Types.ObjectId(id)) }))); // AC12
  }
  res.json({ count: changed.length, undo: changed.map(({ doc, add, remove }) => ({ id: String(doc._id), add: remove, remove: add })) });
}
