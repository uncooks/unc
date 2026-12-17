import { digest } from "../src/server/git/legacy-authority";
import {
  checkObserverRelease,
  freezeObservers,
  observerRunSchema,
  withObserverJournal,
} from "../src/server/git/observer-journal";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { appRelations } from "../src/server/db/schema";
import { offlineSignedPolicy, transferSchema } from "../src/server/git/offline-signed-policy";
import { closeProdPool, getDb } from "../src/server/db/client";
import { replicaTransport } from "../src/server/replica";
import { activateSignedPolicy } from "../src/server/git/activate-signed-policy";
import { BackfillBlock, requireEvidence } from "../src/server/git/backfill-evidence";

async function main() {
  const args = process.argv.slice(2);
  const [mode, file, ack, ...extra] = args;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString || !file || extra.length) throw new Error();
  if (mode === "activate") {
    try {
      return await activateSignedPolicy(getDb(), args, replicaTransport());
    } finally {
      await closeProdPool();
    }
  }
  if (ack !== "--writers-stopped") throw new Error();
  // oxlint-disable-next-line typescript/no-restricted-types -- The offline boundary validates the JSON before use.
  const input: unknown = JSON.parse(await readFile(file, "utf8"));
  const client = new Pool({
    max: 1,
    connectionString,
    application_name: "unc-signed-policy-cutover",
  });
  try {
    const db = drizzle({ client, relations: appRelations });
    if (mode === "observers" || mode === "restart" || mode === "release") {
      const directory = process.env.UNC_OBSERVER_DIR;
      if (!directory) throw new Error();
      const pin =
        mode === "observers"
          ? null
          : observerRunSchema.parse({
              original: process.env.UNC_OBSERVER_ORIGINAL,
              runId: process.env.UNC_OBSERVER_RUN,
            });
      if (mode === "release")
        return await withObserverJournal(directory, pin, "use", (state) =>
          offlineSignedPolicy(db, input, "release", async (tx, transfer, receipts) => {
            const report = await checkObserverRelease(tx, state, transfer);
            if (transfer.tuples.length)
              requireEvidence(
                state.signingReceipts === digest(receipts),
                "missing or mismatched signing completion",
                "activation",
              );
            return report;
          }),
        );
      const transfer = transferSchema.parse(input);
      if (mode === "observers") await offlineSignedPolicy(db, transfer, "verify");
      return await freezeObservers(db, directory, transfer, pin);
    }
    if (mode === "capture" || mode === "preflight" || mode === "apply" || mode === "verify") {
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
