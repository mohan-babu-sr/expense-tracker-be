import { HydratedDocument, Schema, model } from 'mongoose';

/**
 * Counters for the email limits (R61 AC2–AC3, design §27.2) — no message content. One document per (key, India day):
 * `all` = every email sent that day; `sign-up` = sign-up codes (R102); `code:<hash of the address>` = codes sent to one address that day.
 * Kept a few days (TTL), then Mongo deletes them.
 */
export interface IMailLog {
  key: string;
  /** India date, YYYY-MM-DD. */
  day: string;
  count: number;
  createdAt: Date;
}

export type MailLogDoc = HydratedDocument<IMailLog>;

const mailLogSchema = new Schema<IMailLog>({
  key: { type: String, required: true },
  day: { type: String, required: true },
  count: { type: Number, default: 0 },
  createdAt: { type: Date, required: true, default: () => new Date() },
});

mailLogSchema.index({ key: 1, day: 1 }, { unique: true });
mailLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 3 * 24 * 60 * 60 }); // TTL clean-up

export const MailLog = model<IMailLog>('MailLog', mailLogSchema, 'mail_log');
