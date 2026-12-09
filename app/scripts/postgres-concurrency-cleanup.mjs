/**
 * Scratch-database ownership for the real-PostgreSQL lane.
 *
 * Every scratch database a lane run creates starts with `unc_pgtest_<runId>_`,
 * and the run drops only that prefix. Databases of other runs on the same
 * server — another agent's lane, a CI job pointed at the same instance — are
 * never touched, idle or not. Matching uses `starts_with`, not `LIKE`: `_` is a
 * `LIKE` wildcard, so `unc_pgtest_r1_%` would also match `unc_pgtest_r12_…`.
 */
import { randomBytes } from "node:crypto";

export const SCRATCH_DB_PREFIX = "unc_pgtest_";
export const RUN_ID_ENV_VAR = "UNC_TEST_POSTGRES_RUN_ID";

/** Lowercase identifier-safe id; never begins with `tpl` (the template prefix). */
export function createRunId() {
  return `r${randomBytes(4).toString("hex")}`;
}

/** @param {string} runId */
export function runDatabasePrefix(runId) {
  if (!/^r[a-z0-9]{1,15}$/.test(runId)) throw new Error(`invalid lane run id: ${runId}`);
  return `${SCRATCH_DB_PREFIX}${runId}_`;
}

/**
 * Drops this run's scratch databases. Returns the dropped names.
 * @param {{ query: (text: string, values?: unknown[]) => Promise<{ rows: { datname: string }[] }> }} client
 * @param {string} runId
 * @returns {Promise<string[]>}
 */
export async function dropRunDatabases(client, runId) {
  const prefix = runDatabasePrefix(runId);
  const owned = await client.query(
    `SELECT datname FROM pg_database
      WHERE starts_with(datname, $1) AND datname <> current_database()
      ORDER BY datname`,
    [prefix],
  );
  const dropped = [];
  for (const { datname } of owned.rows) {
    if (!/^[a-z0-9_]+$/.test(datname)) continue;
    await client.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
    dropped.push(datname);
  }
  return dropped;
}
