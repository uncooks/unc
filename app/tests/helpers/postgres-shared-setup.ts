import { afterAll, vi } from "vitest";
import { setTestDb } from "@/server/db/client";
import { resetServerEnvCache } from "@/env/server";
import { resetWebhookRedeliverersForTests } from "@/server/git/webhook-delivery-recovery";

// Setup for the `postgres-shared` project of `vitest.postgres.config.mts`:
// specs there run one after another in one module graph per worker, so state a
// spec leaves behind reaches the next file. Runs after the spec's own
// `afterAll` (setup-file hooks are registered first and unwind last).
//
// Setup files run before each spec file is imported, so this snapshot is taken
// before any of the spec's module-level code touches `process.env`.
const envSnapshot: Record<string, string | undefined> = { ...process.env };

afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  setTestDb(null);
  resetWebhookRedeliverersForTests();
  for (const key of Object.keys(process.env)) {
    if (!(key in envSnapshot)) Reflect.deleteProperty(process.env, key);
  }
  for (const [key, value] of Object.entries(envSnapshot)) {
    if (value !== undefined) process.env[key] = value;
  }
  resetServerEnvCache();
});
