import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { appUrlToUncRef, parseAppEntityUrl } from "@/lib/app-url-ref";
import {
  documentPath,
  documentRevisionPath,
  isUnknownPagePath,
  orgPath,
  parseEntityPath,
  projectPath,
  taskPath,
  withActingTaskContext,
} from "@/lib/entity-urls";
import {
  accountSlugFieldSchema,
  isReservedAccountSlug,
  projectSlugFieldSchema,
  RESERVED_ACCOUNT_SLUGS,
  SLUG_REGEX,
} from "@/lib/slug-regex";
import { normalizeAccountSlug } from "@/lib/account-slug";
import { slugFromRepositoryUrl, slugifyHandle } from "@/lib/slugify-handle";
import {
  externalUrlFor,
  hrefFor,
  isDisabledTenantHost,
  isTenantOrigin,
  parseAppUrl,
  parseTenantHost,
  subdomainsEnabled,
  toCanonicalPath,
} from "@/lib/tenant-host";
import { GLOBAL_ROUTE_SEGMENTS } from "@/lib/global-route-segments";
import { getTenantHostBridge, setTenantHostBridge } from "@/lib/tenant-host-bridge";
import { TenantHostProvider, useCanonicalPathname, useEntityUrls } from "@/contexts/tenant-host";

vi.mock("next/navigation", () => ({ usePathname: () => "/web/42" }));

function staticAppSegments(root: URL): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !/^[\[_]/.test(entry.name))
    .flatMap((entry) =>
      /^[(@]/.test(entry.name) ? staticAppSegments(new URL(`${entry.name}/`, root)) : [entry.name],
    );
}

