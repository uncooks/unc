import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { logs, type LogRecord } from "@opentelemetry/api-logs";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { authAdapterSchema } from "@/server/db/schema";
import { logBetterAuth } from "@/server/auth/auth-logger";
import { runWithForgeOAuthContext } from "@/server/auth/forge-oauth-context";
import { manualSignUp } from "@/server/auth/manual-signup";
import { EmbedTokenRedactingSpanProcessor } from "@/server/tracing/redact-embed-token";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await destroyTestDatabase(pglite);
});
function auth() {
  return betterAuth({
    baseURL: "https://unc.test",
    secret: "test-better-auth-secret-32chars-min",
    trustedOrigins: ["https://unc.test"],
    database: drizzleAdapter(db, { provider: "pg", schema: authAdapterSchema }),
    emailAndPassword: { enabled: true },
    logger: {
      level: "debug",
      log: (level, message, ...args) => {
        logBetterAuth(level, message, args as Parameters<typeof logBetterAuth>[2]);
      },
    },
    plugins: [
      genericOAuth({
        config: [
          {
            providerId: "github",
            clientId: "public-client",
            clientSecret: "synthetic-secret",
            authorizationUrl: "https://github.com/login/oauth/authorize",
            tokenUrl: "https://github.com/login/oauth/access_token",
            scopes: [],
            disableSignUp: true,
          },
        ],
      }),
    ],
  });
}
function cookies(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}
async function start(authInstance: ReturnType<typeof auth>, path: string, cookie = "") {
  return runWithForgeOAuthContext(() =>
    authInstance.handler(
      new Request(`https://unc.test/api/auth/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://unc.test", Cookie: cookie },
        body: JSON.stringify({ provider: "github", callbackURL: "https://unc.test/home" }),
      }),
    ),
  );
}
async function authorizationUrl(response: Response): Promise<string> {
  const body = (await response.clone().json()) as { url?: string };
  const url = response.headers.get("location") ?? body.url;
  if (!url) throw new Error(`OAuth initiation failed: ${await response.text()}`);
  return url;
}

it("removes real sign-in and link Location states, callback cookies and captured bodies under advanced capture", async () => {
  vi.stubEnv("HDX_NODE_ADVANCED_NETWORK_CAPTURE", "true");
  const a = auth();
  await manualSignUp(db, {
    email: "oauth-redaction@example.com",
    password: "password12345",
    handle: "oauth-redaction",
  });
  const signedIn = await a.api.signInEmail({
    body: { email: "oauth-redaction@example.com", password: "password12345" },
    asResponse: true,
  });
  const sessionCookie = cookies(signedIn);
  expect(sessionCookie).toContain("__Secure-better-auth.session_token");
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new EmbedTokenRedactingSpanProcessor(), new SimpleSpanProcessor(exporter)],
  });
  const secrets: string[] = [];
  try {
    for (const path of ["sign-in/social", "link-social"]) {
      const response = await start(a, path, path === "link-social" ? sessionCookie : "");
      const url = await authorizationUrl(response);
      const state = new URL(url).searchParams.get("state");
      if (!state) throw new Error("OAuth state missing");
      secrets.push(state);
      const cookie = cookies(response);
      expect(cookie).toContain("__Secure-better-auth.");
      secrets.push(cookie);
      provider
        .getTracer("test")
        .startSpan(`POST /api/auth/${path}`, {
          attributes: {
            "http.response.header.location": [url],
            "http.response.body": JSON.stringify({ url }),
            "http.response.header.set-cookie": response.headers.getSetCookie(),
            "http.request.header.cookie": [sessionCookie],
          },
        })
        .end();
      const callback = new Request(
        `https://unc.test/api/auth/callback/github?code=callback-code-secret&state=${state}`,
        { headers: { Cookie: cookie } },
      );
      // The real callback consumes the state cookie and reaches token exchange. A provider error avoids network I/O.
      const errorCallback = new URL(callback.url);
      errorCallback.searchParams.set("error", "access_denied");
      await runWithForgeOAuthContext(() =>
        a.handler(new Request(errorCallback, { headers: callback.headers })),
      );
      provider
        .getTracer("test")
        .startSpan("GET /api/auth/callback/github", {
          attributes: {
            "http.url": callback.url,
            "url.query": new URL(callback.url).search.slice(1),
            "http.request.header.Cookie": callback.headers.get("cookie") ?? "",
            "http.request.header.cookie": [callback.headers.get("cookie") ?? ""],
            "http.response.header.Set-Cookie": [
              "__Secure-better-auth.oauth_state=callback-cookie-secret",
            ],
          },
        })
        .end();
    }
    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(4);
    const exported = JSON.stringify(
      spans.map((span) => ({ name: span.name, attributes: span.attributes })),
    );
    for (const secret of [...secrets, "callback-code-secret", "callback-cookie-secret"])
      expect(exported).not.toContain(secret);
    expect(exported).not.toMatch(/http\.(?:request|response)\.header\.(?:cookie|set-cookie)/i);
    expect(exported).not.toContain("http.response.body");
  } finally {
    await provider.shutdown();
  }
});

it("sanitizes actual absent and mismatched callback state-cookie error logs", async () => {
  const a = auth();
  const records: LogRecord[] = [];
  vi.spyOn(logs, "getLogger").mockReturnValue({
    enabled: () => true,
    emit: (record) => {
      records.push(record);
    },
  });
  const stdout = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const states: string[] = [];
  for (const kind of ["absent", "mismatched"]) {
    const initiated = await start(a, "sign-in/social");
    const url = await authorizationUrl(initiated);
    const state = new URL(url).searchParams.get("state");
    if (!state) throw new Error("OAuth state missing");
    states.push(state);
    let cookie = "";
    if (kind === "mismatched") cookie = cookies(await start(a, "sign-in/social"));
    const response = await runWithForgeOAuthContext(() =>
      a.handler(
        new Request(
          `https://unc.test/api/auth/callback/github?code=error-code-secret&state=${state}`,
          { headers: { Cookie: cookie } },
        ),
      ),
    );
    expect(response.status).toBe(302);
  }
  expect(records.length).toBeGreaterThanOrEqual(2);
  const exported = JSON.stringify([records, stdout.mock.calls]);
  for (const secret of [...states, "error-code-secret"]) expect(exported).not.toContain(secret);
  expect(exported).toContain("Failed to parse state");
});
