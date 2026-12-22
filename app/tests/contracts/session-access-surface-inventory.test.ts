import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import ts from "@typescript/typescript6";
import { betterAuth } from "better-auth";
import { describe, expect, it, vi } from "vitest";
import { buildAuthOptions } from "@/server/auth/auth";
import { config as proxyConfig } from "@/proxy";
import { resetServerEnvCache } from "@/env/server";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { FAKE_GITHUB_APP_CREDENTIALS } from "../helpers/fake-github-app";

// Explicit review inventory: every Next entry chooses its authority. A new
// route is not implicitly accepted by a group, directory prefix or catchall.
const nextEntries = {
  "(app)/[accountSlug]/[projectSlug]/[taskNumber]/page.tsx": "page gate",
  "(app)/[accountSlug]/[projectSlug]/documents/[documentWire]/page.tsx": "page gate",
  "(app)/[accountSlug]/[projectSlug]/documents/[documentWire]/revisions/[revisionId]/page.tsx":
    "page gate",
  "(app)/[accountSlug]/[projectSlug]/documents/new/page.tsx": "page gate",
  "(app)/[accountSlug]/[projectSlug]/page.tsx": "page gate",
  "(app)/home/page.tsx": "page gate",
  "(app)/layout.tsx": "page gate",
  ".well-known/[[...path]]/route.ts": "extension dispatch",
  "api/[...path]/route.ts": "extension dispatch",
  "api/account/bootstrap/route.ts": "browser session gate",
  "api/account/ensure-active/route.ts": "browser session gate",
  "api/account/sign-up/route.ts": "non-session route",
  "api/admin/github-app/manifest/callback/route.ts": "browser session gate",
  "api/artifact-file/[artifactId]/route.ts": "browser session gate",
  "api/artifact-image/[artifactId]/route.ts": "browser session gate (artifact-file alias)",
  "api/artifact-upload/[presentId]/route.ts": "non-session route",
  "api/auth/[...all]/route.ts": "auth endpoint gate",
  "api/ci-artifact-upload/[attemptId]/route.ts": "non-session route",
  "api/claim/[token]/sign-up/route.ts": "non-session route",
  "api/cloud/v1/[[...path]]/route.ts": "extension dispatch",
  "api/diff-snapshot/[snapshotId]/content/route.ts": "browser session gate",
  "api/diff-snapshot/[snapshotId]/patch/route.ts": "browser session gate",
  "api/e2e/forge-oauth/route.ts": "browser session gate",
  "api/e2e/server-identity/route.ts": "non-session route",
  "api/e2e/test-map-coverage/route.ts": "non-session route",
  "api/embed/slack/result/decision/route.ts": "non-session route",
  "api/embed/slack/result/publication/route.ts": "non-session route",
  "api/embed/slack/result/route.ts": "non-session route",
  "api/go/project/[projectId]/route.ts": "non-session route",
  "api/go/task/[taskId]/route.ts": "non-session route",
  "api/health/route.ts": "non-session route",
  "api/hooks/w/[endpointId]/route.ts": "non-session route",
  "api/images/[file]/route.ts": "non-session route",
  "api/images/route.ts": "browser session gate",
  "api/integrations/github-app/setup/route.ts": "browser session gate",
  "api/integrations/slack/[accountIntegrationId]/events/route.ts": "non-session route",
  "api/integrations/slack/[accountIntegrationId]/interactivity/route.ts": "non-session route",
  "api/invitations/[token]/sign-up/route.ts": "non-session route",
  "api/kbs/v0/attest/route.ts": "non-session route",
  "api/kbs/v0/auth/route.ts": "non-session route",
  "api/kbs/v0/launch-statement/route.ts": "non-session route",
  "api/kbs/v0/resource/[accountId]/account-key/[tag]/route.ts": "non-session route",
  "api/mcp-oauth/callback/route.ts": "browser session gate",
  "api/onboarding/github/link-error/route.ts": "browser session gate",
  "api/push/click/route.ts": "non-session route",
  "api/roles/[roleId]/avatar/[variant]/route.ts": "non-session route",
  "api/runtime/diff-snapshots/route.ts": "non-session route",
  "api/schemas/playbook/v1/route.ts": "non-session route",
  "api/session-export/[exportId]/download/route.ts": "browser session gate",
  "api/session-export/[exportId]/events/route.ts": "non-session route",
  "api/session-export/[exportId]/route.ts": "non-session route",
  "api/task-events/[taskId]/route.ts": "browser session gate",
  "api/task-ref-source/route.ts": "non-session route",
  "api/trpc/[trpc]/route.ts": "per-procedure gate",
  "api/unc-cloud/v1/instance/route.ts": "non-session route",
  "api/upload/[id]/route.ts": "browser session gate",
  "api/upload/route.ts": "browser session gate",
  "api/uploads/[id]/route.ts": "browser session gate (upload alias)",
  "api/webhooks/[projectId]/[remoteId]/route.ts": "non-session route",
  "api/webhooks/[projectId]/route.ts": "non-session route",
  "api/webhooks/github-app/route.ts": "non-session route",
  "api/wireframe-source/json/route.ts": "non-session route",
  "api/wireframe-source/png/route.ts": "non-session route",
  "claim/[token]/page.tsx": "page gate",
  "email-change/page.tsx": "page gate",
  "embed/[[...rest]]/page.tsx": "capability embed (page gate)",
  "embed/slack/result/[token]/page.tsx": "capability embed (page gate)",
  "fixtures/drawer-popups/page.tsx": "page gate",
  "fixtures/task-state/page.tsx": "page gate",
  "forgot-password/page.tsx": "page gate",
  "internal/wireframe-capture/[token]/page.tsx": "capability page (page gate)",
  "invitations/[token]/page.tsx": "page gate",
  "layout.tsx": "root session layout",
  "login/complete/page.tsx": "page gate",
  "login/page.tsx": "page gate",
  "mcp/route.ts": "bearer",
  "onboarding/page.tsx": "page gate",
  "reset-password/page.tsx": "page gate",
} as const;