describe("tenant URL policy", () => {
  const policy = { canonicalOrigin: "https://unc.test", subdomains: true };
  const disabled = { ...policy, subdomains: false };
  const sameTenant = { policy, tenantSlug: "acme" };
  const target = { accountSlug: "acme", canonicalPath: "/acme/web/42?planId=p#note" };

  it("is opt-in and rejects loopback/IP and dotless public hostnames at startup", () => {
    for (const host of ["localhost", "127.0.0.1", "192.0.2.1", "[::1]", "[2001:db8::1]", "local"]) {
      const UNC_PUBLIC_URL = `http://${host}:8080`;
      expect(subdomainsEnabled({ UNC_ACCOUNT_SUBDOMAINS: false, UNC_PUBLIC_URL })).toBe(false);
      expect(() => subdomainsEnabled({ UNC_ACCOUNT_SUBDOMAINS: true, UNC_PUBLIC_URL })).toThrow(
        "UNC_ACCOUNT_SUBDOMAINS requires UNC_PUBLIC_URL with a dotted DNS hostname",
      );
    }
    expect(
      subdomainsEnabled({ UNC_ACCOUNT_SUBDOMAINS: true, UNC_PUBLIC_URL: policy.canonicalOrigin }),
    ).toBe(true);
    expect(parseTenantHost("acme.unc.test", disabled)).toBeNull();
    expect(isTenantOrigin("https://acme.unc.test", disabled)).toBe(false);
    expect(parseAppUrl("https://acme.unc.test/web/42", disabled)).toBeNull();
    expect(hrefFor(target, { policy: disabled, tenantSlug: "acme" })).toBe(target.canonicalPath);
    expect(externalUrlFor(target, disabled, disabled.canonicalOrigin)).toBe(
      disabled.canonicalOrigin + target.canonicalPath,
    );
  });

  it("matches exactly one eligible label with the canonical port", () => {
    expect(parseTenantHost("AcMe.UNC.TEST:443", policy)).toBe("acme");
    const portPolicy = { ...policy, canonicalOrigin: "http://unc.test:8080" };
    expect(parseTenantHost("acme.unc.test:8080", portPolicy)).toBe("acme");
    expect(parseTenantHost("acme.unc.test", portPolicy)).toBeNull();
    expect(parseTenantHost(`${"a".repeat(63)}.unc.test`, policy)).toBe("a".repeat(63));
    for (const host of [
      null,
      "unc.test",
      "acme.unc.test:8443",
      "7.unc.test",
      "7-playwright.unc.test",
      "docs.unc.test",
      "acme.nested.unc.test",
      "acme.unc.test.evil.test",
      "acme.unc.test/",
      "x@acme.unc.test",
      "acme.unc.test\n",
      `${"a".repeat(64)}.unc.test`,
    ]) {
      expect(parseTenantHost(host, policy), host ?? "<missing>").toBeNull();
    }
    expect(isTenantOrigin("https://acme.unc.test", policy)).toBe(true);
    expect(isTenantOrigin("http://acme.unc.test", policy)).toBe(false);
    expect(isTenantOrigin("https://acme.unc.test/path", policy)).toBe(false);
  });

  it("blocks only eligible tenant hosts on the canonical port when subdomains are disabled", () => {
    expect(isDisabledTenantHost("acme.unc.test", disabled)).toBe(true);
    expect(isDisabledTenantHost("AcMe.UNC.TEST:443", disabled)).toBe(true);
    expect(isDisabledTenantHost("acme.unc.test", policy)).toBe(false);
    for (const host of [
      null,
      "unc.test",
      "7.unc.test",
      "7-playwright.unc.test",
      "www.unc.test",
      "acme.unc.test:8443",
      "acme.nested.unc.test",
    ]) {
      expect(isDisabledTenantHost(host, disabled), host ?? "<missing>").toBe(false);
    }

    expect(
      isDisabledTenantHost("acme.localhost:8080", {
        ...disabled,
        canonicalOrigin: "http://localhost:8080",
      }),
    ).toBe(false);
    expect(
      isDisabledTenantHost("acme.192.0.2.1:8080", {
        ...disabled,
        canonicalOrigin: "http://192.0.2.1:8080",
      }),
    ).toBe(false);
  });

  it("canonicalizes browser entity paths without changing root, globals or dotted files", () => {
    expect(toCanonicalPath("/web/42", "acme")).toBe("/acme/web/42");
    expect(toCanonicalPath("/acme/42", "acme")).toBe("/acme/acme/42");
    expect(toCanonicalPath("/docs/42", "acme")).toBe("/acme/docs/42");
    for (const path of [
      "/",
      "/?next=1",
      "/favicon.ico",
      "/robots.txt",
      "/_next/image",
      "/login",
      "/api/x",
      "/.well-known/x",
      "/ws",
    ]) {
      expect(toCanonicalPath(path, "acme"), path).toBe(path);
    }
  });

  it("builds same-tenant, cross-tenant, apex and legacy fallback links", () => {
    expect(hrefFor(target, sameTenant)).toBe("/web/42?planId=p#note");
    expect(hrefFor(target, { policy, tenantSlug: "beta" })).toBe(
      "https://acme.unc.test/web/42?planId=p#note",
    );
    expect(hrefFor(target, { policy, tenantSlug: null })).toBe(target.canonicalPath);
    expect(externalUrlFor(target, policy, policy.canonicalOrigin)).toBe(
      "https://acme.unc.test/web/42?planId=p#note",
    );
    expect(externalUrlFor(target, policy, "https://192.0.2.1")).toBe(
      "https://192.0.2.1/acme/web/42?planId=p#note",
    );

    for (const legacy of [
      { accountSlug: "docs", canonicalPath: "/docs/web/42" },
      { accountSlug: "a".repeat(64), canonicalPath: `/${"a".repeat(64)}/web/42` },
      { accountSlug: "acme", canonicalPath: "/acme/login/42" },
    ]) {
      const apex = policy.canonicalOrigin + legacy.canonicalPath;
      expect(hrefFor(legacy, sameTenant)).toBe(apex);
      expect(externalUrlFor(legacy, policy, policy.canonicalOrigin)).toBe(apex);
    }
  });

  it("reads either spelling without admitting credentials, preview or foreign URLs", () => {
    for (const origin of ["https://unc.test", "https://acme.unc.test"]) {
      const href = hrefFor(target, {
        policy,
        tenantSlug: parseTenantHost(new URL(origin).host, policy),
      });
      expect(parseAppUrl(new URL(href, origin), policy)).toEqual({
        origin,
        canonicalPath: "/acme/web/42",
      });
    }
    for (const url of [
      "https://user@acme.unc.test/web/42",
      "https://user:pass@unc.test/acme/web/42",
      "https://7-playwright.unc.test/web/42",
      "https://acme.unc.test.evil.test/web/42",
      "https://acme.unc.test:8443/web/42",
      "blob:https://unc.test/acme/web/42",
    ]) {
      expect(parseAppUrl(url, policy), url).toBeNull();
    }
    expect(parseAppUrl("https://acme.unc.test/login", policy)?.canonicalPath).toBe("/login");
  });

  it("provides contextual builders and canonical pathname to client components", () => {
    function Probe() {
      const urls = useEntityUrls();
      const path = useCanonicalPathname();
      return createElement("a", { href: urls.taskPath("acme", "web", 42) }, path);
    }
    expect(
      renderToStaticMarkup(createElement(TenantHostProvider, sameTenant, createElement(Probe))),
    ).toBe('<a href="/web/42">/acme/web/42</a>');

    setTenantHostBridge(sameTenant);
    expect(getTenantHostBridge()).toBe(sameTenant);
    setTenantHostBridge(null);
    expect(getTenantHostBridge()).toBeNull();
  });

  it("pins global first segments to app routes, public folders and explicit extras", () => {
    const app = staticAppSegments(new URL("../../src/app/", import.meta.url));
    const publicPaths = readdirSync(new URL("../../public/", import.meta.url)).filter(
      (name) => !name.includes("."),
    );
    expect([...GLOBAL_ROUTE_SEGMENTS].toSorted()).toEqual(
      [...new Set([...app, ...publicPaths, "_next", "oauth", "ws"])].toSorted(),
    );
    for (const name of GLOBAL_ROUTE_SEGMENTS) {
      if (!SLUG_REGEX.test(name)) continue;
      expect(RESERVED_ACCOUNT_SLUGS.has(name), name).toBe(true);
      expect(projectSlugFieldSchema().safeParse(name).success, name).toBe(false);
    }
    expect(projectSlugFieldSchema().safeParse("docs").success).toBe(true);
  });
});

