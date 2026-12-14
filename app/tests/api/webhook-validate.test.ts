/**
 * Unit tests for `validateWebhookUrl` / `isValidHeaderName`
 * (server/api/webhook-validate.ts) — the write-time SSRF + header-name guard
 * used by outgoing webhook destination create/update.
 *
 * Note: this is a best-effort *literal* + well-known-name guard at write time,
 * distinct from `postTaskWebhook`'s DNS-resolution-time guard
 * (`isPrivateOrReservedIp` in network/public-address.ts, tested separately) which pins
 * the connection to the resolved IP. A caller could register a hostname that
 * resolves to a private IP only at fire time — that TOCTOU gap is closed by
 * the fire-time guard, not this one.
 */
import { describe, expect, it } from "vitest";
import {
  isValidCallbackAuthHeaderName,
  isValidCallbackAuthPair,
  isValidHeaderName,
  isValidHeaderValue,
  validateWebhookUrl,
} from "@/server/api/webhook-validate";

describe("validateWebhookUrl", () => {
  it("accepts a public https URL", () => {
    expect(validateWebhookUrl("https://example.com/webhook")).toEqual({ ok: true });
  });

  it("accepts a public http URL", () => {
    expect(validateWebhookUrl("http://example.com/webhook")).toEqual({ ok: true });
  });

  it.each([
    ["https://user@example.com/hook"],
    ["https://user:password@example.com/hook"],
    ["https://:password@example.com/hook"],
  ])("rejects URL userinfo without echoing it in the reason: %s", (raw) => {
    const result = validateWebhookUrl(raw);
    expect(result).toEqual({
      ok: false,
      reason: "webhookUrl must not contain username or password credentials",
    });
    expect(JSON.stringify(result)).not.toContain("password@");
  });

  it("rejects a malformed URL", () => {
    const r = validateWebhookUrl("not a url");
    expect(r.ok).toBe(false);
  });

  it.each([
    ["ftp://example.com/x"],
    ["javascript:alert(1)"],
    ["ws://example.com"],
    ["file:///etc/passwd"],
  ])("rejects non-http(s) scheme: %s", (raw) => {
    const r = validateWebhookUrl(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/http or https/);
  });

  it.each([["localhost"], ["foo.localhost"], ["internal.internal"], ["myhost.internal"]])(
    "rejects well-known-name host: %s",
    (host) => {
      const r = validateWebhookUrl(`https://${host}/x`);
      expect(r.ok).toBe(false);
    },
  );

  it.each([
    ["10.0.0.1", "10.0.0.0/8 private"],
    ["127.0.0.1", "loopback"],
    ["0.0.0.0", "this-host"],
    ["169.254.169.254", "link-local cloud metadata"],
    ["169.254.1.1", "link-local"],
    ["172.16.0.5", "172.16/12 private"],
    ["172.31.255.255", "172.16/12 private upper bound"],
    ["192.168.1.1", "192.168/16 private"],
    ["100.64.0.1", "CGNAT"],
    ["100.100.100.100", "CGNAT mid-range"],
  ])("rejects private/reserved IPv4 literal %s (%s)", (ip) => {
    const r = validateWebhookUrl(`http://${ip}/hook`);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/private|reserved/);
  });

  it.each([
    ["8.8.8.8"],
    ["1.1.1.1"],
    ["93.184.216.34"],
    ["172.32.0.1"], // just outside the 172.16/12 private range
    ["172.15.255.255"], // just below the 172.16/12 private range
  ])("accepts public IPv4 literal %s", (ip) => {
    expect(validateWebhookUrl(`http://${ip}/hook`)).toEqual({ ok: true });
  });

  it.each([
    ["[::1]", "loopback"],
    ["[::]", "unspecified"],
    ["[fe80::1]", "link-local"],
    ["[fc00::1]", "unique-local fc"],
    ["[fd12:3456::1]", "unique-local fd"],
  ])("rejects private/reserved IPv6 literal %s (%s)", (host) => {
    const r = validateWebhookUrl(`http://${host}/hook`);
    expect(r.ok).toBe(false);
  });

  it("accepts a public IPv6 literal", () => {
    expect(validateWebhookUrl("http://[2001:4860:4860::8888]/hook")).toEqual({ ok: true });
  });

  // `new URL(...)` ALWAYS canonicalizes an IPv4-mapped IPv6 literal to pure hex
  // groups before `validateWebhookUrl` sees `url.hostname` — e.g.
  // `[::ffff:169.254.169.254]` (the cloud metadata endpoint) becomes hostname
  // `[::ffff:a9fe:a9fe]`. `isPrivateIPv6` now decodes that hex-group form back
  // to the embedded v4 and rejects it, closing the SSRF bypass.
  it("rejects a v4-mapped IPv6 loopback [::ffff:127.0.0.1] (canonicalized to hex)", () => {
    expect(validateWebhookUrl("http://[::ffff:127.0.0.1]/hook").ok).toBe(false);
  });

  it("rejects a v4-mapped IPv6 cloud-metadata address [::ffff:169.254.169.254]", () => {
    expect(validateWebhookUrl("http://[::ffff:169.254.169.254]/hook").ok).toBe(false);
  });
});

