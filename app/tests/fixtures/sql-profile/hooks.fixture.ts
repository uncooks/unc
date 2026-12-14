import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
let pg: PGlite;
let release: () => void;
let late: Promise<object>;
beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
});
beforeEach(async () => {
  await Promise.resolve();
  await pg.query("select 1 as async_before_hook");
});
afterEach(async () => {
  await Promise.resolve();
  await pg.query("select 1 as async_after_hook");
});
afterAll(async () => {
  await pg.close();
});
it("originating body", async () => {
  await pg.query("select 1 as body_one");
  late = new Promise<void>((resolve) => {
    release = resolve;
  }).then(() => pg.query("select 1 as overlapping_late"));
});
it("next body", async () => {
  release();
  await late;
  expect((await pg.query("select 1 as body_two")).rows).toHaveLength(1);
});
