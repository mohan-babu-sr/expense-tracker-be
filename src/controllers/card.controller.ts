import type { Request, Response } from 'express';
import type { Types } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { CARDS_PER_MEMBER, Card, CardBill, CardPayment, type CardDoc, type CardPaymentDoc, type ICard, type ICardPayment } from '../models/card.model';
import { EXPENSE_POPULATE, Expense, fullPrice } from '../models/expense.model';
import { tellClosed } from '../services/card-close';
import { lookOf, shadeOf } from '../services/card-colours';
import { cardsOf, closeDue, sumsOf, sumsOfOne } from '../services/card-bills';
import { daysBetween, firstAfter, lastBefore, movedClosing, closingAfter, nextDay } from '../services/card-dates';
import type { BillView, CardSums } from '../services/card-sums';
import { sharedCards } from '../services/card-names';
import { RegularItem } from '../models/regular-item.model';
import { Upcoming } from '../models/upcoming.model';
import { openIn } from '../services/coming-up';
import { currentMonth, parseIsoDate, toIsoDate, todayIso } from '../services/date-utils';
import { round2 } from '../services/money';
import { saveOnce } from '../services/save-once';
import type { BillAmountBody, CardBody, CardDatesQuery, CardPaymentBody, NewCardBody, SameBillQuery } from '../validators/card.schema';

/*
 * Credit cards (v26.0, R122, design §81.4). Everything about a card's bill is for its owner only. Somebody else's card answers 404 like
 * one that doesn't exist, also when it is shared, so nobody learns that it is there. Nothing here is written to Changes.
 */

/** My card, or 404. */
async function mine(req: Request, removed = false): Promise<CardDoc> {
  const card = await Card.findOne({ _id: req.params.id as string, groupId: groupIdOf(req), ownerId: req.user!._id });
  if (!card || (card.removedAt && !removed)) throw new HttpError(404, 'Card not found');
  return card;
}

const cardFields = (c: ICard & { id?: string }) => ({
  id: c.id as string,
  name: c.name,
  last4: c.last4,
  colour: c.colour,
  shade: shadeOf(c),
  billDay: c.billDay,
  payDay: c.payDay,
  remindDays: c.remindDays,
  shared: c.shared,
  removedOn: c.removedAt && todayIso(c.removedAt),
});

/** An opening bill of 0 was never a bill: it only says where the first one starts. */
const isShown = (b: BillView) => !b.opening || b.total !== 0 || b.payments.length > 0;

const cardView = (card: CardDoc, sums: CardSums) => ({
  ...cardFields(card),
  bill: sums.bills.filter(isShown).at(-1) ?? null,
  next: sums.next,
  left: sums.left,
  owed: sums.owed,
});

/** GET /api/cards: mine, those I may use, and how many I removed. */
export async function listCards(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const me = req.user!._id;
  const [cards, shared, removed] = await Promise.all([
    cardsOf(groupId, me),
    sharedCards(groupId, me),
    Card.countDocuments({ groupId, ownerId: me, removedAt: { $ne: null } }),
  ]);
  const sums = await sumsOf(cards);
  res.json({ mine: cards.map((c, i) => cardView(c, sums[i]!)), shared, removed });
}

/** GET /api/cards/choices: for "Which card?" and the filter. Only my own cards say when their bill closes. */
export async function cardChoices(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const [cards, shared] = await Promise.all([cardsOf(groupId, req.user!._id), sharedCards(groupId, req.user!._id)]);
  await Promise.all(cards.map((c) => closeDue(c)));
  const closed = await CardBill.aggregate<{ _id: Types.ObjectId; on: Date }>([{ $match: { cardId: { $in: cards.map((c) => c._id) } } }, { $group: { _id: '$cardId', on: { $max: '$closesOn' } } }]);
  const lastOf = new Map(closed.map((b) => [String(b._id), nextDay(toIsoDate(b.on))]));
  res.json([
    ...cards.map((c) => ({ id: c.id as string, name: c.name, owner: null, last4: c.last4, colour: c.colour, shade: shadeOf(c), closesOn: toIsoDate(c.nextCloseOn), openFrom: lastOf.get(c.id as string) ?? null })),
    ...shared.map((c) => ({ id: c.id, name: null, owner: c.owner, last4: c.last4, colour: null, shade: null, closesOn: null, openFrom: null })),
  ]);
}

