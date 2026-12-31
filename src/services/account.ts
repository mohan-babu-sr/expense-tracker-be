import type { Types } from 'mongoose';
import { Budget } from '../models/budget.model';
import { Card, CardBill, CardPayment } from '../models/card.model';
import { Category } from '../models/category.model';
import { Change } from '../models/change.model';
import { EmailCode } from '../models/email-code.model';
import { Expense } from '../models/expense.model';
import { Feedback } from '../models/feedback.model';
import { ExtraIncome } from '../models/extra-income.model';
import { Group } from '../models/group.model';
import { Label } from '../models/label.model';
import { LimitMonth } from '../models/limit-month.model';
import { MonthNote } from '../models/month-note.model';
import { Notification } from '../models/notification.model';
import { Passkey } from '../models/passkey.model';
import { RegularEntry } from '../models/regular-entry.model';
import { RegularItem } from '../models/regular-item.model';
import { Salary } from '../models/salary.model';
import { SavingsGoal } from '../models/savings-goal.model';
import { Upcoming } from '../models/upcoming.model';
import { Transfer } from '../models/transfer.model';
import { User, type GroupExit, type UserDoc } from '../models/user.model';
import { WebauthnChallenge } from '../models/webauthn-challenge.model';
import { Withdrawal } from '../models/withdrawal.model';
import { EARLIEST_JOINED, ensureOwner } from './owner';
import { groupNameOf, tellJoinAnswer } from './join-answer';
import { removeSubscriptionsOf } from './push';
import { closeCardsOf, deleteCardsOf } from './card-close';
import { keepLimitOf } from './limits';
import { activeIn } from './members';

/*
 * v17.5 — Your account (R80 AC1, AC3; design §40.1–§40.2). ONE rule for what deleting an account does, used by the
 * preview (what the sheet promises) and by the delete itself, so the two can never disagree.
 * Every step is safe to repeat: if the server stops half-way, the next attempt finishes the job.
 */

/**
 * What leaving the group will do — the same for deleting the account (GET /me/delete-preview) and for leaving
 * (GET /me/leave-preview, v17.6 R81 AC5): both take the user out of their group in the same way.
 */
export interface GroupExitPlan {
  /** No other active member: the whole group goes with the account. */
  lastMember: boolean;
  groupName: string;
  /** An owner with other active members: the one who takes over (joined earliest). */
  nextOwner: { id: string; name: string } | null;
  /** Only when `lastMember`: people waiting to join, who are turned away. */
  pendingCount: number;
}

/** Internal: the plan plus the documents the delete acts on. */
interface PlanDetail extends GroupExitPlan {
  nextOwnerDoc: UserDoc | null;
}

async function planFor(user: UserDoc): Promise<PlanDetail> {
  const groupId = user.groupId;
  // v17.6 (R81 AC7): no group yet → only the account goes.
  if (!groupId) return { lastMember: false, groupName: '', nextOwner: null, pendingCount: 0, nextOwnerDoc: null };
  const [group, others] = await Promise.all([
    Group.findById(groupId, 'name'),
    User.find({ ...activeIn(groupId), _id: { $ne: user._id } }).sort(EARLIEST_JOINED),
  ]);
  const lastMember = others.length === 0;
  // The one owner rule (services/owner.ts, R81 AC6): an owner hands over to the earliest-joined active member —
  // unless another owner is still there (groups with two owners from earlier data keep the other one).
  const nextOwnerDoc =
    user.role === 'owner' && !lastMember && !others.some((o) => o.role === 'owner') ? others[0]! : null;
  return {
    lastMember,
    groupName: group?.name ?? '',
    nextOwner: nextOwnerDoc && { id: nextOwnerDoc.id as string, name: nextOwnerDoc.name },
    pendingCount: lastMember ? await User.countDocuments({ groupId, status: 'pending' }) : 0,
    nextOwnerDoc,
  };
}