// Session-reading handlers can also reach a request through a direct route
// re-export. Review those edges alongside the file and reader inventories.
const routeAliases = {
  "api/artifact-image/[artifactId]/route.ts:GET": "api/artifact-file/[artifactId]/route.ts:GET",
  "api/uploads/[id]/route.ts:GET": "api/upload/[id]/route.ts:GET",
} as const;

async function files(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const target = path.join(root, entry.name);
      return entry.isDirectory() ? files(target) : [target];
    }),
  );
  return nested.flat();
}

function calledNames(filename: string, source: string, names: ReadonlySet<string>): string[] {
  const parsed = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const aliases = new Map<string, string>();
  for (const statement of parsed.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const original = element.propertyName?.text ?? element.name.text;
      if (names.has(original)) aliases.set(element.name.text, original);
    }
  }
  const calls: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : null;
      if (name && (names.has(name) || aliases.has(name))) calls.push(aliases.get(name) ?? name);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return calls.sort();
}

// Each call is counted (including repeated reads in a single handler). This
// also catches an existing route that starts reading a session, not just new
// page/route files. Add new shared authorization helpers to the scan.
const readers: Record<string, string[]> = {
  "src/app/(app)/[accountSlug]/[projectSlug]/documents/[documentWire]/page.tsx": [
    "getSessionCached",
  ],
  "src/app/(app)/[accountSlug]/[projectSlug]/documents/[documentWire]/revisions/[revisionId]/page.tsx":
    ["getSessionCached"],
  "src/app/(app)/[accountSlug]/[projectSlug]/documents/new/page.tsx": ["getSessionCached"],
  "src/app/(app)/[accountSlug]/[projectSlug]/page.tsx": ["getSessionCached"],
  "src/app/(app)/layout.tsx": ["getSessionCached", "getViewerCached"],
  "src/app/api/account/bootstrap/route.ts": ["getSession"],
  "src/app/api/account/ensure-active/route.ts": ["getSession"],
  "src/app/api/admin/github-app/manifest/callback/route.ts": ["getSession"],
  "src/app/api/artifact-file/[artifactId]/route.ts": ["getSession"],
  "src/app/api/e2e/forge-oauth/route.ts": ["getSession"],
  "src/app/api/images/route.ts": ["getSession"],
  "src/app/api/integrations/github-app/setup/route.ts": ["getSession"],
  "src/app/api/mcp-oauth/callback/route.ts": ["getSession", "readSession", "readSession"],
  "src/app/api/onboarding/github/link-error/route.ts": ["getSession"],
  "src/app/api/session-export/[exportId]/download/route.ts": ["getSession"],
  "src/app/api/task-events/[taskId]/route.ts": ["getSession"],
  "src/app/api/upload/[id]/route.ts": ["getSession"],
  "src/app/api/upload/route.ts": ["getSession"],
  "src/app/claim/[token]/page.tsx": ["getSession"],
  "src/app/email-change/page.tsx": ["getSession"],
  "src/app/invitations/[token]/page.tsx": ["getSession"],
  "src/app/layout.tsx": ["getSessionCached", "getViewerCached"],
  "src/app/login/complete/page.tsx": ["getSession"],
  "src/app/login/page.tsx": ["getSession"],
  "src/app/not-found.tsx": ["getSessionCached"],
  "src/app/onboarding/page.tsx": ["useSession"],
  "src/lib/auth-redirect.ts": ["getSession"],
  "src/server/auth/access-gate-http.ts": ["getSession"],
  "src/server/auth/auth.ts": ["getSessionFromCtx", "getSessionFromCtx", "getSessionFromCtx"],
  "src/server/auth/instance-admin-page.ts": ["getSessionCached"],
  "src/server/auth/session.ts": ["getSession", "readSessionSnapshot"],
  "src/server/engine/diff-snapshots/http.ts": ["getSession"],
  "src/server/preview/viewer-connection.ts": ["getSession", "getSession"],
  "src/server/trpc/context.ts": ["getSession", "readSessionSnapshot"],
  "src/server/ui/connection.ts": ["getSession"],
  "src/server/ui/user-connection.ts": ["getSession", "readSessionSnapshot"],
};