/** GET /api/cards/due: my bills to pay, soonest first, for Upcoming and the count on the app's icon (AC21). Never in the group's totals. */
export async function cardsDue(req: Request, res: Response): Promise<void> {
  const cards = await cardsOf(groupIdOf(req), req.user!._id);
  const sums = await sumsOf(cards);
  const due = cards.flatMap((c, i) => {
    const bill = sums[i]!.bills.at(-1);
    if (!bill || sums[i]!.left <= 0) return [];
    return [{ id: c.id as string, name: c.name, last4: c.last4, colour: c.colour, shade: shadeOf(c), dueOn: bill.dueOn, left: bill.left, paid: bill.paid }];
  });
  res.json(due.sort((a, b) => a.dueOn.localeCompare(b.dueOn)));
}

/**
 * GET /api/cards/same-bill?name=&last4=: the same bill may already be in Upcoming or Plan › Regular (AC22). A title counts with the
 * card's name, its last 4 digits, or "card" beside "bill" or "credit".
 */
export async function sameBill(req: Request, res: Response): Promise<void> {
  const { name, last4 } = req.query as unknown as SameBillQuery;
  const groupId = groupIdOf(req);
  const [upcoming, regular] = await Promise.all([
    Upcoming.find({ ...openIn(groupId), repeat: 'monthly' }, 'title').sort({ dueDate: 1 }).lean(),
    RegularItem.find({ groupId, deletedAt: null, every: 1, $or: [{ endMonth: null }, { endMonth: { $gte: currentMonth() } }] }, 'name').lean(),
  ]);
  const wanted = name.toLowerCase();
  const same = (title: string) => {
    const t = title.toLowerCase();
    return (wanted.length > 2 && t.includes(wanted)) || (last4 !== '' && t.includes(last4)) || (/\bcard\b/.test(t) && /\b(bill|credit)\b/.test(t));
  };
  res.json({
    upcoming: upcoming.filter((u) => same(u.title)).map((u) => ({ id: String(u._id), title: u.title })),
    regular: regular.filter((r) => same(r.name)).map((r) => ({ id: String(r._id), title: r.name })),
  });
}

/** GET /api/cards/removed. */
export async function removedCards(req: Request, res: Response): Promise<void> {
  const cards = await Card.find({ groupId: groupIdOf(req), ownerId: req.user!._id, removedAt: { $ne: null } }).sort({ removedAt: -1 });
  res.json(cards.map(cardFields));
}

/** Rows of one bill: its expenses, and refunds dated in it of expenses from another bill (design §81.5). */
async function rowsOf(card: CardDoc, from: string, to: string) {
  const range = { $gte: parseIsoDate(from), $lte: parseIsoDate(to) };
  const docs = await Expense.find({ groupId: card.groupId, cardId: card._id, deletedAt: null, $or: [{ date: range }, { 'refund.date': range }] })
    .sort({ date: -1, _id: -1 })
    .populate(EXPENSE_POPULATE);
  const inside = (d: Date) => d >= range.$gte && d <= range.$lte;
  return docs.map((doc) => {
    const own = inside(doc.date);
    const refundHere = !!doc.refund && inside(doc.refund.date);
    // Somebody else's expense on my card: only what the bill says about it (shop, category, who, amount).
    const json = doc.toJSON() as unknown as Record<string, { id?: string; name?: string; icon?: string; color?: string } | null>;
    const { category, user } = json;
    return {
      id: doc.id as string,
      kind: own ? ('expense' as const) : ('refund' as const),
      merchant: doc.merchant ?? null,
      category: category && { name: category.name, icon: category.icon, color: category.color },
      user: user && { id: user.id, name: user.name },
      date: toIsoDate(own ? doc.date : doc.refund!.date),
      amount: own ? round2(fullPrice(doc) - (refundHere ? doc.refund!.amount : 0)) : -doc.refund!.amount,
      full: fullPrice(doc),
      refund: doc.refund && refundHere ? { amount: doc.refund.amount, date: toIsoDate(doc.refund.date) } : null,
    };
  });
}