/** The preview the Delete account and Leave group sheets show (R80 AC1, R81 AC5). */
export async function groupExitPlan(user: UserDoc): Promise<GroupExitPlan> {
  const { lastMember, groupName, nextOwner, pendingCount } = await planFor(user);
  return { lastMember, groupName, nextOwner, pendingCount };
}

/** Every collection whose documents carry the group's id (the group document itself is deleted last). */
const GROUP_DATA = [
  Budget,
  Card,
  CardBill,
  CardPayment,
  Category,
  Change,
  Expense,
  ExtraIncome,
  Label,
  LimitMonth,
  MonthNote,
  RegularEntry,
  RegularItem,
  Salary,
  SavingsGoal,
  Transfer,
  Upcoming,
  Withdrawal,
] as const;

/**
 * The last member leaves: everything of the group goes (R80 AC1). People waiting to join are turned away like a
 * reject (v18.2, R89 AC1: whoever was in a group before keeps their account), and disabled accounts of the group go too
 * (owner 2026-12-18). The last member themself (active) is removed
 * by the caller.
 */
export async function deleteGroupData(groupId: Types.ObjectId): Promise<void> {
  const leftBehind = await User.find({ groupId, status: { $in: ['pending', 'disabled'] } });
  for (const u of leftBehind) {
    if (u.status === 'pending') await rejectRequest(u);
    else await removeAccount(u);
  }
  // The raw collection: one call shape for every model (no hooks on these deletes).
  for (const model of GROUP_DATA) await model.collection.deleteMany({ groupId });
  await Group.deleteOne({ _id: groupId });
}

/**
 * After someone is gone: nobody active left → the group goes too (v18.4, R91 AC8). Two last members leaving at the same moment
 * each still saw the other one; whoever finishes last closes the group. Safe to run twice.
 */
async function closeIfEmpty(groupId: Types.ObjectId): Promise<void> {
  if (!(await User.exists({ ...activeIn(groupId) }))) await deleteGroupData(groupId);
}

/**
 * Removes one account and what belongs only to it (design §40.1 step 3–4; also a rejected or cancelled join
 * request, §40.2). Shared things stay — expenses, salaries, income, withdrawals, regular entries, savings and
 * shared notes — and their names resolve to "Former member" (R80 AC2). Its sessions stop working at once:
 * requireAuth finds no account.
 */
export async function removeAccount(user: UserDoc): Promise<void> {
  const userId = user._id;
  await Promise.all([
    MonthNote.deleteMany({ ownerId: userId }), // private notes only (shared ones have ownerId null)
    Passkey.deleteMany({ userId }),
    Feedback.deleteMany({ userId }), // v17.7 (R82 AC8): their feedback goes with the account
    Notification.deleteMany({ userId }), // v17.9 (R84 AC9): their Notifications list goes too
    removeSubscriptionsOf(userId),
    deleteCardsOf(userId), // v26.0 (R122)
    WebauthnChallenge.deleteMany({ userId }),
    EmailCode.deleteMany(user.email ? { $or: [{ userId }, { email: user.email }] } : { userId }),
    Group.updateMany({ createdBy: userId }, { $set: { createdBy: null } }),
  ]);
  await User.deleteOne({ _id: userId });
}

/**
 * Deletes a member's account (R80 AC1): the group if they are the last active member, then their own things and the
 * account, then the next owner if needed (v17.6, design §41.2).
 */
export async function deleteMyAccount(user: UserDoc, how: 'left' | 'taken-out' = 'left'): Promise<void> {
  const plan = await planFor(user);
  if (plan.lastMember && user.groupId) await deleteGroupData(user.groupId);
  else {
    await keepLimitOf(user); // v19.6 (R104 AC5)
    if (user.groupId) await closeCardsOf(user, user.groupId, how); // v26.0 (R122 AC18)
  }
  await removeAccount(user);
  // v17.6 (R81 AC6): the same pick as the preview's nextOwner, plus "You're now the owner" on their devices.
  // After the account is gone, so a stop half-way is finished by the next ensureOwner call (approve, admin…).
  if (!plan.lastMember && user.groupId) {
    await ensureOwner(user.groupId, 'deleted', user.name);
    await closeIfEmpty(user.groupId);
  }
}

