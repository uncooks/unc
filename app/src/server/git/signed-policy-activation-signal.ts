import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { AppDb } from "@/server/db/client";
import { activateSignedPolicyOnSocketOwner } from "./activate-signed-policy";
import { BackfillBlock, requireEvidence } from "./backfill-evidence";

const output = "activation-false-receipts.json";
const signal = "SIGUSR2";

/** Opt-in, Unix-only activation trigger: no HTTP route and no socket listener. */
export async function installSignedPolicyActivationSignal(db: AppDb, directory: string) {
  const uid = process.geteuid?.();
  requireEvidence(
    uid !== undefined && isAbsolute(directory) && (await realpath(directory)) === directory,
    "activation directory must be a canonical absolute path",
    "activation",
  );
  const checkDirectory = async () => {
    const stat = await lstat(directory);
    requireEvidence(
      stat.isDirectory() && stat.uid === uid && (stat.mode & 0o777) === 0o700,
      "activation directory must be owned by the app user with mode 0700",
      "activation",
    );
  };
  await checkDirectory();
  let active = false;
  const run = async () => {
    await checkDirectory();
    const destination = join(directory, output);
    const exists = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    requireEvidence(!exists, "move the previous activation receipt before retrying", "activation");
    const file = await open(
      join(directory, "transfer.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const input = await (async () => {
      try {
        const stat = await file.stat();
        requireEvidence(
          stat.isFile() && stat.uid === uid && (stat.mode & 0o777) === 0o600,
          "transfer file must be owned by the app user with mode 0600",
          "activation",
        );
        return await file.readFile("utf8");
      } finally {
        await file.close();
      }
    })();
    const receipts = await activateSignedPolicyOnSocketOwner(db, JSON.parse(input));
    // Publish only the completed list, atomically and without replacing an earlier result.
    const temporary = join(directory, `.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(receipts) + "\n", { mode: 0o600, flag: "wx" });
      await link(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
  };
  const handler = () => {
    if (active) return;
    active = true;
    void run()
      .then(() => {
        console.log("[signed-policy] activation receipt ready");
      })
      .catch((error: Error) => {
        console.error(
          "[signed-policy] activation blocked:",
          error instanceof BackfillBlock
            ? error.message
            : "check the protected files and runtime readiness",
        );
      })
      .finally(() => {
        active = false;
      });
  };
  process.on(signal, handler);
  return () => {
    process.off(signal, handler);
  };
}