async function sendCard(res: Response, card: CardDoc, status = 200): Promise<void> {
  const sums = await sumsOfOne(card);
  const shown = sums.bills.filter(isShown);
  res.status(status).json({
    ...cardView(card, sums),
    history: shown.slice(0, -1).reverse(),
    // Payments can't be older than this.
    firstPayment: sums.bills[0] ? nextDay(sums.bills[0].closesOn) : null,
    rows: card.removedAt ? [] : await rowsOf(card, sums.next.from, sums.next.closesOn),
  });
}

/** GET /api/cards/:id, also a removed one. */
export async function getCard(req: Request, res: Response): Promise<void> {
  await sendCard(res, await mine(req, true));
}

/** GET /api/cards/:id/bills/:billId. */
export async function getBill(req: Request, res: Response): Promise<void> {
  const card = await mine(req, true);
  const sums = await sumsOfOne(card);
  const bill = sums.bills.find((b) => b.id === req.params.billId);
  if (!bill) throw new HttpError(404, 'Bill not found');
  res.json({ card: cardFields(card), bill, newest: bill === sums.bills.at(-1) });
}

/** POST /api/cards → 201. "To pay now" becomes the opening bill. */
export async function createCard(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const { toPay, ...body } = req.body as NewCardBody;
  const closed = lastBefore(todayIso(), body.billDay);
  const card = await saveOnce<ICard>(
    req,
    Card,
    { ...body, ...lookOf(body), groupId, ownerId: req.user!._id, nextCloseOn: parseIsoDate(closingAfter(closed, body.billDay)) },
    {
      ignore: ['nextCloseOn'],
      check: async () => {
        if ((await Card.countDocuments({ groupId, ownerId: req.user!._id, removedAt: null })) >= CARDS_PER_MEMBER) {
          throw new HttpError(400, `You can have at most ${CARDS_PER_MEMBER} cards. Remove one you don't use`);
        }
      },
    },
  );
  // On its own step, so a second try after a stop in between still writes it.
  await CardBill.updateOne(
    { cardId: card._id, closesOn: parseIsoDate(closed) },
    { $setOnInsert: { groupId, from: parseIsoDate(closed), dueOn: parseIsoDate(firstAfter(closed, body.payDay)), bank: { amount: round2(toPay), carry: 0 }, opening: true } },
    { upsert: true },
  );
  await sendCard(res, card, 201);
}

/** The open bill's dates with these days: used for the note before saving and for saving (R122 AC13). */
async function datesWith(card: CardDoc, billDay: number, payDay: number) {
  await closeDue(card);
  const last = await CardBill.findOne({ cardId: card._id }).sort({ closesOn: -1 }).lean();
  const now = toIsoDate(card.nextCloseOn);
  const lastClosed = last ? toIsoDate(last.closesOn) : lastBefore(todayIso(), card.billDay);
  const closesOn = billDay === card.billDay ? now : movedClosing(now, billDay, lastClosed, todayIso());
  const from = nextDay(lastClosed);
  return { from, closesOn, dueOn: firstAfter(closesOn, payDay), days: daysBetween(from, closesOn) + 1, before: now, lastClosed };
}

/** GET /api/cards/:id/dates?billDay=&payDay=. Nothing is saved. */
export async function cardDates(req: Request, res: Response): Promise<void> {
  const { billDay, payDay } = req.query as unknown as CardDatesQuery;
  res.json(await datesWith(await mine(req), billDay, payDay));
}

/** PUT /api/cards/:id. Closed bills stay as they are. */
export async function updateCard(req: Request, res: Response): Promise<void> {
  const card = await mine(req);
  const body = req.body as CardBody;
  const { closesOn } = await datesWith(card, body.billDay, body.payDay);
  card.set({ ...body, ...lookOf(body, card), nextCloseOn: parseIsoDate(closesOn) });
  await card.save();
  await sendCard(res, card);
}