/**
 * Takes a person out of their group, keeping the account (v17.6 R81 AC4–AC5, design §41.4): they leave
 * (`'left'`) or the owner removes them (`'removed'`). Each step is safe to repeat.
 * Kept on purpose (R81 AC8): their expenses, salaries, income, withdrawals and regular entries stay in the group
 * under their name, locked (the expense controller sees they are no longer an active member of that group).
 * No `tokenVersion` bump: they stay signed in, and requireMember answers 403 NO_GROUP to group requests.
 */
export async function leaveGroup(user: UserDoc, reason: GroupExit['reason']): Promise<void> {
  const groupId = user.groupId;
  if (!groupId) return;
  const plan = await planFor(user);
  if (plan.lastMember) {
    await deleteGroupData(groupId); // the whole group goes, people waiting are turned away (R80 AC1)
  } else {
    await keepLimitOf(user); // v19.6 (R104 AC5)
    await closeCardsOf(user, groupId, reason === 'left' ? 'left' : 'taken-out'); // v26.0 (R122 AC16, AC19)
    await MonthNote.deleteMany({ groupId, ownerId: user._id }); // private notes only, as an admin move (R13 AC8)
  }
  // v17.9 (R84 AC9, design §44.1): their Notifications list points into the old group — it goes.
  await Notification.deleteMany({ userId: user._id });
  user.groupId = null;
  user.role = 'member';
  user.joinedAt = null;
  user.monthlyLimit = null;
  user.groupExit = { groupName: plan.groupName || 'your group', reason, at: new Date() };
  await user.save();
  // Only an owner who leaves changes anything (a removed person is never the only owner).
  if (!plan.lastMember) {
    await ensureOwner(groupId, 'left', user.name);
    await closeIfEmpty(groupId);
  }
}

/**
 * A join request ends without an approve — Cancel request or a reject (v17.6 R81 AC7, design §41.5). Someone who was
 * in a group before (`groupExit` set) goes back to "no group yet", account kept and `groupExit` kept so the page
 * still says why; a brand-new account is deleted as before (R80 AC3). Returns true when the account was kept.
 */
export async function withdrawRequest(user: UserDoc): Promise<boolean> {
  if (!user.groupExit) {
    await removeAccount(user);
    return false;
  }
  user.groupId = null;
  user.status = 'active';
  user.role = 'member';
  user.joinedAt = null;
  await user.save();
  return true;
}

/** A member, the admin or a closing group turns the request down: `withdrawRequest`, and the person hears of it (R91 AC2). */
export async function rejectRequest(user: UserDoc): Promise<void> {
  const [email, groupName] = [user.email, await groupNameOf(user)];
  const kept = await withdrawRequest(user);
  tellJoinAnswer(email, groupName, 'declined', kept);
}

/**
 * Approves a join request (R13 AC2), only if the person is still waiting for THIS group: they may have changed the request a
 * moment ago (v18.2, R89 AC9). Returns false when there is nothing to approve any more.
 */
export async function approveRequest(userId: Types.ObjectId, groupId: Types.ObjectId | null): Promise<boolean> {
  if (!groupId) return false;
  const user = await User.findOneAndUpdate(
    { _id: userId, groupId, status: 'pending' },
    { $set: { status: 'active', joinedAt: new Date(), groupExit: null } }, // R17 AC6: salaries expected from this month
  );
  if (!user) return false;
  await ensureOwner(groupId, 'none'); // v17.6 (design §41.2): a group with no owner left gets one
  tellJoinAnswer(user.email, await groupNameOf({ groupId }), 'approved');
  return true;
}
