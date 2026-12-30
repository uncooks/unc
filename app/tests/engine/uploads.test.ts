import { uploadRefRanges } from "@/lib/upload-refs";
import { describe, expect, it, beforeAll, afterEach } from "vitest";
import {
  signUploadToken,
  verifyUploadToken,
  extractUploadIds,
  rewriteUploadMentions,
  rewriteUploadsToFileUrls,
  runtimeUploadUrl,
} from "@/server/engine/uploads";
import { resetServerEnvCache } from "@/env/server";

beforeAll(() => {
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-min-32-characters";
});

afterEach(() => {
  delete process.env.RUNTIME_UPLOAD_ORIGIN;
  delete process.env.UNC_PUBLIC_URL;
  resetServerEnvCache();
});

describe("extractUploadIds", () => {
  it("empty text → []", () => {
    expect(extractUploadIds("")).toEqual([]);
  });

  it("single mention", () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const text = `Check this [file](upload://${id})`;
    expect(extractUploadIds(text)).toEqual([id]);
  });

  it("multiple mentions", () => {
    const id1 = "550e8400-e29b-41d4-a716-446655440001";
    const id2 = "550e8400-e29b-41d4-a716-446655440002";
    const text = `[doc](upload://${id1}) and [image](upload://${id2})`;
    expect(extractUploadIds(text)).toEqual([id1, id2]);
  });

  it("mixed with non-upload links", () => {
    const uploadId = "550e8400-e29b-41d4-a716-446655440000";
    const text = `[file](upload://${uploadId}) [memory](memory://abc) [agent](agent://123) [file](file:///tmp/foo)`;
    expect(extractUploadIds(text)).toEqual([uploadId]);
  });

  it("keeps deterministic attachment refs within the runtime UUID contract", () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const text = `Attachment: evidence.txt\nupload://${id}`;
    expect(extractUploadIds(text)).toEqual([id]);
    const path = "/agent/demo/upload/1/core/evidence.txt";
    expect(rewriteUploadsToFileUrls(text, new Map([[id, path]]))).toBe(
      `Attachment: evidence.txt\nfile://${path}`,
    );
    for (const invalid of [
      `https://host/upload://${id}`,
      `upload://${id}-extra`,
      `upload://${id}suffix`,
      `upload://integration-attachment-${id}`,
      `upload://other-${id}`,
    ])
      expect(extractUploadIds(invalid)).toEqual([]);
  });

  it("malformed uuid ignored", () => {
    const text = `[bad](upload://not-a-uuid) [also-bad](upload://123)`;
    expect(extractUploadIds(text)).toEqual([]);
  });

  it("bare and titled refs", () => {
    const id1 = "550e8400-e29b-41d4-a716-446655440001";
    const id2 = "550e8400-e29b-41d4-a716-446655440002";
    const text = `[spec](upload://${id1} "spec.pdf") and upload://${id2}`;
    expect(extractUploadIds(text)).toEqual([id1, id2]);
  });

  it("case-insensitive upload:// detection", () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const text1 = `[file](UPLOAD://${id})`;
    const text2 = `[file](Upload://${id})`;
    expect(extractUploadIds(text1)).toEqual([id]);
    expect(extractUploadIds(text2)).toEqual([id]);
  });
});