describe("app-url-ref", () => {
  const ORIGIN = "https://unc.test";
  const POLICY = { canonicalOrigin: ORIGIN, subdomains: false };
  const CONTEXT = { policy: POLICY, accountSlug: "acme" };
  const REVISION = "revision_01J8ZK7Q4N3M2V5X6Y7Z8A9B0C";

  describe("appUrlToUncRef", () => {
    it("accepts a tenant short path only for the current account and when enabled", () => {
      const url = "https://acme.unc.test/web/documents/doc_7";
      const on = { ...CONTEXT, policy: { ...POLICY, subdomains: true } };
      expect(appUrlToUncRef(url, on)).toEqual({ kind: "ref", href: "unc://web/document/7" });
      expect(appUrlToUncRef(url, CONTEXT)).toBeNull();
      expect(appUrlToUncRef(url, { ...on, accountSlug: "beta" })).toBeNull();
      expect(parseAppEntityUrl("https://acme.unc.test/api/web/7", on.policy)).toBeNull();
    });
    it("converts a task URL to its task ref", () => {
      expect(appUrlToUncRef(`${ORIGIN}/acme/web/42`, CONTEXT)).toEqual({
        kind: "ref",
        href: "unc://web/task/42",
      });
    });

    it("converts a document URL to its document ref", () => {
      expect(appUrlToUncRef(`${ORIGIN}/acme/web/documents/doc_7`, CONTEXT)).toEqual({
        kind: "ref",
        href: "unc://web/document/7",
      });
    });

    it("returns a lookup for a revision URL, since the ref needs the version", () => {
      expect(
        appUrlToUncRef(`${ORIGIN}/acme/web/documents/doc_7/revisions/${REVISION}`, CONTEXT),
      ).toEqual({
        kind: "documentRevision",
        lookup: { accountSlug: "acme", projectSlug: "web", documentSeq: 7, revisionId: REVISION },
      });
    });

    it("refuses a foreign origin carrying a valid path", () => {
      for (const url of [
        "https://evil.test/acme/web/42",
        "https://unc.test.evil.test/acme/web/42",
        "http://unc.test/acme/web/42",
        "https://unc.test:8443/acme/web/42",
      ]) {
        expect(appUrlToUncRef(url, CONTEXT)).toBeNull();
      }
    });

    it("refuses a URL for another account", () => {
      expect(appUrlToUncRef(`${ORIGIN}/other/web/42`, CONTEXT)).toBeNull();
      expect(appUrlToUncRef(`${ORIGIN}/other/web/documents/doc_7`, CONTEXT)).toBeNull();
    });

    it("refuses a URL with credentials", () => {
      expect(appUrlToUncRef("https://user@unc.test/acme/web/42", CONTEXT)).toBeNull();
      expect(appUrlToUncRef("https://user:pw@unc.test/acme/web/42", CONTEXT)).toBeNull();
    });

    it("refuses any other query parameter and any hash", () => {
      for (const suffix of ["?tab=plan", "?actingTaskId=t1&tab=plan", "#comments", "?planId=p#x"]) {
        expect(appUrlToUncRef(`${ORIGIN}/acme/web/42${suffix}`, CONTEXT)).toBeNull();
      }
    });

    it("drops actingTaskId and planId", () => {
      for (const suffix of ["?actingTaskId=task_1", "?planId=plan_1", "?actingTaskId=a&planId=b"]) {
        expect(appUrlToUncRef(`${ORIGIN}/acme/web/42${suffix}`, CONTEXT)).toEqual({
          kind: "ref",
          href: "unc://web/task/42",
        });
      }
      expect(
        appUrlToUncRef(
          `${ORIGIN}/acme/web/documents/doc_7/revisions/${REVISION}?actingTaskId=task_1`,
          CONTEXT,
        ),
      ).toMatchObject({ kind: "documentRevision" });
    });

    it("refuses non-entity and non-canonical paths", () => {
      for (const path of ["/acme", "/acme/web", "/acme/web/042", "/acme/web/documents/doc_07"]) {
        expect(appUrlToUncRef(`${ORIGIN}${path}`, CONTEXT)).toBeNull();
      }
      expect(appUrlToUncRef("not a url", CONTEXT)).toBeNull();
      expect(appUrlToUncRef("javascript:alert(1)", CONTEXT)).toBeNull();
    });

    it("refuses a project slug that has no ref spelling", () => {
      // `Web` is a valid URL segment, but a ref project slug is lowercase.
      expect(appUrlToUncRef(`${ORIGIN}/acme/Web/42`, CONTEXT)).toBeNull();
      expect(
        appUrlToUncRef(`${ORIGIN}/acme/Web/documents/doc_7/revisions/${REVISION}`, CONTEXT),
      ).toBeNull();
    });
  });

  describe("parseAppEntityUrl", () => {
    it("keeps every query parameter significant unless the caller names it", () => {
      expect(parseAppEntityUrl(`${ORIGIN}/acme/web/42?actingTaskId=t`, POLICY)).toBeNull();
      expect(parseAppEntityUrl(`${ORIGIN}/acme/web/42?&`, POLICY)).toBeNull();
      expect(parseAppEntityUrl(`${ORIGIN}/acme/web/42`, POLICY)).toMatchObject({ kind: "task" });
    });
  });
});

