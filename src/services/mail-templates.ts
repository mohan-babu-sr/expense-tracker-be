import type { EmailCodePurpose } from '../models/email-code.model';
import type { MailMessage } from './mailer';

/**
 * Email texts (R61 AC2, AC6; design §27.3). Plain text + simple inline-styled HTML. No images and no links: nothing
 * to track, nothing that opens Safari outside the installed app, and less "marketing" look for spam filters.
 */

const APP = 'Expense Tracker';

const WHY: Record<EmailCodePurpose, string> = {
  register: 'to finish creating your account',
  reset: 'to reset your PIN',
  'email-change': 'to confirm this email address',
  'sign-in': 'to sign in', // R63 (v15.2)
};

/** `nandhini@gmail.com` → `n***@gmail.com` — shown in notices and logs instead of the full address. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A small card: heading, paragraphs, optional big code. Inline styles only (mail apps drop <style>). */
function layout(heading: string, paragraphs: string[], code?: string): string {
  const p = (text: string) => `<p style="margin:0 0 12px;font-size:15px;line-height:1.5;color:#333">${escapeHtml(text)}</p>`;
  const codeBlock = code
    ? `<p style="margin:16px 0;font-size:32px;font-weight:700;letter-spacing:6px;color:#111">${code}</p>`
    : '';
  return (
    '<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px">' +
    `<h1 style="margin:0 0 16px;font-size:18px;color:#111">${escapeHtml(heading)}</h1>` +
    (paragraphs[0] ? p(paragraphs[0]) : '') +
    codeBlock +
    paragraphs.slice(1).map(p).join('') +
    `<p style="margin:24px 0 0;font-size:12px;color:#888">${APP}</p>` +
    '</div>'
  );
}

/** The 6-digit code. The subject starts with it, so it shows in the notification and iOS can offer it. */
export function codeMail(to: string, purpose: EmailCodePurpose, code: string): MailMessage {
  const intro = `Use this code ${WHY[purpose]}:`;
  const expires = 'It expires in 10 minutes. Never share it with anyone.';
  const ignore = "If this wasn't you, you can ignore this email.";
  return {
    to,
    subject: `${code} is your ${APP} code`,
    text: `${intro}\n\n${code}\n\n${expires}\n${ignore}\n\n${APP}`,
    html: layout(`Your ${APP} code`, [intro, expires, ignore], code),
  };
}

/** R61 AC6: after a PIN reset by email code. */
export function pinResetNotice(to: string): MailMessage {
  const lines = [
    'Your Expense Tracker PIN was just reset with a code sent to this email, and your other devices were signed out.',
    "If this wasn't you, ask your group owner or the admin to reset your PIN right away.",
  ];
  return { to, subject: `Your ${APP} PIN was reset`, text: `${lines.join('\n\n')}\n\n${APP}`, html: layout('Your PIN was reset', lines) };
}

/** R61 AC6: to the OLD address after the email was changed. */
export function emailChangedNotice(to: string, newEmail: string): MailMessage {
  const lines = [
    `The email for resetting your Expense Tracker PIN was changed to ${maskEmail(newEmail)}.`,
    "If this wasn't you, ask the admin to check your account.",
  ];
  return { to, subject: `Your ${APP} email was changed`, text: `${lines.join('\n\n')}\n\n${APP}`, html: layout('Your email was changed', lines) };
}

/** R91 AC2: the answer to a join request. `accountKept`: a former member's account stays, a new one is deleted (R81 AC7). */
export function joinAnswerMail(to: string, groupName: string, answer: 'approved' | 'declined', accountKept = true): MailMessage {
  const lines =
    answer === 'approved'
      ? [`You can now use ${groupName} in ${APP}. Open the app to see its month and add expenses.`]
      : [
          `Your request to join ${groupName} was not accepted.`,
          accountKept
            ? 'Your account stays. Open the app to join another group or start your own.'
            : 'The account you made with the request was deleted. You can create a new one at any time.',
        ];
  const heading = answer === 'approved' ? `You're in ${groupName}` : 'Your join request was not accepted';
  return { to, subject: heading, text: `${lines.join('\n\n')}\n\n${APP}`, html: layout(heading, lines) };
}

/** R91 AC4: the operator deleted the account on request. */
export function accountDeletedNotice(to: string, supportEmail: string | undefined): MailMessage {
  const lines = [
    `Your ${APP} account was deleted, as asked for. You can't sign in with it any more.`,
    `If you didn't ask for this, ${supportEmail ? `write to ${supportEmail}` : 'write to the person who runs the app'}.`,
  ];
  return { to, subject: `Your ${APP} account was deleted`, text: `${lines.join('\n\n')}\n\n${APP}`, html: layout('Your account was deleted', lines) };
}

/** The facts in an error alert (R83 AC5, design §43.4) — already masked and cut by services/alerts.ts. */
export interface AlertFacts {
  title: string;
  /** India time, e.g. "21 Dec 2026, 14:05 IST". */
  time: string;
  version: string;
  where: string | null;
  errorName: string | null;
  message: string | null;
  stack: string[];
}

/** v17.8: an error alert to the owner's ALERT_EMAIL. No personal data ever reaches it (alerts.ts masks first). */
export function alertMail(to: string, f: AlertFacts): MailMessage {
  const rows: [string, string][] = [
    ['When', f.time],
    ['Where', f.where ?? '—'],
    ['Error', [f.errorName, f.message].filter(Boolean).join(': ') || '—'],
    ['App version', f.version],
  ];
  const hint = 'The same error is emailed at most once an hour. Admin › Activity shows how often it happened.';
  const text =
    `${f.title}\n\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n` +
    (f.stack.length ? `First lines:\n${f.stack.join('\n')}\n\n` : '') +
    `${hint}\n\n${APP}`;
  const cell = 'padding:4px 12px 4px 0;font-size:14px;vertical-align:top';
  const html =
    '<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px">' +
    `<h1 style="margin:0 0 16px;font-size:18px;color:#111">${escapeHtml(f.title)}</h1>` +
    '<table style="border-collapse:collapse;margin:0 0 16px">' +
    rows.map(([k, v]) => `<tr><td style="${cell};color:#666">${escapeHtml(k)}</td><td style="${cell};color:#111">${escapeHtml(v)}</td></tr>`).join('') +
    '</table>' +
    (f.stack.length
      ? `<pre style="margin:0 0 16px;padding:12px;background:#f4f4f5;border-radius:8px;font-size:12px;line-height:1.4;white-space:pre-wrap;color:#333">${escapeHtml(f.stack.join('\n'))}</pre>`
      : '') +
    `<p style="margin:0 0 12px;font-size:13px;line-height:1.5;color:#555">${escapeHtml(hint)}</p>` +
    `<p style="margin:24px 0 0;font-size:12px;color:#888">${APP}</p>` +
    '</div>';
  return { to, subject: `[${APP}] ${f.title}`, text, html };
}
