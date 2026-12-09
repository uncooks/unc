import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { serverEnv } from "@/env/server";

let uploadsDir: string;

beforeAll(async () => {
  const value = process.env.UPLOADS_DIR;
  if (value === undefined) throw new Error("UPLOADS_DIR must exist before spec beforeAll hooks");
  uploadsDir = value;
  expect((await fs.stat(value)).isDirectory()).toBe(true);
});

afterEach(() => {
  delete process.env.UPLOADS_DIR;
});

describe("per-file upload fixtures", () => {
  it("owns a directory outside the checkout before any test runs", () => {
    expect(path.dirname(uploadsDir)).toBe(realpathSync(os.tmpdir()));
    expect(path.basename(uploadsDir)).toMatch(/^unc-vitest-uploads-/);
    expect(uploadsDir).not.toBe(path.resolve("uploads"));
    expect(serverEnv().UPLOADS_DIR).toBe(uploadsDir);
  });

  it.each([1, 2])(
    "restores the file root after case teardown deletes the env, pass %i",
    async () => {
      expect(process.env.UPLOADS_DIR).toBe(uploadsDir);
      expect(serverEnv().UPLOADS_DIR).toBe(uploadsDir);
      expect((await fs.stat(uploadsDir)).isDirectory()).toBe(true);
    },
  );
});