describe("entity-urls", () => {
  describe("entity-urls path builders", () => {
    it("builds the human-readable scheme", () => {
      expect(orgPath("acme")).toBe("/acme");
      expect(projectPath("acme", "web")).toBe("/acme/web");
      expect(taskPath("acme", "web", 42)).toBe("/acme/web/42");
      expect(taskPath("acme", "web", "42")).toBe("/acme/web/42");
      expect(documentPath("acme", "web", 7)).toBe("/acme/web/documents/doc_7");
      expect(documentPath("acme", "web", "doc_7")).toBe("/acme/web/documents/doc_7");
      expect(documentRevisionPath("acme", "web", 7, "revision_ABC")).toBe(
        "/acme/web/documents/doc_7/revisions/revision_ABC",
      );
      expect(withActingTaskContext(documentPath("acme", "web", 7), "task/id")).toBe(
        "/acme/web/documents/doc_7?actingTaskId=task%2Fid",
      );
      expect(
        withActingTaskContext(documentRevisionPath("acme", "web", 7, "revision_ABC"), "task_123"),
      ).toBe("/acme/web/documents/doc_7/revisions/revision_ABC?actingTaskId=task_123");
      // A fragment survives the query string being added ahead of it.
      expect(withActingTaskContext("/acme/web/documents/doc_7#top", "task_123")).toBe(
        "/acme/web/documents/doc_7?actingTaskId=task_123#top",
      );
    });
  });

  describe("reserved account slugs", () => {
    it("flags every real top-level route name", () => {
      for (const s of [
        "account",
        "home",
        "login",
        "onboarding",
        "mcp",
        "claim",
        "invitations",
        "api",
      ]) {
        expect(isReservedAccountSlug(s)).toBe(true);
        expect(RESERVED_ACCOUNT_SLUGS.has(s)).toBe(true);
      }
    });

    // Served by nginx ahead of this app, so the app never sees the request — but
    // an account holding one of these slugs would still be unreachable.
    it("flags the paths served off-app on the same origin", () => {
      for (const s of ["docs", "price", "lib"]) {
        expect(isReservedAccountSlug(s)).toBe(true);
      }
    });

    it("is case-insensitive", () => {
      expect(isReservedAccountSlug("API")).toBe(true);
      expect(isReservedAccountSlug("Account")).toBe(true);
    });

    it("allows ordinary slugs (including dropped `orgs`)", () => {
      for (const s of ["acme", "web", "orgs", "my-team", "projects"]) {
        expect(isReservedAccountSlug(s)).toBe(false);
      }
    });

    it("rejects reserved and overlength account names without truncating form input", () => {
      const schema = accountSlugFieldSchema();
      for (const name of RESERVED_ACCOUNT_SLUGS) {
        expect(schema.safeParse(name).success, name).toBe(false);
      }
      expect(schema.safeParse("acme").success).toBe(true);
      expect(schema.safeParse("Not A Slug").success).toBe(false);
      expect(schema.parse(normalizeAccountSlug(" Résumé / v2 "))).toBe("resume-v2");
      expect(schema.safeParse("a".repeat(63)).success).toBe(true);
      expect(schema.safeParse(normalizeAccountSlug("A".repeat(64))).success).toBe(false);
      expect(slugifyHandle("A".repeat(129))).toBe("a".repeat(128));
      // A repository-derived suggestion stays within the project slug bound.
      expect(slugFromRepositoryUrl(`https://github.com/acme/${"a".repeat(200)}.git`)).toBe(
        "a".repeat(128),
      );
      expect(slugFromRepositoryUrl(`https://github.com/acme/${"a".repeat(127)}-b`)).toBe(
        "a".repeat(127),
      );
    });
  });

  describe("parseEntityPath", () => {
    it("round-trips every path the builders produce", () => {
      expect(parseEntityPath(taskPath("acme", "web", 42))).toEqual({
        kind: "task",
        accountSlug: "acme",
        projectSlug: "web",
        taskNumber: 42,
      });
      expect(parseEntityPath(documentPath("acme", "web", 7))).toEqual({
        kind: "document",
        accountSlug: "acme",
        projectSlug: "web",
        documentSeq: 7,
      });
      // The builder also accepts an already-wired id; the parser must agree.
      expect(parseEntityPath(documentPath("acme", "web", "doc_7"))).toEqual({
        kind: "document",
        accountSlug: "acme",
        projectSlug: "web",
        documentSeq: 7,
      });
    });

    it("round-trips a document revision path", () => {
      const revisionId = "revision_01J8ZK7Q4N3M2V5X6Y7Z8A9B0C";
      expect(parseEntityPath(documentRevisionPath("acme", "web", 7, revisionId))).toEqual({
        kind: "documentRevision",
        accountSlug: "acme",
        projectSlug: "web",
        documentSeq: 7,
        revisionId,
      });
      expect(parseEntityPath(documentRevisionPath("acme", "web", "doc_7", revisionId))).toEqual(
        parseEntityPath(documentRevisionPath("acme", "web", 7, revisionId)),
      );
    });

    it("requires the exact revision shape", () => {
      for (const bad of [
        "/acme/web/documents/doc_7/revisions",
        "/acme/web/documents/doc_7/revision/revision_A",
        "/acme/web/documents/doc_0/revisions/revision_A",
        "/acme/web/documents/doc_7/revisions/revision_A/extra",
        // Never decoded, so an encoded separator or dot segment fails to parse.
        "/acme/web/documents/doc_7/revisions/revision%2FA",
        "/acme/web/documents/doc_7/revisions/..",
        "/acme/web/documents/doc_7/revisions/_leading",
      ]) {
        expect(parseEntityPath(bad)).toBeNull();
      }
    });

    it("tolerates a trailing slash and nothing else structural", () => {
      expect(parseEntityPath("/acme/web/42/")).toMatchObject({ taskNumber: 42 });
      // An empty interior segment is a DIFFERENT path, not a shorter one.
      expect(parseEntityPath("/acme//web/42")).toBeNull();
      expect(parseEntityPath("//acme/web/42")).toBeNull();
    });

    it("returns null for the routes that are not entities", () => {
      expect(parseEntityPath(orgPath("acme"))).toBeNull();
      expect(parseEntityPath(projectPath("acme", "web"))).toBeNull();
      expect(parseEntityPath("/")).toBeNull();
      expect(parseEntityPath("")).toBeNull();
    });

    it("refuses every spelling `Number()` would coerce", () => {
      for (const bad of ["+42", " 42", "42.0", "4.2e1", "0x2a", "42abc", "-1", "1_000", "0"]) {
        expect(parseEntityPath(`/acme/web/${bad}`)).toBeNull();
      }
    });

    it("rejects a leading zero so one task has one path spelling", () => {
      // The task route and `parseEntityPath` share this canonical decimal rule.
      // Accepting 042 here would give task 42 a second external name.
      expect(parseEntityPath("/acme/web/042")).toBeNull();
    });

    /**
     * The band that actually reached Postgres. `tasks.number` and
     * `documents.seq` are `integer` columns, so anything past 2147483647 does not
     * miss — it RAISES `value out of range for type integer` from inside the
     * query. Ten to fifteen digits are all safe integers, so `Number.isSafeInteger`
     * alone let every one of them through.
     */
    it("refuses a number the integer column cannot hold", () => {
      expect(parseEntityPath("/acme/web/2147483647")).toMatchObject({ taskNumber: 2147483647 });
      for (const tooBig of [
        "2147483648", // one past the ceiling
        "4294967296",
        "9999999999", // 10 digits
        "99999999999999", // 14
        "999999999999999", // 15 — the old regex's own upper bound
        "99999999999999999999", // 20, which the old regex did reject
      ]) {
        expect(parseEntityPath(`/acme/web/${tooBig}`)).toBeNull();
        expect(parseEntityPath(`/acme/web/documents/doc_${tooBig}`)).toBeNull();
      }
      expect(parseEntityPath("/acme/web/documents/doc_2147483647")).toMatchObject({
        documentSeq: 2147483647,
      });
    });

    it("requires the exact document shape", () => {
      for (const bad of ["doc_", "doc_x", "doc_0", "doc-7", "7", "DOC_7", "doc_7extra"]) {
        expect(parseEntityPath(`/acme/web/documents/${bad}`)).toBeNull();
      }
      // `documents` only reads as the reserved word in the third position.
      expect(parseEntityPath("/acme/documents/doc_7")).toBeNull();
      // And a deeper path is not a document, however it starts.
      expect(parseEntityPath("/acme/web/documents/doc_7/sections")).toBeNull();
    });

    it("refuses a segment that could only have come from an attacker", () => {
      // Percent-encoding is never decoded here, so a traversal cannot survive it.
      expect(parseEntityPath("/%2e%2e/web/42")).toBeNull();
      expect(parseEntityPath("/acme/%2e%2e%2fother/42")).toBeNull();
      expect(parseEntityPath("/../web/42")).toBeNull();
      // A homoglyph is a different account slug, and it fails to parse rather
      // than reaching a query.
      expect(parseEntityPath("/аcme/web/42")).toBeNull();
      expect(parseEntityPath("/ac me/web/42")).toBeNull();
    });

    it("admits an uppercase slug, because slug POLICY is not this function's job", () => {
      // A slug that predates the write-time rule still has working links. The
      // database decides whether it exists; this only decides whether the string
      // is shaped like a path.
      expect(parseEntityPath("/Acme/Web-2/42")).toMatchObject({
        accountSlug: "Acme",
        projectSlug: "Web-2",
        taskNumber: 42,
      });
    });
  });

  describe("isUnknownPagePath", () => {
    it("leaves global routes, public files and account pages alone", () => {
      for (const known of [
        "/",
        "/home",
        "/.env.old",
        "/login/complete",
        "/.well-known/x/y",
        "/claim/tok.en",
        "/claim/a%2Fb",
        // Static segments are matched raw, but this one fits the account grammar.
        "/%63laim/abc",
        "/_next/x/y.json",
        "/email/wordmark-dark.png",
        // Next serves a public file by its decoded path.
        "/email/wordmark-dark%2Epng",
        "/ws/ui",
        "/acme",
        "/acme/web",
        "/acme/web/",
        "/acme/web/42",
        // The task route resolves a zero-padded number.
        "/acme/web/042",
        "/acme/web/documents/new",
        "/acme/web/documents/doc_7",
        "/acme/web/documents/doc_7/revisions/revision_01J8ZK7Q4N3M2V5X6Y7Z8A9B0C",
        // Next decodes route params, so this is the acme/web project.
        "/%61cme/web",
        // Shaped like a project, so only the database could say otherwise.
        "/concepts/goals",
        "/home/x",
      ]) {
        expect(isUnknownPagePath(known), known).toBe(false);
      }
    });

    it("refuses paths only the account tree could take that name none of its pages", () => {
      for (const unknown of [
        "/assets/wordmark.svg",
        "/.env/x",
        "/acme/web/x.json",
        "/acme/web/settings",
        "/acme/web/documents/foo",
        "/acme/web/0",
        "/acme/web/000",
        "/acme/web/2147483648",
        // An encoded separator does not split a segment into two slugs.
        "/acme%2Fweb/x",
        "/%E0%A4%A/x",
        "/a//b",
        "/email/x.json",
        "/home/x.json",
        "/claim/a/b",
        // Next matches the static `claim` segment literally.
        "/%63laim/x.json",
        "/ws/runtime/invalid",
        "/oauth/authorize/invalid",
      ]) {
        expect(isUnknownPagePath(unknown), unknown).toBe(true);
      }
    });

    const appRoot = fileURLToPath(new URL("../../src/app/", import.meta.url));
    const accountTree = path.join("(app)", "[accountSlug]");
    const appFiles = readdirSync(appRoot, { recursive: true, encoding: "utf8" });

    function routeDirs(files: string[], pattern: RegExp): string[][] {
      return files
        .filter((file) => pattern.test(path.basename(file)))
        .map((file) =>
          path
            .dirname(file)
            .split(path.sep)
            .filter((segment) => segment !== "."),
        );
    }

    it("accepts a sample of every account-tree page", () => {
      const samples: Record<string, string> = {
        "[accountSlug]": "acme",
        "[projectSlug]": "web",
        "[taskNumber]": "1",
        "[documentWire]": "doc_1",
        "[revisionId]": "revision_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      };
      const pages = routeDirs(
        appFiles.filter((file) => file.startsWith(accountTree + path.sep)),
        /^page\.tsx?$/,
      );
      expect(pages.length).toBeGreaterThan(0);
      for (const dirs of pages) {
        const sample = `/${dirs
          .slice(1)
          .map((segment) => samples[segment] ?? segment)
          .join("/")}`;
        expect(sample, sample).not.toContain("[");
        expect(isUnknownPagePath(sample), sample).toBe(false);
      }
    });

    it("exempts every other page, route and public file", () => {
      const routes = routeDirs(
        appFiles.filter((file) => !file.startsWith(accountTree + path.sep)),
        /^(?:page|route)\.tsx?$/,
      );
      expect(routes.length).toBeGreaterThan(0);
      for (const dirs of routes) {
        const sample = `/${dirs
          .filter((segment) => !/^\(.*\)$/.test(segment))
          .map((segment) =>
            segment.startsWith("[[...") || segment.startsWith("[...")
              ? "x.test/y.test"
              : segment.startsWith("[")
                ? "x.test"
                : segment,
          )
          .join("/")}`;
        expect(isUnknownPagePath(sample), sample).toBe(false);
      }
      const publicRoot = fileURLToPath(new URL("../../public/", import.meta.url));
      const publicFiles = readdirSync(publicRoot, { recursive: true, encoding: "utf8" }).filter(
        (file) => statSync(path.join(publicRoot, file)).isFile(),
      );
      expect(publicFiles.length).toBeGreaterThan(0);
      for (const file of publicFiles) {
        const sample = `/${file.split(path.sep).join("/")}`;
        expect(isUnknownPagePath(sample), sample).toBe(false);
      }
    });
  });
});
