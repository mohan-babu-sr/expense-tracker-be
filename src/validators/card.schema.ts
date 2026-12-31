import { z } from 'zod';
import { CARD_COLOURS, CARD_SHADES, OWN_SHADE } from '../models/card.model';
import { amountSchema, zeroOrAmount, pastDateSchema } from './common.schema';

/* Cards, their bills and payments (v26.0, R122, design §81.4). `.strict()`: a card number sent by mistake is refused, never stored. */

const daySchema = (label: string) => z.coerce.number({ error: `${label} is required` }).int().min(1, `${label} must be 1 to 31`).max(31, `${label} must be 1 to 31`);

const card = {
  name: z.string({ error: 'Enter a name' }).trim().min(1, 'Enter a name').max(30, 'Name must be at most 30 characters').refine((v) => !/\d[\d\s-]{10,}\d/.test(v), { message: "Don't write the card number here" }),
  last4: z.string({ error: 'Enter 4 digits' }).regex(/^\d{4}$/, 'Enter 4 digits'),
  // v26.2 (R128): `shade`; `colour` comes from an older app. One of the two.
  colour: z.enum(CARD_COLOURS, { error: 'Pick a colour' }).optional(),
  shade: z.union([z.enum(CARD_SHADES), z.string().regex(OWN_SHADE)], { error: 'Pick a colour' }).optional(),
  billDay: daySchema('Bill day'),
  payDay: daySchema('Pay-by day'),
  remindDays: z.union([z.literal(0), z.literal(1), z.literal(3), z.literal(7)], { error: 'Pick when to remind' }),
  shared: z.boolean(),
};

const hasColour = (b: { colour?: unknown; shade?: unknown }) => !!b.colour || !!b.shade;
const noColour = { message: 'Pick a colour', path: ['shade'] };

export const newCardSchema = z.object({ ...card, toPay: zeroOrAmount.default(0) }).strict().refine(hasColour, noColour);
export type NewCardBody = z.infer<typeof newCardSchema>;

export const cardSchema = z.object(card).strict().refine(hasColour, noColour);
export type CardBody = z.infer<typeof cardSchema>;

/** GET /cards/:id/dates: what a changed day does to the next bill. */
export const cardDatesSchema = z.object({ billDay: card.billDay, payDay: card.payDay });
export type CardDatesQuery = z.infer<typeof cardDatesSchema>;

/** null = the app's own sum again. */
export const billAmountSchema = z.object({ bankAmount: zeroOrAmount.nullable() }).strict();
export type BillAmountBody = z.infer<typeof billAmountSchema>;

export const cardPaymentSchema = z.object({ amount: amountSchema, date: pastDateSchema }).strict();
export type CardPaymentBody = z.infer<typeof cardPaymentSchema>;

/** GET /cards/same-bill (AC22), while the card is typed. */
export const sameBillSchema = z.object({ name: z.string().trim().max(30).default(''), last4: z.union([z.literal(''), card.last4]).default('') });
export type SameBillQuery = z.infer<typeof sameBillSchema>;
