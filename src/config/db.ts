import mongoose from 'mongoose';

/**
 * v18.4 (R91 AC1, design §51.1): a dropped connection must end in an error, not in endless loading. `socketTimeoutMS` counts
 * per answer, not per request, so long reads (the backup) are fine; the driver then retries once on a new connection.
 */
export const DB_LIMITS = { serverSelectionTimeoutMS: 10_000, socketTimeoutMS: 15_000, waitQueueTimeoutMS: 10_000 } as const;

/**
 * Connects to MongoDB Atlas. Logs the host + database name only — never the URI,
 * because it contains the password (NFR4).
 *
 * @param dbName optional override of the database in the URI (MONGODB_DB_NAME) — keeps dev off the live DB.
 * @param isProduction used only for the "dev server on live database" warning.
 */
export async function connectDb(uri: string, dbName: string | undefined, isProduction: boolean): Promise<void> {
  mongoose.connection.on('disconnected', () => console.warn('⚠️  MongoDB disconnected'));
  mongoose.connection.on('reconnected', () => console.log('MongoDB reconnected'));

  await mongoose.connect(uri, { ...DB_LIMITS, ...(dbName ? { dbName } : {}) });

  const { host, name } = mongoose.connection;
  console.log(`MongoDB connected (host: ${host}, db: ${name})`);
  if (name === 'test') {
    console.warn('⚠️  Using database "test" — add /expense_tracker before the "?" in MONGODB_URI');
  }
  if (!isProduction && !name.endsWith('_dev')) {
    console.warn(
      `⚠️  Development server is using "${name}" — probably the LIVE database. ` +
        'Set MONGODB_DB_NAME=expense_tracker_dev in server/.env unless you really mean it.',
    );
  }
}