/** DELETE /api/cards/:id → 204, only when everything is paid (AC16). */
export async function removeCard(req: Request, res: Response): Promise<void> {
  const card = await mine(req);
  const sums = await sumsOfOne(card);
  if (sums.owed > 0) {
    throw new HttpError(409, 'Pay this card first', undefined, { code: 'CARD_NOT_PAID', left: sums.left, next: sums.next.soFar, owed: sums.owed });
  }
  card.removedAt = new Date();
  await card.save();
  tellClosed(req.user!, card); // AC18
  res.status(204).end();
}

/** POST /api/cards/:id/restore: Undo. */
export async function restoreCard(req: Request, res: Response): Promise<void> {
  const card = await mine(req, true);
  if (card.removedAt) {
    // After leaving a group its bills are gone, so there is nothing to go back to.
    if (!(await CardBill.exists({ cardId: card._id }))) throw new HttpError(404, 'Card not found');
    card.removedAt = null;
    await card.save();
  }
  await sendCard(res, card);
}

/** PUT /api/cards/:id/bills/:billId: what the bank's bill says (AC9), also on an older bill. */
export async function setBillAmount(req: Request, res: Response): Promise<void> {
  const card = await mine(req);
  const { bankAmount } = req.body as BillAmountBody;
  const { bills } = await sumsOfOne(card);
  const at = bills.findIndex((b) => b.id === req.params.billId);
  const bill = bills[at];
  if (!bill) throw new HttpError(404, 'Bill not found');
  if (bill.opening && bankAmount === null) throw new HttpError(400, 'Validation failed', { bankAmount: 'Enter an amount' });
  const carry = at ? bills[at - 1]!.left : 0;
  await CardBill.updateOne({ _id: bill.id, cardId: card._id }, { $set: { bank: bankAmount === null ? null : { amount: round2(bankAmount), carry } } });
  await sendCard(res, card);
}

/** A payment before the card's first bill would be on none of them. */
async function assertPaymentDate(card: CardDoc, date: string): Promise<void> {
  const first = await CardBill.findOne({ cardId: card._id }, 'closesOn').sort({ closesOn: 1 }).lean();
  const from = first && nextDay(toIsoDate(first.closesOn));
  if (from && date < from) throw new HttpError(400, 'Validation failed', { date: "This card's first bill starts later" });
}

async function myPayment(card: CardDoc, req: Request): Promise<CardPaymentDoc> {
  const payment = await CardPayment.findOne({ _id: req.params.paymentId as string, cardId: card._id });
  if (!payment) throw new HttpError(404, 'Payment not found');
  return payment;
}

/** POST /api/cards/:id/payments → 201 + the card. Never an expense (AC14). */
export async function addPayment(req: Request, res: Response): Promise<void> {
  const card = await mine(req);
  const { amount, date } = req.body as CardPaymentBody;
  await assertPaymentDate(card, date);
  const payment = await saveOnce<ICardPayment>(req, CardPayment, { groupId: card.groupId, cardId: card._id, amount: round2(amount), date: parseIsoDate(date) });
  res.setHeader('X-Payment-Id', payment.id as string);
  await sendCard(res, card, 201);
}

/** PUT /api/cards/:id/payments/:paymentId → the card. */
export async function updatePayment(req: Request, res: Response): Promise<void> {
  const card = await mine(req);
  const { amount, date } = req.body as CardPaymentBody;
  const payment = await myPayment(card, req);
  if (payment.deletedAt) throw new HttpError(404, 'Payment not found');
  await assertPaymentDate(card, date);
  payment.set({ amount: round2(amount), date: parseIsoDate(date) });
  await payment.save();
  await sendCard(res, card);
}

/** DELETE → the card; restore = Undo. */
export async function deletePayment(req: Request, res: Response): Promise<void> {
  const card = await mine(req);
  const payment = await myPayment(card, req);
  payment.deletedAt = new Date();
  await payment.save();
  await sendCard(res, card);
}
export async function restorePayment(req: Request, res: Response): Promise<void> {
  const card = await mine(req);
  const payment = await myPayment(card, req);
  payment.deletedAt = null;
  await payment.save();
  await sendCard(res, card);
}
