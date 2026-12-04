import type { Types } from 'mongoose';
import { HttpError } from '../middleware/error-handler';
import { Category } from '../models/category.model';
import { Expense } from '../models/expense.model';
import { User } from '../models/user.model';
import { escapeRegex } from './filter-builder';

/** Same spender within this window counts as a duplicate (an accidental second entry, R30 AC1). */
export const SAME_SPENDER_WINDOW_MS = 10 * 60 * 1000;

interface NewExpenseFields {
  groupId: Types.ObjectId;
  amount: number;
  categoryId: string;
  date: Date;
  merchant?: string;
  userId: string;
}

/**
 * Possible-duplicate check before ADDING an expense (R30, design §18.5). Not used for edits or Undo.
 *
 * A match = an active expense of the group on the same date with the same amount, and
 * - with a merchant: the same merchant (case and surrounding spaces ignored); without one: the same category;
 * - spent by ANOTHER member (two people recording one shared bill), or by the same member within the last
 *   10 minutes (an accidental second entry). My own ₹20 teas hours apart are not duplicates.
 *
 * Throws 409 `POSSIBLE_DUPLICATE` with the newest match, so the client can ask "Add anyway?".
 */
export async function assertNotDuplicate(fields: NewExpenseFields): Promise<void> {
  const merchant = fields.merchant?.trim();
  const match = await Expense.findOne({
    groupId: fields.groupId,
    deletedAt: null,
    date: fields.date,
    amount: fields.amount,
    ...(merchant ? { merchant: new RegExp(`^\\s*${escapeRegex(merchant)}\\s*$`, 'i') } : { categoryId: fields.categoryId }),
    $or: [
      { userId: { $ne: fields.userId } },
      { userId: fields.userId, createdAt: { $gte: new Date(Date.now() - SAME_SPENDER_WINDOW_MS) } },
    ],
  })
    .sort({ createdAt: -1 })
    .lean();
  if (!match) return;

  const [user, category] = await Promise.all([
    User.findById(match.userId, 'name').lean<{ name: string }>(),
    Category.findById(match.categoryId, 'name').lean<{ name: string }>(),
  ]);
  const userName = user?.name ?? 'Someone';
  throw new HttpError(409, `${userName} already added this expense`, undefined, {
    code: 'POSSIBLE_DUPLICATE',
    match: {
      userName,
      amount: match.amount,
      merchant: match.merchant ?? null,
      categoryName: category?.name ?? null,
      createdAt: (match as { createdAt?: Date }).createdAt?.toISOString() ?? null,
    },
  });
}