const sessionReaderNames = new Set([
  ...Object.values(readers).flat(),
  "getAuthoritativeSessionFromCtx",
  "requireInstanceAdminPage",
]);

// Session reads local to an entry point must reach their guard in the same
// handler, after authentication. Page and RPC projection reads delegate to
// the proxy and base procedure respectively; indirect reads are listed below.
const localReaderGuards: Record<string, string> = {
  ...Object.fromEntries(
    Object.keys(readers)
      .filter(
        (file) =>
          file.startsWith("src/app/api/") && file !== "src/app/api/mcp-oauth/callback/route.ts",
      )
      .map((file) => [file, "gateSessionHttp"]),
  ),
  "src/server/engine/diff-snapshots/http.ts": "gateSessionHttp",
  "src/server/auth/access-gate-http.ts": "gateSessionAccess",
  "src/server/ui/connection.ts": "gateSessionAccess",
  "src/server/ui/user-connection.ts": "gateSessionAccess",
  "src/server/preview/viewer-connection.ts": "gateSessionAccess",
};

const guards: Record<string, string[]> = {
  ...Object.fromEntries(
    Object.entries(localReaderGuards)
      .filter(([file]) => file !== "src/server/auth/access-gate-http.ts")
      .map(([file, guard]) => [
        file,
        readers[file]?.filter((name) => name === "getSession").map(() => guard) ?? [],
      ]),
  ),
  "src/server/auth/access-gate.ts": ["decideAccess"],
  "src/server/auth/access-gate-http.ts": ["gateSessionAccess", "gateSessionAccess"],
  // Verified auth targets (including requests without a browser session)
  // delegate to the same access decision through allowAuthOperation.
  "src/server/auth/auth-operation.ts": ["decideAccess"],
  "src/server/auth/auth.ts": Array<string>(5).fill("allowAuthOperation"),
  "src/server/auth/encrypted-adapter.ts": [
    "allowAuthOperation",
    ...Array<string>(3).fill("requireCredentialAccess"),
  ],
  "src/server/auth/verify-email-guard.ts": ["allowAuthOperation"],
  "src/app/api/mcp-oauth/callback/route.ts": ["gateSessionHttp"],
  "src/app/api/auth/[...all]/route.ts": ["gateRequestSession"],
  "src/proxy.ts": ["gateRequestSession"],
  "src/server/trpc/init.ts": ["gateSessionAccess"],
};

const guardNames = new Set(Object.values(guards).flat());

