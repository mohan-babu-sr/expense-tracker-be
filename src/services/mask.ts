/**
 * v16.9 (R74 AC7, design §34.8): a member sees other people's mobile numbers only as their last 5 digits —
 * "9952610182" → "••••• 10182" (the client adds "+91 "). Masked here, on the server, so the full number never
 * reaches a member's device. Still a string, so older clients keep working.
 */
export function maskMobile(mobile: string): string {
  return `••••• ${mobile.slice(-5)}`;
}
