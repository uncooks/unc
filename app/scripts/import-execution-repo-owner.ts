import type { JsonValue } from "@/lib/json-value";
import { open } from "node:fs/promises";
import { parseArgs } from "node:util";
import { closeProdPool, getDb } from "@/server/db/client";
import { importExecutionRepoOwner } from "@/server/engine/execution-repo-owner-import";

const MAX_EVIDENCE_BYTES = 16 * 1024 * 1024;

async function main() {
  const { values } = parseArgs({
    options: {
      file: { type: "string" },
      "confirm-offline": { type: "boolean" },
      "verify-only": { type: "boolean" },
    },
  });
  if (!values.file || !values["confirm-offline"])
    throw new Error("Provide the verified evidence file and confirm the offline cutover");
  const file = await open(values.file, "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size === 0 || info.size > MAX_EVIDENCE_BYTES)
      throw new Error("Invalid evidence file");
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== info.size) throw new Error("Evidence file changed while reading");
    const evidence = JSON.parse(bytes.toString("utf8", 0, bytesRead)) as JsonValue;
    console.info(await importExecutionRepoOwner(getDb(), evidence, values["verify-only"]));
  } finally {
    await file.close();
  }
}

async function run() {
  try {
    try {
      await main();
    } finally {
      await closeProdPool();
    }
  } catch {
    console.error(
      "Execution owner import failed. Check offline confirmation, evidence and exact database owner.",
    );
    process.exitCode = 1;
  }
}

void run();
