import { Types } from 'mongoose';
import { groupSettingsOf } from './group-settings';

/*
 * R42 / R43 AC1 (v12, design §21.2): ONE place decides which expenses count in totals.
 * Every total (dashboard, list totals, budgets, plan / savings, recap, sheet) spreads `countedOnly(...)` into its
 * `$match`; lists of expenses themselves are NOT filtered — not-counted expenses are still shown.
 */

/** The two R42 / R43 fields as the API sends them (GET /auth/me, GET /groups/current). */
export const notCountedFieldsOf = (group: { notCountedCategoryId?: Types.ObjectId | null; excludeNotCounted?: boolean }) => ({
  notCountedCategoryId: group.notCountedCategoryId ? String(group.notCountedCategoryId) : null,
  excludeNotCounted: group.excludeNotCounted !== false,
});

/** The category to leave out of totals, or null (none set, or the owner turned R43 AC1 off). */
export async function excludedCategoryOf(groupId: Types.ObjectId): Promise<Types.ObjectId | null> {
  const group = await groupSettingsOf(groupId);
  if (!group || group.excludeNotCounted === false) return null; // missing field on an old doc = on (the default)
  return group.notCountedCategoryId ?? null;
}

/** `$match` fragment for counted expenses only: `{}` when nothing is excluded. */
export const countedOnly = (excluded: Types.ObjectId | null) => (excluded ? { categoryId: { $ne: excluded } } : {});

/** Filter for a group's counted expenses from `from` up to, but not including, `to` (v18.6, R93 AC4). */
export const countedIn = (groupId: Types.ObjectId, from: Date, to: Date, excluded: Types.ObjectId | null) => ({
  groupId,
  deletedAt: null,
  date: { $gte: from, $lt: to },
  ...countedOnly(excluded),
});

/**
 * `$match` fragment for ONLY the not-counted expenses. With nothing excluded it must match nothing
 * (a fresh ObjectId belongs to no category), so "not counted" totals are 0.
 */
export const notCountedOnly = (excluded: Types.ObjectId | null) => ({ categoryId: excluded ?? new Types.ObjectId() });
