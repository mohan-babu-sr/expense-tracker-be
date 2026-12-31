/**
 * Money rounding — one definition for the whole server (v13.4, ARCH-EXP-002, design §23.7).
 * Amounts are rupees with at most 2 decimals (NFR3); every stored or summed amount goes through this.
 */
export const round2 = (n: number): number => Math.round(n * 100) / 100;

/** "₹1,250" / "₹99.50": whole rupees show no ".00" (v13.3, QA-PLAN-003), the same as the client's money pipe. */
export const inr = (n: number): string =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 }).format(n);
