import { defineConfig } from "@playwright/test";

// This lane attaches to an already migrated fixture. It must not create or
// reset the database, restart the server, or recreate the inode-bound checkout.
export default defineConfig({
  testDir: ".",
  testMatch: "converted-park.case.ts",
  timeout: 150_000,
  workers: 1,
  retries: 0,
});
