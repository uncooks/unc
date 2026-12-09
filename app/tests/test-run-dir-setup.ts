import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export default async function setup(): Promise<() => Promise<void>> {
  const runDir = await fs.mkdtemp(path.join(os.tmpdir(), "unc-vitest-"));
  process.env.UNC_TEST_RUN_DIR = runDir;
  return async () => {
    await fs.rm(runDir, { recursive: true, force: true }).catch(() => undefined);
  };
}
