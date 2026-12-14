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
