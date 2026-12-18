import type { Types } from 'mongoose';
import { Budget } from '../models/budget.model';
import { Category } from '../models/category.model';
import { EmailCode } from '../models/email-code.model';
import { Expense } from '../models/expense.model';
import { ExtraIncome } from '../models/extra-income.model';
import { Group } from '../models/group.model';
import { MonthNote } from '../models/month-note.model';
import { Passkey } from '../models/passkey.model';
import { RegularEntry } from '../models/regular-entry.model';
import { RegularItem } from '../models/regular-item.model';
import { Salary } from '../models/salary.model';
import { SavingsGoal } from '../models/savings-goal.model';
import { Upcoming } from '../models/upcoming.model';
import { User, type UserDoc } from '../models/user.model';
import { WebauthnChallenge } from '../models/webauthn-challenge.model';
import { Withdrawal } from '../models/withdrawal.model';
import { removeSubscriptionsOf } from './push';

/*
 * v17.5 — Your account (R80 AC1, AC3; design §40.1–§40.2). ONE rule for what deleting an account does, used by the
 * preview (what the sheet promises) and by the delete itself, so the two can never disagree.
 * Every step is safe to repeat: if the server stops half-way, the next attempt finishes the job.
 */

/** What deleting this user's account will do (GET /me/delete-preview). */
export interface DeletePlan {
  /** No other active member: the whole group goes with the account. */
  lastMember: boolean;
  groupName: string;
  /** An owner with other active members: the one who takes over (joined earliest). */
  nextOwner: { id: string; name: string } | null;
  /** Only when `lastMember`: people waiting to join, who are turned away. */
  pendingCount: number;
}

/** Internal: the plan plus the documents the delete acts on. */
interface PlanDetail extends DeletePlan {
  nextOwnerDoc: UserDoc | null;
}

/**
 * Earliest joined first. `joinedAt` was backfilled from `createdAt` for older accounts (migrate-v17-5, design §40.1);
 * a null left over sorts first in MongoDB (= joined earliest).
 */
const EARLIEST_JOINED = { joinedAt: 1, createdAt: 1, _id: 1 } as const;

async function planFor(user: UserDoc): Promise<PlanDetail> {
  const groupId = user.groupId;
  const [group, others] = await Promise.all([
    Group.findById(groupId, 'name'),
    User.find({ groupId, status: 'active', _id: { $ne: user._id } }).sort(EARLIEST_JOINED),
  ]);
  const lastMember = others.length === 0;
  // An owner always hands over to the earliest-joined active member (owner decision 2026-12-18, design §40.1).
  const nextOwnerDoc = user.role === 'owner' && !lastMember ? others[0]! : null;
  return {
    lastMember,
    groupName: group?.name ?? '',
    nextOwner: nextOwnerDoc && { id: nextOwnerDoc.id as string, name: nextOwnerDoc.name },
    pendingCount: lastMember ? await User.countDocuments({ groupId, status: 'pending' }) : 0,
    nextOwnerDoc,
  };
}

/** The preview the sheet shows (R80 AC1). */
export async function deletePlan(user: UserDoc): Promise<DeletePlan> {
  const { lastMember, groupName, nextOwner, pendingCount } = await planFor(user);
  return { lastMember, groupName, nextOwner, pendingCount };
}

/** Every collection whose documents carry the group's id (the group document itself is deleted last). */
const GROUP_DATA = [
  Budget,
  Category,
  Expense,
  ExtraIncome,
  MonthNote,
  RegularEntry,
  RegularItem,
  Salary,
  SavingsGoal,
  Upcoming,
  Withdrawal,
] as const;

/**
 * The last member leaves: everything of the group goes (R80 AC1). People waiting to join are turned away like a
 * reject, and disabled accounts of the group go too (owner 2026-12-18). The last member themself (active) is removed
 * by the caller.
 */
export async function deleteGroupData(groupId: Types.ObjectId): Promise<void> {
  const leftBehind = await User.find({ groupId, status: { $in: ['pending', 'disabled'] } });
  for (const u of leftBehind) await removeAccount(u);
  // The raw collection: one call shape for every model (no hooks on these deletes).
  for (const model of GROUP_DATA) await model.collection.deleteMany({ groupId });
  await Group.deleteOne({ _id: groupId });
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
    removeSubscriptionsOf(userId),
    WebauthnChallenge.deleteMany({ userId }),
    EmailCode.deleteMany(user.email ? { $or: [{ userId }, { email: user.email }] } : { userId }),
    Group.updateMany({ createdBy: userId }, { $set: { createdBy: null } }),
  ]);
  await User.deleteOne({ _id: userId });
}

/**
 * Deletes a member's account (R80 AC1), in the order of design §40.1: the group if they are the last active member,
 * else the next owner if needed, then their own things and the account.
 */
export async function deleteMyAccount(user: UserDoc): Promise<void> {
  const plan = await planFor(user);
  if (plan.lastMember) await deleteGroupData(user.groupId);
  else if (plan.nextOwnerDoc) await User.updateOne({ _id: plan.nextOwnerDoc._id }, { $set: { role: 'owner' } });
  await removeAccount(user);
}
