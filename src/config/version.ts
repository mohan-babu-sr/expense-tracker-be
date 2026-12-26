/**
 * The app version this server belongs to, shown in error alert emails (v17.8 R83 AC5, design §43.4). Keep it equal to
 * the client's `APP_VERSION` (client/src/app/core/app-version.ts) at every release. (`package.json`'s version is
 * 1.0.0 and isn't read at run time, so it isn't used.)
 */
export const SERVER_VERSION = '20.4';
