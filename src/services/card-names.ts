import { Types } from 'mongoose';
import { Card, type CardColour, type ICard } from '../models/card.model';
import type { IExpense } from '../models/expense.model';
import { User } from '../models/user.model';
import { HttpError } from '../middleware/error-handler';
import { shadeOf } from './card-colours';
import { activeIn } from './members';

/*
 * Who sees what of a card (v26.0, R122 AC3, design §81.4). This file is the only place that decides it, for the list, one expense,
 * the export and "Which card?".
 */

/** On an expense. The owner of the card: its name. The payer: whose card it was. Everyone else gets nothing and reads "Card". */
export interface CardOnExpense {
  id: string;
  /** Mine: its name; else null. */
  name: string | null;
  /** Somebody else's: their name ("Ravi's card"); else null. */
  owner: string | null;
  last4: string;
  colour: CardColour | null;
  /** v26.2 (R128). */
  shade: string | null;
  /** Can still be chosen for this expense's payer. */
  removed: boolean;
}

type CardRow = Pick<ICard, 'ownerId' | 'name' | 'last4' | 'colour' | 'shade' | 'removedAt'> & { _id: Types.ObjectId };
type Paid = Pick<IExpense, 'cardId' | 'userId'>;

/** For these expenses, as `viewer` may see them. */
export async function cardFor(viewer: Types.ObjectId, expenses: readonly Paid[]): Promise<(e: Paid) => CardOnExpense | null> {
  const ids = [...new Set(expenses.flatMap((e) => (e.cardId ? [String(e.cardId)] : [])))];
  if (!ids.length) return () => null;
  const cards = await Card.find({ _id: { $in: ids } }, 'ownerId name last4 colour shade removedAt').lean<CardRow[]>();
  const owners = await User.find({ _id: { $in: cards.map((c) => c.ownerId) } }, 'name').lean<{ _id: Types.ObjectId; name: string }[]>();
  const byId = new Map(cards.map((c) => [String(c._id), c]));
  const nameOf = new Map(owners.map((u) => [String(u._id), u.name]));
  return (e) => {
    const card = e.cardId && byId.get(String(e.cardId));
    if (!card) return null;
    const base = { id: String(card._id), last4: card.last4, removed: !!card.removedAt };
    if (card.ownerId.equals(viewer)) return { ...base, name: card.name, owner: null, colour: card.colour, shade: shadeOf(card) };
    if (e.userId.equals(viewer)) return { ...base, name: null, owner: nameOf.get(String(card.ownerId)) ?? 'Former member', colour: null, shade: null };
    return null;
  };
}

/** Cards of others I may pay with: owner's name and last 4, nothing else. */
export async function sharedCards(groupId: Types.ObjectId, me: Types.ObjectId): Promise<{ id: string; owner: string; last4: string }[]> {
  const cards = await Card.find({ groupId, ownerId: { $ne: me }, shared: true, removedAt: null }, 'ownerId last4').sort({ createdAt: 1 }).lean<CardRow[]>();
  if (!cards.length) return [];
  const owners = await User.find({ _id: { $in: cards.map((c) => c.ownerId) }, ...activeIn(groupId) }, 'name').lean<{ _id: Types.ObjectId; name: string }[]>();
  const nameOf = new Map(owners.map((u) => [String(u._id), u.name]));
  return cards.flatMap((c) => {
    const owner = nameOf.get(String(c.ownerId));
    return owner ? [{ id: String(c._id), owner, last4: c.last4 }] : [];
  });
}

/** Expenses as an answer sends them: with `card`, when the viewer may know which one (null for everyone else). */
export async function withCards<T extends Paid & { toJSON(): unknown }>(viewer: Types.ObjectId, docs: readonly T[]): Promise<Record<string, unknown>[]> {
  const cardOf = await cardFor(viewer, docs);
  return docs.map((d) => ({ ...(d.toJSON() as Record<string, unknown>), card: cardOf(d) }));
}

/** "Everyday card •• 4821" / "Ravi's card •• 1190" for the Excel files; '' when the viewer may not know. */
export const cardText = (card: CardOnExpense | null): string => (card ? `${card.name ?? `${card.owner}'s card`} •• ${card.last4}` : '');

/** Which of these cards `me` may pay with now: my own and shared ones, not removed. */
export async function usableCards(groupId: Types.ObjectId, me: Types.ObjectId, ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const cards = await Card.find({ _id: { $in: ids }, groupId, removedAt: null, $or: [{ ownerId: me }, { shared: true }] }, '_id').lean();
  return new Set(cards.map((c) => String(c._id)));
}

export const CARD_NOT_USABLE = "This card can't be used. Choose another";

/**
 * The card to store on an expense. `wanted`: undefined = an app from before v26.0, so the card stays; null = another card. An editor who
 * may not see the card there (the group's owner on a former member's expense) sends null without knowing: it stays too.
 */
export async function cardToStore(
  me: Types.ObjectId,
  groupId: Types.ObjectId,
  wanted: string | null | undefined,
  method: string | null | undefined,
  existing?: Paid,
): Promise<Types.ObjectId | undefined> {
  if (method !== 'Card') return undefined;
  const now = existing?.cardId;
  if (wanted === undefined || (now && wanted === String(now))) return now;
  if (wanted === null) return now && !(await cardFor(me, [existing]))(existing) ? now : undefined;
  if (!(await usableCards(groupId, me, [wanted])).size) throw new HttpError(400, 'Validation failed', { cardId: CARD_NOT_USABLE });
  return new Types.ObjectId(wanted);
}

/** The filter for one card (R122 AC7): mine = everything on it; somebody else's = only what I paid. */
export async function cardFilter(me: Types.ObjectId, groupId: Types.ObjectId, id: string): Promise<Record<string, unknown>> {
  const cardId = new Types.ObjectId(id);
  return (await Card.exists({ _id: cardId, groupId, ownerId: me })) ? { cardId } : { $and: [{ cardId }, { userId: me }] };
}
