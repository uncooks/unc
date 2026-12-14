import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

export const EXPORT_SPOOL_DIR = path.join(tmpdir(), "unc-export-spool");
export const EXPORT_SPOOL_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export async function sweepExportSpools(now = Date.now(), root = EXPORT_SPOOL_DIR): Promise<void> {
  const directory = await fs.opendir(root).catch((error: Error) => {
    if ("code" in error && error.code === "ENOENT") return null;
    throw error;
  });
  if (!directory) return;
  try {
    for (let inspected = 0; inspected < 100; inspected++) {
      const entry = await directory.read();
      if (!entry) break;
      if (!/^[0-9a-f-]{36}\.zip$/.test(entry.name) || !entry.isFile()) continue;
      const target = path.join(root, entry.name);
      const stat = await fs.lstat(target).catch(() => null);
      if (stat?.isFile() && stat.mtimeMs < now - EXPORT_SPOOL_MAX_AGE_MS)
        await fs.rm(target, { force: true }).catch(() => undefined);
    }
  } finally {
    await directory.close();
  }
}
const processState = globalThis as { __exportSpoolTimer?: ReturnType<typeof setInterval> };
export function startExportSpoolSweeper(): void {
  if (processState.__exportSpoolTimer || process.env.VITEST === "true") return;
  const sweep = () => {
    void sweepExportSpools().catch(() => undefined);
  };
  sweep();
  processState.__exportSpoolTimer = setInterval(sweep, 15 * 60 * 1000);
  processState.__exportSpoolTimer.unref();
}
