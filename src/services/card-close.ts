import type { Types } from 'mongoose';
import { Card, CardBill, CardPayment, type ICard } from '../models/card.model';
import { User, type UserDoc } from '../models/user.model';
import { activeIn } from './members';
import { sendToUser } from './push';

/* A card goes: removed by its owner, or its owner leaves the group (v26.0, R122 AC16–AC19, design §81.8). */

type Why = 'removed' | 'left' | 'taken-out';

/** Everyone who could pay with it hears that it is closed: never an amount, nor the name its owner gave it. */
async function tellUsers(owner: Pick<UserDoc, '_id' | 'name'>, groupId: Types.ObjectId, cards: Pick<ICard, 'last4'>[], why: Why): Promise<void> {
  if (!cards.length) return;
  const others = await User.find({ ...activeIn(groupId), _id: { $ne: owner._id } }, '_id').lean();
  const many = cards.length > 1;
  const digits = cards.map((c) => `•••• ${c.last4}`).join(' and ');
  const closed = `${many ? 'cards are' : 'card is'} ${why === 'taken-out' ? '' : 'paid and '}closed`;
  await Promise.all(
    others.map((u) =>
      sendToUser(u._id, {
        kind: 'card',
        title: `${owner.name}'s ${closed}`,
        body: `${why === 'removed' ? 'You' : `${owner.name} left the group, so you`} can't pay with ${digits} any more. Your old expenses stay.`,
        url: '/cards',
        always: true,
        tag: `card-closed-${String(owner._id)}`,
      }),
    ),
  );
}

/** After the answer: a message that can't be sent never fails the save. */
export function tellClosed(owner: UserDoc, card: ICard): void {
  if (!card.shared) return;
  void tellUsers(owner, card.groupId, [card], 'removed').catch((err) => console.error('Card message failed:', (err as Error).message));
}

/**
 * Their cards in a group they are leaving. The cards stay, closed, so expenses paid with them keep whose card it was. Their bills and
 * payments go: nobody could open them any more. Safe to run twice.
 */
export async function closeCardsOf(user: UserDoc, groupId: Types.ObjectId, why: Exclude<Why, 'removed'>): Promise<void> {
  const cards = await Card.find({ groupId, ownerId: user._id }).lean();
  if (!cards.length) return;
  const cardId = { $in: cards.map((c) => c._id) };
  await Card.updateMany({ _id: cardId, removedAt: null }, { $set: { removedAt: new Date() } });
  await Promise.all([CardBill.deleteMany({ cardId }), CardPayment.deleteMany({ cardId })]);
  await tellUsers(user, groupId, cards.filter((c) => c.shared && !c.removedAt), why).catch((err) => console.error('Card message failed:', (err as Error).message));
}

/** The account goes: its cards everywhere, also those closed in earlier groups. Expenses paid with them then say "Card". */
export async function deleteCardsOf(userId: Types.ObjectId): Promise<void> {
  const cardId = { $in: (await Card.find({ ownerId: userId }, '_id').lean()).map((c) => c._id) };
  await Promise.all([CardBill.deleteMany({ cardId }), CardPayment.deleteMany({ cardId })]);
  await Card.deleteMany({ ownerId: userId });
}
