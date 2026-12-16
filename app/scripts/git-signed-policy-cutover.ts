import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { appRelations } from "../src/server/db/schema";
import { offlineSignedPolicy } from "../src/server/git/offline-signed-policy";
import { closeProdPool, getDb } from "../src/server/db/client";
import { replicaTransport } from "../src/server/replica";
import { activateSignedPolicy } from "../src/server/git/activate-signed-policy";
import { BackfillBlock } from "../src/server/git/backfill-evidence";

async function main() {
  const [mode, file, ack, ...extra] = process.argv.slice(2);
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString || !file || extra.length) throw new Error();
  if (ack !== (mode === "activate" ? "--activation-ingress-held" : "--writers-stopped"))
    throw new Error();
  // oxlint-disable-next-line typescript/no-restricted-types -- The offline boundary validates the JSON before use.
  const input: unknown = JSON.parse(await readFile(file, "utf8"));
  if (mode === "activate") {
    try {
      return await activateSignedPolicy(getDb(), input, replicaTransport());
    } finally {
      await closeProdPool();
    }
  }
  const client = new Pool({
    max: 1,
    connectionString,
    application_name: "unc-signed-policy-cutover",
  });
  try {
    const db = drizzle({ client, relations: appRelations });
    if (
      mode === "capture" ||
      mode === "preflight" ||
      mode === "apply" ||
      mode === "verify" ||
      mode === "release"
    ) {
      return await offlineSignedPolicy(db, input, mode);
    }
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
        : "Signed policy cutover blocked. Check arguments, protected evidence, schema and writer fence.",
    );
    process.exitCode = 1;
  });
