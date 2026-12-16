import { warmEmbedModel } from "@/server/engine/memory/embedding/embed";
import { serverEnv } from "@/env/server";
import { assertAppSecretsKeyring } from "@/server/app-secrets";
import { assertGithubAppEnv } from "@/server/git/github-app/config";
import { getMcpJwtSecret } from "@/server/mcp/auth";
import { validatePublicOriginConfiguration } from "@/server/lib/public-origin";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { seedDevDataIfEnabled } from "@/server/db/dev-seed";

// One registration per process. `server.ts` calls `register()` before
// `app.prepare()`, and `prepare()` then runs Next's own instrumentation hook
// from the bundled copy of this module. That copy has its own module state, so
// without this guard it repeats the boot checks and loads a second bge session.
const g = globalThis as { __unc_registerNode?: Promise<void> };

// Tracing is started by `register()` before this module loads.
export function registerNode(): Promise<void> {
  g.__unc_registerNode ??= registerNodeOnce();
  return g.__unc_registerNode;
}

async function registerNodeOnce(): Promise<void> {
  validatePublicOriginConfiguration();
  serverEnv();
  assertAppSecretsKeyring();
  assertGithubAppEnv();
  getMcpJwtSecret();
  await ensureE2ePgliteBeforeDb();
  if (process.env.E2E_DB !== "pglite") {
    const { getDb } = await import("@/server/db/client");
    const { checkUpgrade } = await import("@/server/git/upgrade-state");
    const receipt = await checkUpgrade(getDb());
    if (receipt.converted) {
      const { installUpgradeHold } = await import("@/server/runtime/maintenance");
      installUpgradeHold(receipt.run);
    }
  }

  // Dev only (DEV_SEED=1, set by `pnpm dev:pglite`): populate the in-memory DB
  // with a known user + realistic projects/workflows/memories/tasks/events so
  // onboarding is skipped. No-op under Playwright/Vitest/production.
  await seedDevDataIfEnabled();

  // Pre-warm the bge session so the first memory search does not pay the model
  // load. Schedules an unref'd timer and returns immediately: the load freezes
  // the thread it runs on, so it must never sit between here and `Ready on`.

  warmEmbedModel();
}