function authCalls(parsed: ts.SourceFile) {
  const aliases = new Map<string, string>();
  for (const statement of parsed.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements)
      aliases.set(element.name.text, element.propertyName?.text ?? element.name.text);
  }
  const calls: { name: string; node: ts.CallExpression; scope: ts.Node | undefined }[] = [];
  const visit = (node: ts.Node, scope?: ts.Node) => {
    const innerScope = ts.isFunctionLike(node) ? node : scope;
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const literal = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : null;
      if (literal) calls.push({ name: aliases.get(literal) ?? literal, node, scope: innerScope });
    }
    ts.forEachChild(node, (child) => {
      visit(child, innerScope);
    });
  };
  visit(parsed);
  return calls;
}

function assertLocalSessionGuard(file: string, source: string, guard: string) {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const calls = authCalls(parsed);
  const readings = calls.filter((entry) => entry.name === "getSession");
  if (!readings.length) throw new Error("Missing session reader: " + file);
  for (const read of readings) {
    if (
      !calls.some(
        (entry) =>
          entry.name === guard &&
          entry.scope === read.scope &&
          entry.node.getStart(parsed) > read.node.getStart(parsed),
      )
    ) {
      throw new Error("Session reader lacks same-handler guard: " + file);
    }
  }
}

// Record actual Better Auth dispatch metadata independently of access decisions.
// A registered gate can decide every authenticated HTTP endpoint.
const authEndpoints = {
  "POST /sign-in/social": "routable",
  "GET /callback/:id": "routable",
  "POST /callback/:id": "routable",
  "GET /get-session": "routable",
  "POST /get-session": "routable",
  "POST /sign-out": "routable",
  "POST /sign-up/email": "routable",
  "POST /sign-in/email": "routable",
  "POST /reset-password": "routable",
  "POST /verify-password": "routable",
  "GET /verify-email": "routable",
  "POST /send-verification-email": "routable",
  "POST /change-email": "disabled",
  "POST /change-password": "routable",
  "POST @setPassword": "server-only",
  "POST /update-session": "routable",
  "POST /update-user": "disabled",
  "POST /delete-user": "routable",
  "POST /request-password-reset": "routable",
  "GET /reset-password/:token": "routable",
  "GET /list-sessions": "routable",
  "POST /revoke-session": "routable",
  "POST /revoke-sessions": "routable",
  "POST /revoke-other-sessions": "routable",
  "POST /link-social": "routable",
  "GET /list-accounts": "routable",
  "GET /delete-user/callback": "routable",
  "POST /unlink-account": "disabled",
  "POST /refresh-token": "disabled",
  "POST /get-access-token": "disabled",
  "GET /account-info": "disabled",
  "GET /ok": "routable",
  "GET /error": "routable",
} as const;

const wsEntries = {
  "server.ts:/ws/preview-tunnel": "runtime tunnel token",
  "src/server/runtime/connection.ts:/ws/runtime": "runtime credential",
  "src/server/ui/connection.ts:/ws/ui": "browser session gate",
  "src/server/ui/user-connection.ts:/ws/user": "browser session gate",
  "src/server/preview/viewer-connection.ts:/ws/preview-viewer": "browser session gate",
} as const;

const upgradeDispatch = {
  attachRuntimeWebSocket: "runtime and tunnel entry",
  handlePreviewUpgrade: "preview subdomain capability",
  tryHandleUiUpgrade: "browser session gate",
  tryHandleUserUpgrade: "browser session gate",
  tryHandlePreviewViewerUpgrade: "browser session gate",
  upgradeHandler: "Next dev routing",
} as const;

