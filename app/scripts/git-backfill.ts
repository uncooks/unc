import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { appRelations } from "../src/server/db/schema";
import { offlineBackfill } from "../src/server/git/offline-backfill";
import { BackfillBlock } from "../src/server/git/backfill-evidence";

async function main() {
  const [mode, file, baseline, ack, ...extra] = process.argv.slice(2);
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString || !file || extra.length) throw new Error();
  // oxlint-disable-next-line typescript/no-restricted-types -- The offline boundary validates the JSON before use.
  const input: unknown = JSON.parse(await readFile(file, "utf8"));
  const client = new Pool({ max: 1, connectionString, application_name: "unc-offline-git" });
  try {
    const db = drizzle({ client, relations: appRelations });
    if (mode === "preflight" && ack === undefined)
      return await offlineBackfill(db, input, { mode, baseline });
    if (mode === "verify" && baseline && ack === undefined)
      return await offlineBackfill(db, input, { mode, baseline });
    if (
      (mode === "apply" || mode === "adopt-forge") &&
      baseline &&
      ack === "--fenced-and-cutover-ready"
    )
      return await offlineBackfill(db, input, { mode, baseline, cutoverReady: true });
    throw new Error();
  } finally {
    await client.end();
  }
}
main()
  .then((report) => {
    console.log(JSON.stringify(report));
  })
  .catch((error: Error) => {
    console.error(
      error instanceof BackfillBlock
        ? error.message
        : "Offline Git check failed. Check arguments, evidence, keys, schema and writer fence.",
    );
    process.exitCode = 1;
  });
