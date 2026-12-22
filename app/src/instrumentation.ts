import { assertKnownE2eDbMode } from "@/lib/e2e-mode";

/**
 * Next calls `register` for both Node and Edge builds. Node-only work (PGlite bootstrap)
 * must live in `instrumentation-node.ts` and must not load in the Edge bundle. The
 * hyphen is load-bearing: an extensionless `./x.node` specifier names a native addon
 * to Node's resolver, and tsx (4.23.6+) leaves it to Node.
 * @see https://nextjs.org/docs/app/guides/instrumentation
 */
export async function register(): Promise<void> {
  // Every e2e fixture gate trusts E2E_DB, so an unknown value must stop the
  // server rather than leave it half in test mode.
  assertKnownE2eDbMode();
  if (process.env.E2E_DB === "pglite" && process.env.NEXT_RUNTIME === "edge") {
    throw new Error(
      "E2E_DB=pglite requires the Node.js runtime. Edge cannot run PGlite bootstrap.",
    );
  }

  // In dev, `NEXT_RUNTIME` is often unset here; only the Edge bundle sets `edge`.
  if (process.env.NEXT_RUNTIME !== "edge") {
    // Before `instrumentation-node`: its imports load `pg`, which tracing must
    // patch on first require.
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Keep Node tracing out of Edge; start it before pg loads.
    const { startTracingSdk } = await import("@/server/tracing/sdk");
    startTracingSdk();
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Keep Node bootstrap out of Edge; pg must load only after tracing starts.
    const mod = await import("./instrumentation-node");
    await mod.registerNode();
  }
}
