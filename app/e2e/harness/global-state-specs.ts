/**
 * Specs that share process-global server state and therefore run one at a time.
 *
 * The external-origin health override (`e2e.setHealthOriginOverride`) is one
 * process-global value: `resolveUsableExternalPublicOrigin` has no caller
 * context to scope it by. A spec that sets it to `healthy` and a parallel spec
 * that resets it, or that asserts the server's own unhealthy loopback origin
 * (`E2E_SLACK_ORIGIN_SCENARIO`), break each other when workers run in
 * parallel, so these specs get their own Playwright project limited to one
 * worker. Cloud OAuth journeys also share one IdP and instance registration.
 *
 * Membership is derived from the source, not listed: a spec belongs here when
 * it, or any `e2e/helpers` module it imports (transitively), names one of the
 * markers below. A new spec that seeds a healthy origin through an existing
 * helper therefore joins the project without anyone remembering to add it.
 */
import fs from "node:fs";
import path from "node:path";

const MARKERS = [
  "setHealthOriginOverride",
  "E2E_SLACK_ORIGIN_SCENARIO",
  "FAKE_UNC_CLOUD_CONTROL_KEY_ENV",
];
const HELPER_IMPORT = /from\s+["']\.\.?\/(?:helpers\/)?([\w.-]+)["']/g;

function helperImports(source: string): string[] {
  return [...source.matchAll(HELPER_IMPORT)].map((match) => match[1] ?? "");
}

/** Basenames of the `e2e/*.spec.ts` files that touch process-global server state. */
export function globalServerStateSpecs(e2eDir: string): string[] {
  const helpersDir = path.join(e2eDir, "helpers");
  const helperCache = new Map<string, boolean>();
  const helperTouches = (name: string, seen: Set<string>): boolean => {
    const cached = helperCache.get(name);
    if (cached !== undefined) return cached;
    if (seen.has(name)) return false;
    seen.add(name);
    const file = path.join(helpersDir, name.endsWith(".ts") ? name : `${name}.ts`);
    if (!fs.existsSync(file)) return false;
    const source = fs.readFileSync(file, "utf8");
    const touches =
      MARKERS.some((marker) => source.includes(marker)) ||
      helperImports(source).some((next) => helperTouches(next, seen));
    helperCache.set(name, touches);
    return touches;
  };
  return fs
    .readdirSync(e2eDir)
    .filter((name) => name.endsWith(".spec.ts"))
    .filter((name) => {
      const source = fs.readFileSync(path.join(e2eDir, name), "utf8");
      return (
        MARKERS.some((marker) => source.includes(marker)) ||
        helperImports(source).some((helper) => helperTouches(helper, new Set()))
      );
    })
    .sort();
}

/** A `testMatch`/`testIgnore` pattern for exactly these spec basenames. */
export function specFilesPattern(names: readonly string[]): RegExp {
  if (names.length === 0) return /$^/;
  const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(?:^|[\\\\/])(?:${escaped.join("|")})$`);
}
