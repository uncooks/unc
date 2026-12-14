/**
 * Seeded local-dev login credentials (used by `pnpm dev:pglite`, which sets
 * `DEV_SEED=1` and seeds this user). Kept in a standalone, dependency-free
 * module so lightweight server consumers — e.g. the login page prefill — can
 * read them WITHOUT importing the heavy `dev-seed.ts` graph (which pulls in
 * `runtime/connection`, and with it a WebSocketServer, at module load).
 *
 * `dev-seed.ts` re-exports these so it stays the single conceptual source.
 */
export const DEV_USER_EMAIL = "dev@unc.dev";
export const DEV_USER_PASSWORD = "devpassword";