describe("rewriteUploadsToFileUrls", () => {
  it("rewrites upload:// to file:// with relative path", () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const text = `[document](upload://${id})`;
    const map = new Map([[id, "/repos/agents/42/demo/upload/123/id/document.pdf"]]);
    const result = rewriteUploadsToFileUrls(text, map);
    expect(result).toBe(`[document](file:///repos/agents/42/demo/upload/123/id/document.pdf)`);
  });

  it("preserve [label] part", () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const text = `[My Important Doc](upload://${id})`;
    const map = new Map([[id, "/repos/agents/42/demo/upload/1/id/file.pdf"]]);
    const result = rewriteUploadsToFileUrls(text, map);
    expect(result).toBe(`[My Important Doc](file:///repos/agents/42/demo/upload/1/id/file.pdf)`);
  });

  it("preserve surrounding text", () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const text = `Before [doc](upload://${id}) after`;
    const map = new Map([[id, "/repos/agents/42/demo/upload/1/id/file.txt"]]);
    const result = rewriteUploadsToFileUrls(text, map);
    expect(result).toBe(`Before [doc](file:///repos/agents/42/demo/upload/1/id/file.txt) after`);
  });

  it("leave unmapped ids alone", () => {
    const id1 = "550e8400-e29b-41d4-a716-446655440001";
    const id2 = "550e8400-e29b-41d4-a716-446655440002";
    const text = `[found](upload://${id1}) [notfound](upload://${id2})`;
    const map = new Map([[id1, "/repos/agents/42/demo/upload/1/id/found.txt"]]);
    const result = rewriteUploadsToFileUrls(text, map);
    expect(result).toBe(
      `[found](file:///repos/agents/42/demo/upload/1/id/found.txt) [notfound](upload://${id2})`,
    );
  });

  it("rewrites a titled ref and keeps its title", () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const text = `[spec](upload://${id} "spec.pdf")`;
    const map = new Map([[id, "/repos/agents/42/demo/upload/1/id/spec.pdf"]]);
    expect(rewriteUploadsToFileUrls(text, map)).toBe(
      `[spec](file:///repos/agents/42/demo/upload/1/id/spec.pdf "spec.pdf")`,
    );
  });

  it("rewrites a bare ref", () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const text = `See upload://${id}.`;
    const map = new Map([[id, "/repos/agents/42/demo/upload/1/id/a.txt"]]);
    expect(rewriteUploadsToFileUrls(text, map)).toBe(
      "See file:///repos/agents/42/demo/upload/1/id/a.txt.",
    );
  });

  it("looks up an uppercase id by its lowercase key", () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const map = new Map([[id, "/u/a.txt"]]);
    expect(rewriteUploadsToFileUrls(`upload://${id.toUpperCase()}`, map)).toBe("file:///u/a.txt");
  });

  it("multiple replacements in one text", () => {
    const id1 = "550e8400-e29b-41d4-a716-446655440001";
    const id2 = "550e8400-e29b-41d4-a716-446655440002";
    const text = `[a](upload://${id1}) and [b](upload://${id2})`;
    const map = new Map([
      [id1, "/repos/agents/42/demo/upload/1/a/a.txt"],
      [id2, "/repos/agents/42/demo/upload/1/b/b.txt"],
    ]);
    const result = rewriteUploadsToFileUrls(text, map);
    expect(result).toBe(
      `[a](file:///repos/agents/42/demo/upload/1/a/a.txt) and [b](file:///repos/agents/42/demo/upload/1/b/b.txt)`,
    );
  });
});

describe("uploadRefRanges", () => {
  const id = "550e8400-e29b-41d4-a716-446655440000";

  it.each([
    ["labelled", `See [file](upload://${id}) here`],
    ["titled", `See [file](upload://${id} "spec.pdf") here`],
    ["bare", `See upload://${id} here`],
    ["bare autolink", `See <upload://${id}> here`],
    ["bare at the start", `upload://${id} here`],
    ["bare at the end", `See upload://${id}`],
  ])("covers exactly the URL of a %s ref", (_name, text) => {
    const ranges = uploadRefRanges(text);
    expect(ranges).toHaveLength(1);
    const range = ranges[0];
    if (!range) throw new Error("expected one range");
    expect(text.slice(range.start, range.end)).toBe(`upload://${id}`);
    expect(range.id).toBe(id);
  });

  it("lowercases the id", () => {
    expect(uploadRefRanges(`upload://${id.toUpperCase()}`).map((range) => range.id)).toEqual([id]);
  });

  it.each([
    ["inside another URL", `https://example.com/upload://${id}`],
    ["after a scheme separator", `x:upload://${id}`],
    ["glued to a word", `fooupload://${id}`],
    ["with a longer id", `upload://${id}0`],
    ["with a trailing segment", `upload://${id}-x`],
    ["with a short id", "upload://550e8400-e29b-41d4-a716-44665544000"],
  ])("refuses an upload URL %s", (_name, text) => {
    expect(uploadRefRanges(text)).toEqual([]);
  });

  it("finds every form in one text, in order", () => {
    const a = "550e8400-e29b-41d4-a716-446655440001";
    const b = "550e8400-e29b-41d4-a716-446655440002";
    const c = "550e8400-e29b-41d4-a716-446655440003";
    const text = `[a](upload://${a}) then [b](upload://${b} "B") then upload://${c}`;
    expect(uploadRefRanges(text).map((range) => range.id)).toEqual([a, b, c]);
  });
});

