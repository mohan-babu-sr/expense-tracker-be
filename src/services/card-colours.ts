import { CARD_COLOURS, type CardColour, type ICard } from '../models/card.model';

/*
 * A card's colour (v26.2, R128, design §83.7). Apps from before v26.2 know five names and nothing else, so each card keeps the nearest
 * of them beside its real colour (`shade`).
 */

const FIRST_FIVE: Record<CardColour, string> = { blue: '#3547a8', brown: '#7a3e12', green: '#1e6b4f', plum: '#7b2d6e', black: '#22262e' };
const LATER: Record<string, CardColour> = { teal: 'green', gold: 'brown', orange: 'brown', red: 'brown', violet: 'blue', silver: 'black' };

const parts = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

function nearest(shade: string): CardColour {
  if (!shade.startsWith('#')) return LATER[shade] ?? (shade as CardColour);
  const wanted = parts(shade);
  const distance = (name: CardColour) => parts(FIRST_FIVE[name]).reduce((sum, v, i) => sum + (v - wanted[i]!) ** 2, 0);
  return CARD_COLOURS.reduce((best, name) => (distance(name) < distance(best) ? name : best));
}

/** What to store. Without a `shade` (an older app) an unchanged name keeps the colour it stands for. */
export function lookOf(body: { colour?: CardColour; shade?: string }, existing?: Pick<ICard, 'colour'>): Partial<Pick<ICard, 'colour' | 'shade'>> {
  if (body.shade) return { shade: body.shade, colour: nearest(body.shade) };
  return body.colour && body.colour !== existing?.colour ? { colour: body.colour, shade: body.colour } : {};
}

export const shadeOf = (card: Pick<ICard, 'colour' | 'shade'>): string => card.shade ?? card.colour;
