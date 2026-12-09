import { PGlite } from "@electric-sql/pglite";
import { it } from "vitest";
it("independent second file", async () => {
  const pg = new PGlite();
  try {
    await pg.query("select 1 as second_file");
  } finally {
    await pg.close();
  }
});
