import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { GetBucketCorsCommand } from "@aws-sdk/client-s3";
import { afterAll, beforeAll, expect, it } from "vitest";
import { contentDisposition } from "@/server/storage/content-disposition";
import { PRIVATE_CACHE_CONTROL, type ObjectHeaders } from "@/server/storage/file-storage";
import { storedObjectHeaders } from "@/server/storage/serve";
import { createS3Fixture, describeS3 } from "../helpers/s3-fixture";

async function bytes(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function refused(url: URL | string): Promise<void> {
  const response = await fetch(url);
  expect(response.ok).toBe(false);
  expect([400, 403]).toContain(response.status);
  await response.arrayBuffer();
}

describeS3("S3 backend and presigned HTTP contract", () => {
  let fixture: ReturnType<typeof createS3Fixture>;
  const payload = Buffer.from("0123456789\nGarage bytes 雪\n");
  const headers: ObjectHeaders = storedObjectHeaders("artifact", {
    filename: "clip.mp4",
    mimeType: "video/mp4",
    artifactType: "video",
  });

  beforeAll(() => {
    fixture = createS3Fixture();
  });
  afterAll(async () => {
    await fixture.destroy();
  });

  it("puts an exact-length stream, stats, reads inclusive ranges, copies headers and deletes", async () => {
    const key = fixture.key("space 雪%+.mp4");
    const copy = fixture.key("copy");
    const result = await fixture.storage.put(key, Readable.from([payload]), {
      contentLength: payload.length,
      headers,
    });
    expect(result).toEqual({
      size: payload.length,
      sha256: createHash("sha256").update(payload).digest("hex"),
    });
    expect(await fixture.storage.stat(key)).toEqual({ size: payload.length });
    expect(await bytes(await fixture.storage.read(key))).toEqual(payload);
    expect(await bytes(await fixture.storage.read(key, { start: 2, end: 5 }))).toEqual(
      payload.subarray(2, 6),
    );
    await expect(
      fixture.storage.read(key, { start: payload.length, end: payload.length + 1 }),
    ).rejects.toMatchObject({ name: "InvalidRange" });
    await fixture.storage.copyWithin(key, copy);
    await fixture.storage.delete(key);
    await fixture.storage.delete(key);
    expect(await fixture.storage.stat(key)).toBeNull();
    expect(await bytes(await fixture.storage.read(copy))).toEqual(payload);
    const response = await fetch(
      await fixture.storage.signGet(copy, { ...headers, ttlSeconds: 60 }),
      {
        headers: { Range: "bytes=0-3" },
      },
    );
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Type")).toBe(headers.contentType);
    expect(response.headers.get("Content-Disposition")).toBe(headers.contentDisposition);
    expect(response.headers.get("Cache-Control")).toBe(headers.cacheControl);
    expect(await response.text()).toBe("0123");
    await fixture.storage.delete(copy);
    expect(await fixture.storage.stat(copy)).toBeNull();
    await expect(fixture.storage.read(key)).rejects.toMatchObject({ name: "NoSuchKey" });
  });

  it("stores an empty object and rejects missing length before starting a body", async () => {
    const empty = fixture.key("empty");
    expect(await fixture.storage.put(empty, Buffer.alloc(0), { contentLength: 0 })).toEqual({
      size: 0,
      sha256: createHash("sha256").digest("hex"),
    });
    expect(await fixture.storage.stat(empty)).toEqual({ size: 0 });
    const missing = fixture.key("missing-length");
    let started = false;
    const stream = new Readable({
      read() {
        started = true;
        this.push(null);
      },
    });
    try {
      await expect(
        fixture.storage.put(missing, stream, { contentLength: undefined as never }),
      ).rejects.toThrow("contentLength");
      expect(started).toBe(false);
      expect(await fixture.storage.stat(missing)).toBeNull();
    } finally {
      stream.destroy();
    }
  });

  it("aborts an in-flight single PUT without publishing a readable object", async () => {
    const key = fixture.key("aborted");
    const controller = new AbortController();
    let started!: () => void;
    const bodyStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let sent = false;
    const stream = new Readable({
      read() {
        if (!sent) {
          sent = true;
          this.push(Buffer.alloc(4096, 7));
          started();
        }
      },
    });
    const writing = fixture.storage.put(key, stream, {
      contentLength: 8 * 1024 * 1024,
      signal: controller.signal,
    });
    const rejected = expect(writing).rejects.toThrow();
    try {
      await bodyStarted;
      controller.abort();
      await rejected;
      expect(stream.destroyed).toBe(true);
      expect(await fixture.storage.stat(key)).toBeNull();
    } finally {
      controller.abort();
      stream.destroy();
      await writing.catch(() => undefined);
    }
  });

  it("uses the public host and signed overrides on 200; 206 returns stored headers", async () => {
    const key = fixture.key("headers");
    await fixture.storage.put(key, payload, { contentLength: payload.length, headers });
    const overrides = {
      contentType: "application/octet-stream",
      contentDisposition: contentDisposition("attachment", '雪 \"\\percent%\r\n.mp4'),
      cacheControl: "private, max-age=0, no-store",
      ttlSeconds: 60,
    };
    const url = new URL(await fixture.storage.signGet(key, overrides));
    expect(url.origin).toBe(new URL(fixture.config.publicEndpoint).origin);
    expect(url.origin).not.toBe(new URL(fixture.config.endpoint).origin);
    expect(decodeURIComponent(url.pathname)).toBe(`/${fixture.config.bucket}/${key}`);
    expect(url.searchParams.get("X-Amz-Credential")).toContain("/garage/s3/aws4_request");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("60");
    expect(url.searchParams.get("response-content-type")).toBe(overrides.contentType);
    expect(url.searchParams.get("response-content-disposition")).toBe(overrides.contentDisposition);
    expect(url.searchParams.get("response-cache-control")).toBe(overrides.cacheControl);
    expect(url.href).not.toContain(fixture.config.secretAccessKey);
    const full = await fetch(url);
    expect(full.status).toBe(200);
    expect(full.headers.get("Content-Type")).toBe(overrides.contentType);
    expect(full.headers.get("Content-Disposition")).toBe(overrides.contentDisposition);
    expect(full.headers.get("Cache-Control")).toBe(overrides.cacheControl);
    expect(full.headers.get("Content-Disposition")).not.toMatch(/[\r\n]/);
    expect(await full.arrayBuffer()).toEqual(new Uint8Array(payload).buffer);
    const partial = await fetch(url, { headers: { Range: "bytes=2-5" } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("Content-Range")).toBe(`bytes 2-5/${String(payload.length)}`);
    expect(partial.headers.get("Content-Length")).toBe("4");
    expect(partial.headers.get("Accept-Ranges")).toBe("bytes");
    expect(partial.headers.get("Content-Type")).toBe(headers.contentType);
    expect(partial.headers.get("Content-Disposition")).toBe(headers.contentDisposition);
    expect(partial.headers.get("Cache-Control")).toBe(PRIVATE_CACHE_CONTROL);
    expect(await partial.text()).toBe("2345");
  });

  it("denies unsigned GET, signature/query tampering and internal-host substitution", async () => {
    const key = fixture.key("private");
    await fixture.storage.put(key, payload, { contentLength: payload.length, headers });
    const signed = new URL(await fixture.storage.signGet(key, { ...headers, ttlSeconds: 60 }));
    const anonymous = new URL(signed);
    anonymous.search = "";
    await refused(anonymous);
    for (const [name, value] of [
      ["X-Amz-Signature", "0".repeat(64)],
      ["response-content-type", "text/html"],
      ["response-content-disposition", "inline; filename=changed.html"],
      ["response-cache-control", "public, max-age=3600"],
      ["X-Amz-Expires", "3600"],
    ] as const) {
      const changed = new URL(signed);
      changed.searchParams.set(name, value);
      await refused(changed);
    }
    const rewritten = new URL(signed.pathname + signed.search, fixture.config.endpoint);
    await refused(rewritten);
    const legitimate = await fetch(signed);
    expect(legitimate.status).toBe(200);
    expect(await legitimate.arrayBuffer()).toEqual(new Uint8Array(payload).buffer);
  });

  it("reuses a bearer URL before expiry and refuses a new seek after expiry", async () => {
    const key = fixture.key("expiry");
    await fixture.storage.put(key, payload, { contentLength: payload.length, headers });
    const url = new URL(await fixture.storage.signGet(key, { ...headers, ttlSeconds: 3 }));
    for (let i = 0; i < 2; i++) {
      const response = await fetch(url);
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    }
    const date = url.searchParams.get("X-Amz-Date");
    if (!date) throw new Error("Missing signing date");
    const signedAt = Date.parse(
      date.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"),
    );
    expect(Number.isFinite(signedAt)).toBe(true);
    // Garage runs in another process. Advance real time across its signing deadline.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, signedAt + 3250 - Date.now())));
    await refused(url);
    const seek = await fetch(url, { headers: { Range: "bytes=2-5" } });
    expect([400, 403]).toContain(seek.status);
    await seek.arrayBuffer();
    const renewed = await fetch(
      await fixture.storage.signGet(key, { ...headers, ttlSeconds: 60 }),
      {
        headers: { Range: "bytes=2-5" },
      },
    );
    expect(renewed.status).toBe(206);
    expect(await renewed.text()).toBe("2345");
  });

  it("allows fixture-origin CORS preflight and GET while refusing another origin's preflight", async () => {
    await expect(
      fixture.storage.ioClient.send(new GetBucketCorsCommand({ Bucket: fixture.config.bucket })),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });
    const key = fixture.key("cors");
    await fixture.storage.put(key, payload, { contentLength: payload.length, headers });
    const url = await fixture.storage.signGet(key, { ...headers, ttlSeconds: 60 });
    const allowed = await fetch(url, {
      method: "OPTIONS",
      headers: {
        Origin: fixture.corsOrigin,
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "range",
      },
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("Access-Control-Allow-Origin")).toBe(fixture.corsOrigin);
    expect(allowed.headers.get("Access-Control-Allow-Methods")).toContain("GET");
    expect(allowed.headers.get("Access-Control-Allow-Headers")?.toLowerCase()).toContain("range");
    await allowed.arrayBuffer();
    const response = await fetch(url, {
      headers: { Origin: fixture.corsOrigin, Range: "bytes=0-3" },
    });
    expect(response.status).toBe(206);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(fixture.corsOrigin);
    expect(response.headers.get("Access-Control-Expose-Headers")?.toLowerCase()).toContain(
      "content-range",
    );
    expect(response.headers.get("Vary")).toContain("Origin");
    expect(await response.text()).toBe("0123");
    const outsider = "https://refused.example.test";
    expect(outsider).not.toBe(fixture.corsOrigin);
    const denied = await fetch(url, {
      method: "OPTIONS",
      headers: { Origin: outsider, "Access-Control-Request-Method": "GET" },
    });
    expect(denied.status).toBe(403);
    // Garage error responses expose the error with ACAO *, but grant no preflight methods.
    expect(denied.headers.get("Access-Control-Allow-Methods")).toBeNull();
    await denied.arrayBuffer();
    const bearer = await fetch(url, { headers: { Origin: outsider } });
    expect(bearer.status).toBe(200);
    expect(bearer.headers.get("Access-Control-Allow-Origin")).toBeNull();
    await bearer.arrayBuffer();
  });
});
