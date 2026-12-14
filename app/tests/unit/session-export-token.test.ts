import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { sweepExportSpools } from "@/server/engine/session-export-spool";
/**
 * Capability-token and disk-hygiene unit tests for
 * `server/engine/session-export.ts`.
 *
 * The module's whole reason to exist as a SIBLING of `server/engine/uploads.ts`
 * — rather than a reuse of it — is the audience claim: both mint HS256 tokens
 * from the same `MCP_SESSION_JWT_SECRET`, and this family additionally
 * authorizes a WRITE (the ZIP POST). If the two shapes were interchangeable, a
 * token handed to a runtime to read a task upload would also let it push
 * arbitrary bytes into `UPLOADS_DIR/session-exports/`. So the separation is
 * asserted in both directions, and the direction that does NOT hold today is
 * pinned as-is with the reasoning, not quietly skipped.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { signUploadToken, verifyUploadToken } from "@/server/engine/uploads";
import {
  isValidExportId,
  signSessionExportToken,
  verifySessionExportToken,
} from "@/server/engine/session-export";

beforeEach(() => {
  process.env.VITEST = "true";
});

describe("session-export capability tokens", () => {
  it("round-trips an exportId", async () => {
    const exportId = ulid();
    const token = await signSessionExportToken(exportId);
    await expect(verifySessionExportToken(token)).resolves.toEqual({ exportId });
  });

  it("rejects an upload-shaped token minted from the same secret", async () => {
    // `signUploadToken` produces a bare `{ sub }` with no `aud`. Without the
    // audience check in `verifySessionExportToken` this would verify happily,
    // and any runtime holding a read capability for an upload could POST a ZIP.
    const uploadToken = await signUploadToken(ulid());
    await expect(verifySessionExportToken(uploadToken)).resolves.toBeNull();
  });

  it("documents the asymmetry: verifyUploadToken does NOT check an audience", async () => {
    // Pinned, not endorsed. `verifyUploadToken` passes no `audience` option to
    // `jwtVerify`, so a session-export token verifies as an upload capability
    // for an upload whose id happens to equal the exportId. Harmless today only
    // because upload ids are UUIDv4 and export ids are ULIDs, so the namespaces
    // cannot collide — the check is missing, not unnecessary. If upload ids ever
    // become ULIDs this test is the tripwire.
    const exportId = ulid();
    const token = await signSessionExportToken(exportId);
    await expect(verifyUploadToken(token)).resolves.toEqual({ uploadId: exportId });
  });

  it("rejects an expired token", async () => {
    const exportId = ulid();
    // jose's `exp` has one-second granularity, so ask for a token that was
    // already dead when it was minted rather than sleeping the test out.
    const token = await signSessionExportToken(exportId, -60);
    await expect(verifySessionExportToken(token)).resolves.toBeNull();
  });

  it("rejects garbage, an empty string, and a token signed with another secret", async () => {
    await expect(verifySessionExportToken("")).resolves.toBeNull();
    await expect(verifySessionExportToken("not.a.jwt")).resolves.toBeNull();

    const exportId = ulid();
    process.env.MCP_SESSION_JWT_SECRET = "an-entirely-different-secret-value";
    const foreign = await signSessionExportToken(exportId);
    delete process.env.MCP_SESSION_JWT_SECRET;
    await expect(verifySessionExportToken(foreign)).resolves.toBeNull();
  });

  it("binds one token to exactly one exportId", async () => {
    // The routes compare `capability.exportId` to the path id; this asserts the
    // token itself carries no ambiguity for them to get wrong.
    const a = ulid();
    const b = ulid();
    const tokenA = await signSessionExportToken(a);
    const verified = await verifySessionExportToken(tokenA);
    expect(verified?.exportId).toBe(a);
    expect(verified?.exportId).not.toBe(b);
  });
});

describe("isValidExportId", () => {
  it("accepts what ulid() actually emits", () => {
    for (let i = 0; i < 500; i++) expect(isValidExportId(ulid())).toBe(true);
  });

  it("rejects every shape that could become a path", () => {
    // The predicate is the ONLY thing standing between a URL path segment and
    // `path.join`, which resolves `..` instead of rejecting it.
    for (const bad of [
      "",
      ".",
      "..",
      "../../pwned",
      "..%2f..%2fpwned",
      "a/b",
      "\\",
      "01ARZ3NDEKTSV4RRFFQ69G5FAV/../../pwned",
      "01ARZ3NDEKTSV4RRFFQ69G5FAV.zip",
      ".tmp-01ARZ3NDEKTSV4RRFFQ69G5FAV",
    ]) {
      expect(isValidExportId(bad), `${JSON.stringify(bad)} must be refused`).toBe(false);
    }
  });

  it("is anchored, so a trailing newline cannot smuggle a second line past it", () => {
    // `$` in JS matches before a final `\n` unless the pattern is `\n`-aware.
    // A regex that missed this would accept `<valid-ulid>\n../../pwned` in any
    // engine using `/m`, and accept a stray newline in every engine.
    expect(isValidExportId("01ARZ3NDEKTSV4RRFFQ69G5FAV\n")).toBe(false);
    expect(isValidExportId("\n01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBe(false);
  });

  it("holds to the Crockford alphabet and the exact length", () => {
    expect(isValidExportId("01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBe(true);
    // 25 and 27 chars.
    expect(isValidExportId("01ARZ3NDEKTSV4RRFFQ69G5FA")).toBe(false);
    expect(isValidExportId("01ARZ3NDEKTSV4RRFFQ69G5FAVV")).toBe(false);
    // Lowercase is not what `ulid()` emits.
    expect(isValidExportId("01arz3ndektsv4rrffq69g5fav")).toBe(false);
    // I, L, O and U are excluded from Crockford base32.
    for (const ch of ["I", "L", "O", "U"]) {
      expect(isValidExportId(`01ARZ3NDEKTSV4RRFFQ69G5FA${ch}`), ch).toBe(false);
    }
  });
});

describe("bounded export spool cleanup", () => {
  it("removes at most 100 stale ZIPs and preserves fresh, unknown and symlink entries", async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "unc-spool-test-"));
    try {
      const old = Array.from({ length: 102 }, () => `${randomUUID()}.zip`);
      for (const name of old) {
        const file = path.join(root, name);
        await fs.writeFile(file, "old");
        await fs.utimes(file, new Date(0), new Date(0));
      }
      const fresh = `${randomUUID()}.zip`;
      await fs.writeFile(path.join(root, fresh), "fresh");
      await fs.writeFile(path.join(root, "operator-file"), "keep");
      const link = `${randomUUID()}.zip`;
      await fs.symlink(path.join(root, "operator-file"), path.join(root, link));
      await sweepExportSpools(Date.now(), root);
      const first = await fs.readdir(root);
      expect(old.filter((name) => !first.includes(name)).length).toBeLessThanOrEqual(100);
      expect(first.filter((name) => old.includes(name)).length).toBeGreaterThanOrEqual(2);
      await sweepExportSpools(Date.now(), root);
      expect((await fs.readdir(root)).sort()).toEqual([fresh, "operator-file", link].sort());
      expect(await fs.readFile(path.join(root, "operator-file"), "utf8")).toBe("keep");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
