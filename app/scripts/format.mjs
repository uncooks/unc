#!/usr/bin/env node
/**
 * `pnpm format [paths...]` — oxfmt, run from the repo root.
 *
 * Two things make a bare `oxfmt` in package.json wrong here. oxfmt rejects any
 * path containing "..", so it cannot be pointed at docs/ from inside
 * app/ and has to run from the root. But pnpm runs scripts with the cwd set to
 * the package directory, so a path you type is relative to app/ while oxfmt
 * would resolve it against the root — `pnpm format tests/foo.test.ts` would
 * look for <root>/tests/foo.test.ts and find nothing.
 *
 * So paths are resolved against your actual cwd and rewritten root-relative.
 * With no path given, oxfmt formats the whole repo.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..", "..");
const oxfmt = path.join(root, "app", "node_modules", ".bin", "oxfmt");

const flags = [];
const paths = [];
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith("-")) {
    flags.push(arg);
  } else {
    paths.push(path.relative(root, path.resolve(process.cwd(), arg)));
  }
}

const result = spawnSync(oxfmt, [...flags, ...(paths.length > 0 ? paths : ["."])], {
  cwd: root,
  stdio: "inherit",
});

if (result.error) {
  process.stderr.write(`format: could not run oxfmt — ${result.error.message}\n`);
  process.exit(1);
}
process.exit(result.status ?? 1);