describe("isValidHeaderName", () => {
  it.each([["X-Webhook-Secret"], ["Authorization"], ["X-Custom_Header.v1"], ["x"]])(
    "accepts valid header name: %s",
    (name) => {
      expect(isValidHeaderName(name)).toBe(true);
    },
  );

  it.each([
    ["Bad Header"], // space
    ["X-Bad:Header"], // colon
    ["X-Bad\r\nHeader"], // CRLF injection attempt
    [""], // empty
    ["X-Bad\nHeader"],
    ["héader"], // non-ASCII
  ])("rejects invalid header name: %j", (name) => {
    expect(isValidHeaderName(name)).toBe(false);
  });
});

describe("isValidHeaderValue", () => {
  it.each([
    ["Bearer secret"],
    ["opaque=value"],
    [""],
    ["visible ASCII ~!#$%&'*+-./:<=>?@[]^_`{|}"],
  ])("accepts a visible ASCII header value: %j", (value) => {
    expect(isValidHeaderValue(value)).toBe(true);
  });

  it.each([
    ["secret\n"],
    ["secret\r\nInjected: yes"],
    ["a\0b"],
    ["a\tb"],
    ["a\u007fb"],
    ["a\u0085b"],
    ["café"],
    ["emoji 😀"],
    ["price €"],
    ["line\u2028separator"],
  ])("rejects a non-visible-ASCII header value: %j", (value) => {
    expect(isValidHeaderValue(value)).toBe(false);
  });
});

describe("callback auth policy", () => {
  it.each([
    ["Accept-Charset"],
    ["Accept-Encoding"],
    ["Access-Control-Request-Headers"],
    ["Access-Control-Request-Method"],
    ["Access-Control-Request-Private-Network"],
    ["Connection"],
    ["Content-Length"],
    ["Cookie"],
    ["Cookie2"],
    ["Date"],
    ["DNT"],
    ["Expect"],
    ["Host"],
    ["Idempotency-Key"],
    ["Keep-Alive"],
    ["Origin"],
    ["Permissions-Policy"],
    ["Proxy-Authorization"],
    ["Proxy-Connection"],
    ["Referer"],
    ["Sec-Fetch-Site"],
    ["Set-Cookie"],
    ["TE"],
    ["Trailer"],
    ["Transfer-Encoding"],
    ["Upgrade"],
    ["Via"],
    ["X-HTTP-Method"],
    ["X-HTTP-Method-Override"],
    ["X-Method-Override"],
  ])("rejects a Fetch-forbidden or system-owned auth header: %s", (name) => {
    expect(isValidCallbackAuthHeaderName(name)).toBe(false);
  });

  it.each([["Authorization"], ["X-Webhook-Secret"], ["Api-Key"]])(
    "accepts an ordinary auth header: %s",
    (name) => {
      expect(isValidCallbackAuthHeaderName(name)).toBe(true);
    },
  );

  it("requires an absent pair or a valid nonempty pair", () => {
    expect(isValidCallbackAuthPair(null, null)).toBe(true);
    expect(isValidCallbackAuthPair(undefined, undefined)).toBe(true);
    expect(isValidCallbackAuthPair("Authorization", "Bearer token")).toBe(true);
    expect(isValidCallbackAuthPair("Authorization", null)).toBe(false);
    expect(isValidCallbackAuthPair(null, "Bearer token")).toBe(false);
    expect(isValidCallbackAuthPair("Authorization", "")).toBe(false);
    expect(isValidCallbackAuthPair("Content-Length", "10")).toBe(false);
  });
});