function socketRoutes(filename: string, source: string): string[] {
  const parsed = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isBinaryExpression(node) &&
      ts.isPropertyAccessExpression(node.left) &&
      node.left.name.text === "pathname" &&
      ts.isStringLiteral(node.right) &&
      node.right.text.startsWith("/ws/")
    ) {
      found.push(filename + ":" + node.right.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return found;
}

describe("session access entry point review inventory", () => {
  it("classifies custom server WebSocket routing and dispatch", async () => {
    const found = (
      await Promise.all(
        [...(await files("src/server")), "server.ts"]
          .filter((file) => /\.tsx?$/.test(file))
          .map(async (file) => socketRoutes(file, await readFile(file, "utf8"))),
      )
    ).flat();
    expect(found.sort()).toEqual(Object.keys(wsEntries).sort());

    const serverSource = await readFile("server.ts", "utf8");
    const parsed = ts.createSourceFile("server.ts", serverSource, ts.ScriptTarget.Latest, true);
    const dispatched: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const name = node.expression.text;
        if (/Upgrade$|upgradeHandler$|attach.*WebSocket$/.test(name)) dispatched.push(name);
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed);
    expect(dispatched.sort()).toEqual(Object.keys(upgradeDispatch).sort());
  });
  it("classifies every Next page, layout and route entry", async () => {
    const discovered = (await files("src/app"))
      .filter((file) => /(?:^|\/)(?:page|layout|route)\.(?:tsx?|jsx?)$/.test(file))
      .map((file) => path.relative("src/app", file));
    expect(discovered.sort()).toEqual(Object.keys(nextEntries).sort());
  });

  it("pins the shared route handlers that also read browser sessions through an alias", async () => {
    const discovered: Record<string, string> = {};
    const root = "src/app";
    for (const file of (await files(root)).filter((file) =>
      /(?:^|\/)route\.(?:tsx?|jsx?)$/.test(file),
    )) {
      const parsed = ts.createSourceFile(
        file,
        await readFile(file, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      for (const statement of parsed.statements) {
        if (
          !ts.isExportDeclaration(statement) ||
          statement.isTypeOnly ||
          !statement.moduleSpecifier ||
          !ts.isStringLiteral(statement.moduleSpecifier)
        )
          continue;
        const modulePath = statement.moduleSpecifier.text;
        const target = modulePath.startsWith("@/")
          ? path.join("src", modulePath.slice(2))
          : path.join(path.dirname(file), modulePath);
        const relativeTarget = path.relative(root, target) + ".ts";
        const relativeFile = path.relative(root, file);
        if (!statement.exportClause || !ts.isNamedExports(statement.exportClause)) {
          throw new Error("Classify route re-export: " + relativeFile + " -> " + relativeTarget);
        }
        for (const specifier of statement.exportClause.elements) {
          if (specifier.isTypeOnly) continue;
          discovered[relativeFile + ":" + specifier.name.text] =
            relativeTarget + ":" + (specifier.propertyName?.text ?? specifier.name.text);
        }
      }
    }
    expect(discovered).toEqual(routeAliases);
  });

  it("classifies session-reader calls, including indirect helpers and socket renewals", async () => {
    const discovered: Record<string, string[]> = {};
    for (const file of [...(await files("src")), "server.ts"].filter((file) =>
      /\.tsx?$/.test(file),
    )) {
      const calls = calledNames(file, await readFile(file, "utf8"), sessionReaderNames);
      if (calls.length) discovered[file] = calls;
    }
    expect(discovered).toEqual(readers);
  });

  it("pins session guards to their readers and to delegated entry points", async () => {
    const discovered: Record<string, string[]> = {};
    for (const file of [...(await files("src")), "server.ts"].filter((file) =>
      /\.tsx?$/.test(file),
    )) {
      const source = await readFile(file, "utf8");
      const calls = calledNames(file, source, guardNames);
      if (calls.length) discovered[file] = calls;
      const expected = localReaderGuards[file];
      if (expected) assertLocalSessionGuard(file, source, expected);
    }
    expect(discovered).toEqual(guards);

    // A gate in a different helper must not satisfy a direct reader.
    const missingGate = `async function read() { const session = await auth.api.getSession({headers}); return session; }
      async function unrelated() { await gateSessionHttp(request, session); }`;
    expect(() => {
      assertLocalSessionGuard("fixture.ts", missingGate, "gateSessionHttp");
    }).toThrow("lacks same-handler guard");

    // All physical pages are covered by the proxy matcher; the gate runs
    // before the tenant rewrite. Layout/session helper reads delegate here.
    const [source] = proxyConfig.matcher;
    const matcher = new RegExp(`^${source ?? ""}$`);
    for (const file of Object.keys(nextEntries).filter((file) =>
      /(?:page|layout)\.tsx?$/.test(file),
    )) {
      const pathname =
        "/" +
        file
          .split("/")
          .slice(0, -1)
          .filter((segment) => !segment.startsWith("("))
          .map((segment) => (segment.startsWith("[") ? "fixture" : segment))
          .join("/");
      expect(matcher.test(pathname), pathname).toBe(true);
    }

    const proxySource = await readFile("src/proxy.ts", "utf8");
    const proxyCalls = authCalls(
      ts.createSourceFile("proxy.ts", proxySource, ts.ScriptTarget.Latest, true),
    );
    const pageGuard = proxyCalls.find((call) => call.name === "gateRequestSession");
    const rewrite = proxyCalls.find((call) => call.name === "rewrite");
    expect(pageGuard?.scope).toBe(rewrite?.scope);
    expect(pageGuard?.node.pos).toBeLessThan(rewrite?.node.pos ?? -1);

    // The RPC session projection is consumed by the shared base procedure.
    const rpcSource = await readFile("src/server/trpc/init.ts", "utf8");
    const rpcCalls = authCalls(
      ts.createSourceFile("init.ts", rpcSource, ts.ScriptTarget.Latest, true),
    );
    const rpcGuard = rpcCalls.find((call) => call.name === "gateSessionAccess");
    const next = rpcCalls.find((call) => call.name === "next" && call.scope === rpcGuard?.scope);
    expect(rpcGuard?.node.pos).toBeLessThan(next?.node.pos ?? -1);
    expect(rpcSource).toMatch(/export const publicProcedure = baseProcedure;/);
    expect(rpcSource).toMatch(/export const protectedProcedure = baseProcedure\.use/);

    // MCP callback defers the read without a gate; with a gate the early
    // read must come before the guard and the state lookup/deletion.
    const mcp = await readFile("src/app/api/mcp-oauth/callback/route.ts", "utf8");
    const mcpCalls = authCalls(ts.createSourceFile("route.ts", mcp, ts.ScriptTarget.Latest, true));
    const early = mcpCalls.find((call) => call.name === "readSession");
    const mcpGuard = mcpCalls.find((call) => call.name === "gateSessionHttp");
    const stateDelete = mcpCalls.find((call) => call.name === "delete");
    expect(early?.scope).toBe(mcpGuard?.scope);
    expect(early?.node.pos).toBeLessThan(mcpGuard?.node.pos ?? -1);
    expect(mcpGuard?.node.pos).toBeLessThan(stateDelete?.node.pos ?? -1);

    // These two routes delegate their session read and guard to one shared
    // implementation (re-exports are already discovered separately).
    for (const [file, expected] of [
      ["src/app/api/diff-snapshot/[snapshotId]/patch/route.ts", "serveSnapshotPatch"],
      ["src/app/api/diff-snapshot/[snapshotId]/content/route.ts", "serveSnapshotContent"],
    ] as const) {
      expect(calledNames(file, await readFile(file, "utf8"), new Set([expected]))).toEqual([
        expected,
      ]);
    }
  });

  it("classifies the methods and paths of all configured Better Auth endpoints", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      for (const backend of ["none", "log"] as const) {
        vi.stubEnv("EMAIL_BACKEND", backend);
        vi.stubEnv("EMAIL_FROM", "test@example.com");
        resetServerEnvCache();
        for (const withForges of [false, true]) {
          const options = buildAuthOptions(db, {
            github: withForges ? FAKE_GITHUB_APP_CREDENTIALS : null,
            gitlabCom: withForges ? { clientId: "test-client", clientSecret: "test-secret" } : null,
            gitlabInstances: withForges
              ? [
                  {
                    id: "test-instance",
                    accountId: "test-account",
                    host: "gitlab.example.test",
                    applicationId: "test-application",
                    clientSecret: "test-secret",
                  },
                ]
              : [],
            privateForgeHosts: [],
          });
          const auth = betterAuth(options);
          const context = await auth.$context;
          expect(context.socialProviders.map((provider) => provider.id).sort()).toEqual(
            withForges ? ["github", "gitlab", "gitlab:test-instance"] : [],
          );
          const discovered: string[] = [];
          for (const [name, endpoint] of Object.entries(auth.api)) {
            const methods = endpoint.options.method;
            const endpointPath = Reflect.get(endpoint, "path") as string | undefined;
            for (const method of Array.isArray(methods) ? methods : [methods])
              discovered.push(method + " " + (endpointPath ?? "@" + name));
          }
          expect(discovered.sort(), backend + " withForges=" + String(withForges)).toEqual(
            Object.keys(authEndpoints).sort(),
          );
          const disabled = Object.entries(authEndpoints)
            .filter(([, classification]) => classification === "disabled")
            .map(([key]) => key.slice(key.indexOf(" ") + 1));
          expect([...options.disabledPaths].sort()).toEqual(disabled.sort());
        }
      }
    } finally {
      vi.unstubAllEnvs();
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
    }
  });
});
