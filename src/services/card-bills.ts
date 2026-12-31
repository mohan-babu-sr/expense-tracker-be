import { Types } from 'mongoose';
import { shadeOf } from './card-colours';
import { Card, CardBill, CardPayment, type CardColour, type CardDoc, type ICard, type ICardBill, type ICardPayment } from '../models/card.model';
import { Expense, fullPrice, type IExpense } from '../models/expense.model';
import { closingAfter, firstAfter, nextDay } from './card-dates';
import { cardSums, type CardSums } from './card-sums';
import { parseIsoDate, toIsoDate, todayIso } from './date-utils';

/* Reading a card's bills (v26.0, R122, design §81.2–§81.3). Everything here is for the card's owner: callers check that first. */

type WithId<T> = T & { _id: Types.ObjectId };
export type CardLike = WithId<ICard> | CardDoc;

const DUPLICATE_KEY = 11000;

/**
 * Writes every bill that has closed since the card was last read. The server sleeps on the free plan, so this runs when a card is
 * read and in the daily job, not at midnight. Safe twice at once: one bill per closing day, and the date moves only from its old value.
 */
export async function closeDue(card: CardLike, today = todayIso()): Promise<void> {
  while (!card.removedAt && toIsoDate(card.nextCloseOn) < today) {
    const closesOn = toIsoDate(card.nextCloseOn);
    const last = await CardBill.findOne({ cardId: card._id, closesOn: { $lt: card.nextCloseOn } }).sort({ closesOn: -1 }).lean();
    try {
      await CardBill.updateOne(
        { cardId: card._id, closesOn: card.nextCloseOn },
        {
          $setOnInsert: {
            groupId: card.groupId,
            from: last ? parseIsoDate(nextDay(toIsoDate(last.closesOn))) : card.nextCloseOn,
            dueOn: parseIsoDate(firstAfter(closesOn, card.payDay)),
            bank: null,
          },
        },
        { upsert: true },
      );
    } catch (err) {
      if ((err as { code?: unknown }).code !== DUPLICATE_KEY) throw err;
    }
    const next = parseIsoDate(closingAfter(closesOn, card.billDay));
    await Card.updateOne({ _id: card._id, nextCloseOn: card.nextCloseOn }, { $set: { nextCloseOn: next } });
    card.nextCloseOn = next;
  }
}

type SpendRow = Pick<WithId<IExpense>, '_id' | 'cardId' | 'amount' | 'refund' | 'date'>;

/** Closes what is due, then the sums of each card, in the same order. */
export async function sumsOf(cards: readonly CardLike[], today = todayIso()): Promise<CardSums[]> {
  if (!cards.length) return [];
  await Promise.all(cards.map((c) => closeDue(c, today)));
  const cardId = { $in: cards.map((c) => c._id) };
  const [bills, payments, spends] = await Promise.all([
    CardBill.find({ cardId }).lean<WithId<ICardBill>[]>(),
    CardPayment.find({ cardId, deletedAt: null }).lean<WithId<ICardPayment>[]>(),
    Expense.find({ groupId: { $in: cards.map((c) => c.groupId) }, cardId, deletedAt: null }, 'cardId amount refund date').lean<SpendRow[]>(),
  ]);
  return cards.map((card) => {
    const closesOn = toIsoDate(card.nextCloseOn);
    return cardSums(
      bills
        .filter((b) => b.cardId.equals(card._id))
        .map((b) => ({
          id: String(b._id),
          from: toIsoDate(b.from),
          closesOn: toIsoDate(b.closesOn),
          dueOn: toIsoDate(b.dueOn),
          bank: b.bank && { amount: b.bank.amount, carry: b.bank.carry },
          opening: b.opening,
        })),
      spends
        .filter((e) => e.cardId!.equals(card._id))
        .map((e) => ({
          date: toIsoDate(e.date),
          full: fullPrice(e),
          ...(e.refund && { refund: { amount: e.refund.amount, date: toIsoDate(e.refund.date) } }),
        })),
      payments.filter((p) => p.cardId.equals(card._id)).map((p) => ({ id: String(p._id), date: toIsoDate(p.date), amount: p.amount })),
      { closesOn, dueOn: firstAfter(closesOn, card.payDay) },
      today,
    );
  });
}

export const sumsOfOne = async (card: CardLike, today?: string): Promise<CardSums> => (await sumsOf([card], today))[0]!;

/** A member's cards that aren't removed, oldest first. */
export const cardsOf = (groupId: Types.ObjectId, ownerId: Types.ObjectId) => Card.find({ groupId, ownerId, removedAt: null }).sort({ createdAt: 1, _id: 1 });

/** The cards that still have something to pay: they block removing, leaving and deleting (R122 AC16). */
export async function unpaidCards(groupId: Types.ObjectId | null, ownerId: Types.ObjectId): Promise<{ id: string; name: string; colour: CardColour; shade: string; left: number }[]> {
  if (!groupId) return [];
  const cards = await cardsOf(groupId, ownerId);
  const sums = await sumsOf(cards);
  return cards.flatMap((c, i) => (sums[i]!.owed > 0 ? [{ id: c.id as string, name: c.name, colour: c.colour, shade: shadeOf(c), left: sums[i]!.owed }] : []));
}
