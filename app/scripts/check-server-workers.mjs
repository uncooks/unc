// Fails the build when the production server bundles the mermaid parse worker.
//
// `server/diagrams/mermaid-check.ts` starts `mermaid-parse-worker.mts` from
// source so its resolve hook can swap `dompurify` for an inert stand-in. When
// Turbopack resolves the worker path statically, it emits a
// `[worker thread]-…mermaid-parse-worker…` chunk with DOMPurify inlined, the
// hook never fires, and valid diagrams are refused with
// "addHook is not a function".
//
// Usage: node scripts/check-server-workers.mjs [buildDir]   (default `.next`)
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

const buildDir = path.resolve(process.argv[2] ?? ".next");
const serverDir = path.join(buildDir, "server");

if (!existsSync(serverDir)) {
  console.error(`[check-server-workers] ${serverDir} does not exist: run next build first.`);
  process.exit(1);
}

const bundled = readdirSync(serverDir, { recursive: true }).filter((entry) => {
  const name = path.basename(String(entry));
  return name.includes("[worker thread]") && name.includes("mermaid-parse-worker");
});

if (bundled.length > 0) {
  for (const entry of bundled) {
    console.error(`[check-server-workers] bundled worker: ${path.join(serverDir, String(entry))}`);
  }
  console.error(
    "[check-server-workers] Turbopack bundled the mermaid parse worker, which bypasses its " +
      "DOMPurify stand-in. Keep `/* turbopackIgnore: true */` on `process.cwd()` in " +
      "WORKER_PATH (src/server/diagrams/mermaid-check.ts).",
  );
  process.exit(1);
}
