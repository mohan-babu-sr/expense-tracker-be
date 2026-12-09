/**
 * Money rounding — one definition for the whole server (v13.4, ARCH-EXP-002, design §23.7).
 * Amounts are rupees with at most 2 decimals (NFR3); every stored or summed amount goes through this.
 */
export const round2 = (n: number): number => Math.round(n * 100) / 100;
