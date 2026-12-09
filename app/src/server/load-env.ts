import { config as loadEnv } from "dotenv";

/**
 * Side-effect module: load Next-style env files before anything else runs.
 *
 * `next dev` / `next start` load `.env*` themselves BEFORE invoking the
 * `instrumentation.ts` register hook, so instrumentation may legitimately read
 * `process.env`. Our custom `server.ts` calls `register()` by hand, and the only
 * thing that would have loaded env — `app.prepare()` — runs after it. So the
 * node instrumentation booted with an empty env and died on `DATABASE_URL is not
 * set` the moment it touched the database.
 *
 * Import this FIRST in `server.ts`: ESM evaluates a module's imports in
 * declaration order, so being first is what guarantees the files are read before
 * any other module's top-level code looks at `process.env`.
 *
 * Same precedence and the same two files as `drizzle.config.ts`. `dotenv` never
 * overwrites an already-set variable, so an explicit shell export (or the env a
 * container was started with) still wins over both files.
 */
loadEnv({ path: ".env.local" });
loadEnv({ path: ".env" });
