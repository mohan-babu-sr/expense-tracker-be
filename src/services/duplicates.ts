import type { Types } from 'mongoose';
import { HttpError } from '../middleware/error-handler';
import { Category } from '../models/category.model';
import { Expense, fullPrice } from '../models/expense.model';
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

/** What the client shows about a possible duplicate (R30 AC2): "Priya added ₹1,200 · Swiggy today at 10:42". */
export interface DuplicateMatchInfo {
  userName: string;
  amount: number;
  merchant: string | null;
  categoryName: string | null;
  createdAt: string | null;
}

/**
 * Possible-duplicate check before ADDING an expense (R30, design §18.5). Not used for edits or Undo.
 *
 * A match = an active expense of the group on the same date with the same amount, and
 * - with a merchant: the same merchant (case and surrounding spaces ignored); without one: the same category;
 * - spent by ANOTHER member (two people recording one shared bill), or by the same member within the last
 *   10 minutes (an accidental second entry). My own ₹20 teas hours apart are not duplicates.
 *
 * Returns the newest match, or null. v14.2: split from assertNotDuplicate so Add several (R55) can list every row.
 */
export async function findDuplicate(fields: NewExpenseFields): Promise<DuplicateMatchInfo | null> {
  const merchant = fields.merchant?.trim();
  const match = await Expense.findOne({
    groupId: fields.groupId,
    deletedAt: null,
    date: fields.date,
    // v26.0 (R123): full prices, so an expense with a refund is still the same bill.
    $expr: { $eq: [{ $round: [{ $add: ['$amount', { $ifNull: ['$refund.amount', 0] }] }, 2] }, fields.amount] },
    ...(merchant ? { merchant: new RegExp(`^\\s*${escapeRegex(merchant)}\\s*$`, 'i') } : { categoryId: fields.categoryId }),
    $or: [
      { userId: { $ne: fields.userId } },
      { userId: fields.userId, createdAt: { $gte: new Date(Date.now() - SAME_SPENDER_WINDOW_MS) } },
    ],
  })
    .sort({ createdAt: -1 })
    .lean();
  if (!match) return null;

  const [user, category] = await Promise.all([
    User.findById(match.userId, 'name').lean<{ name: string }>(),
    Category.findById(match.categoryId, 'name').lean<{ name: string }>(),
  ]);
  return {
    userName: user?.name ?? 'Someone',
    amount: fullPrice(match),
    merchant: match.merchant ?? null,
    categoryName: category?.name ?? null,
    createdAt: (match as { createdAt?: Date }).createdAt?.toISOString() ?? null,
  };
}

/** Throws 409 `POSSIBLE_DUPLICATE` with the newest match, so the client can ask "Add anyway?". */
export async function assertNotDuplicate(fields: NewExpenseFields): Promise<void> {
  const match = await findDuplicate(fields);
  if (!match) return;
  throw new HttpError(409, `${match.userName} already added this expense`, undefined, {
    code: 'POSSIBLE_DUPLICATE',
    match,
  });
}
