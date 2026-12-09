import { afterAll, afterEach, beforeAll, beforeEach, onTestFinished } from "vitest";
import { mkdtempSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resetAuthForTests } from "@/server/auth/instance-cache";
import { resetServerEnvCache } from "@/env/server";
import { resetTaskStateStoreForTests } from "@/server/process-task-entity-store";
import { beginTestDatabaseOwner, endTestDatabaseOwner } from "./helpers/db-owner";
import { TEST_LOCAL_KBS_MASTER_KEY } from "./fixtures/kbs";
import { TEST_APP_SECRETS_KEYRING } from "./fixtures/app-secrets";

// Local storage refuses a root behind a symlink, and macOS's tmpdir is one.
const uploadsDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "unc-vitest-uploads-")));
process.env.UPLOADS_DIR = uploadsDir;
resetServerEnvCache();

beforeAll(() => {
  process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-32chars-min";
  process.env.E2E_DB = "vitest";
  process.env.LOCAL_KBS_MASTER_KEY = TEST_LOCAL_KBS_MASTER_KEY;
  process.env.APP_SECRETS_KEYRING = TEST_APP_SECRETS_KEYRING;
  resetServerEnvCache();
});

// Registered before any spec hook, so databases a spec's own `beforeEach`
// creates belong to the test. `onTestFinished` runs after every `afterEach`,
// even one that threw, so the release always happens before the next case.
beforeEach(() => {
  if (process.env.UPLOADS_DIR === undefined) {
    process.env.UPLOADS_DIR = uploadsDir;
    resetServerEnvCache();
  }
  const owner = beginTestDatabaseOwner();
  onTestFinished(async () => {
    const leaked = await endTestDatabaseOwner(owner);
    if (leaked > 0) {
      throw new Error(
        `${String(leaked)} test database(s) from createTestDatabase() were never passed to destroyTestDatabase()`,
      );
    }
  });
});

afterEach(async () => {
  const { resetUiHubForTests } = await import("@/server/ui/hub");
  resetAuthForTests();
  resetServerEnvCache();
  resetUiHubForTests();
  resetTaskStateStoreForTests();
});

afterAll(async () => {
  try {
    const { closeProdPool } = await import("@/server/db/client");
    await closeProdPool();
  } finally {
    await fs.rm(uploadsDir, { recursive: true, force: true });
  }
});
