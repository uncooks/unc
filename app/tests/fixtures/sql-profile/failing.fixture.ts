import { PGlite } from "@electric-sql/pglite";
import { it } from "vitest";
it("deliberate profiler failure", async () => {
  const pg = new PGlite();
  try {
    await pg.query("select 1 as failing_body");
  } finally {
    await pg.close();
  }
  throw new Error("deliberate profiler failure");
});

import { createTestDatabase } from "../../helpers/db";
it("preserves the leaked-database guard", async () => {
  // Deliberately omit destruction: setup.ts must fail this test and clean it up.
  await createTestDatabase();
});
