/**
 * Process-global override of the usable external public origin, used only by
 * the double-gated E2E seam. `resolveUsableExternalPublicOrigin` reads it, so
 * `/api/health` and every server path that needs an https origin agree.
 * `Symbol.for` keeps the value shared across Next.js route bundles.
 */
export const E2E_HEALTH_ORIGIN = "https://e2e-health.example.test";

export const e2eHealthOriginModeEnum = ["healthy", "unusable", "reset"] as const;
export type E2eHealthOriginMode = (typeof e2eHealthOriginModeEnum)[number];
type StoredMode = Exclude<E2eHealthOriginMode, "reset"> | null;

const STORE_KEY = Symbol.for("unc.e2e.health-origin-override");
type GlobalWithHealthOverride = typeof globalThis & { [STORE_KEY]?: StoredMode };

function store(): GlobalWithHealthOverride {
  return globalThis;
}

export function setE2eHealthOriginMode(mode: E2eHealthOriginMode): void {
  store()[STORE_KEY] = mode === "reset" ? null : mode;
}

export function getE2eHealthOriginMode(): StoredMode {
  return store()[STORE_KEY] ?? null;
}