describe("rewriteUploadMentions", () => {
  it("points labelled, titled and bare refs at the new ids and leaves unknown ids", () => {
    const a = "550e8400-e29b-41d4-a716-446655440001";
    const b = "550e8400-e29b-41d4-a716-446655440002";
    const c = "550e8400-e29b-41d4-a716-446655440003";
    const unknown = "550e8400-e29b-41d4-a716-446655440009";
    const newA = "660e8400-e29b-41d4-a716-446655440001";
    const newB = "660e8400-e29b-41d4-a716-446655440002";
    const newC = "660e8400-e29b-41d4-a716-446655440003";
    const map = new Map([
      [a, newA],
      [b, newB],
      [c, newC],
    ]);
    const text = `[a](upload://${a}) [b](upload://${b} "b.pdf") upload://${c} upload://${unknown}`;
    expect(rewriteUploadMentions(text, map)).toBe(
      `[a](upload://${newA}) [b](upload://${newB} "b.pdf") upload://${newC} upload://${unknown}`,
    );
  });
});

describe("signUploadToken / verifyUploadToken", () => {
  it("round-trip returns uploadId", async () => {
    const uploadId = "550e8400-e29b-41d4-a716-446655440000";
    const token = await signUploadToken(uploadId);
    const result = await verifyUploadToken(token);
    expect(result).not.toBeNull();
    expect(result?.uploadId).toBe(uploadId);
  });

  it("expired token returns null", async () => {
    const uploadId = "550e8400-e29b-41d4-a716-446655440000";
    const token = await signUploadToken(uploadId, 0); // 0 second TTL
    // Wait a bit to ensure expiration
    await new Promise((r) => setTimeout(r, 100));
    const result = await verifyUploadToken(token);
    expect(result).toBeNull();
  });

  it("tampered token returns null", async () => {
    const uploadId = "550e8400-e29b-41d4-a716-446655440000";
    const token = await signUploadToken(uploadId);
    // Flip a character in the token
    const tampered = token.slice(0, -5) + "xxxxx";
    const result = await verifyUploadToken(tampered);
    expect(result).toBeNull();
  });

  it("invalid token format returns null", async () => {
    const result = await verifyUploadToken("not-a-valid-jwt");
    expect(result).toBeNull();
  });
});

describe("runtimeUploadUrl", () => {
  const uploadId = "550e8400-e29b-41d4-a716-446655440000";

  it("prefers the runtime-only origin and mints a scoped token", async () => {
    process.env.RUNTIME_UPLOAD_ORIGIN = "https://runtime.internal/";
    process.env.UNC_PUBLIC_URL = "https://public.example";
    resetServerEnvCache();

    const value = new URL(await runtimeUploadUrl(uploadId));
    expect(value.origin).toBe("https://runtime.internal");
    expect(value.pathname).toBe(`/api/upload/${uploadId}`);
    expect((await verifyUploadToken(value.searchParams.get("token") ?? ""))?.uploadId).toBe(
      uploadId,
    );
  });

  it("falls back through UNC_PUBLIC_URL to loopback", async () => {
    process.env.UNC_PUBLIC_URL = "https://public.example/";
    resetServerEnvCache();
    expect(await runtimeUploadUrl(uploadId)).toMatch(/^https:\/\/public\.example\/api\/upload\//);

    delete process.env.UNC_PUBLIC_URL;
    resetServerEnvCache();
    expect(await runtimeUploadUrl(uploadId)).toMatch(/^http:\/\/localhost:3000\/api\/upload\//);
  });
});
