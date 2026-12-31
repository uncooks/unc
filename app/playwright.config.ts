import { isNonLoopbackOrigin } from "./tests/helpers/external-origin";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  defineConfig,
  devices,
  type PlaywrightTestConfig,
  type ReporterDescription,
} from "@playwright/test";
import {
  createFakeGitLabCertificateAuthority,
  ensureFakeGitLabCertificateAuthority,
  FAKE_GITLAB_CA_DIRECTORY_ENV,
} from "./e2e/helpers/fake-gitlab";
import { E2E_MCP_SESSION_JWT_SECRET } from "./e2e/helpers/mcp";
import { E2E_INSTANCE_ADMIN_EMAIL } from "./e2e/helpers/seed-auth-user";
import {
  fakeGitLabCaDirectory,
  resolveBaseURL,
  serverKey,
  serverProbeBaseURL,
} from "./e2e/harness/server-identity";
import {
  ACCOUNT_SUBDOMAINS_HOST,
  ACCOUNT_SUBDOMAINS_SLUGS,
  ACCOUNT_SUBDOMAINS_SPEC,
  accountSubdomainsFlag,
  accountSubdomainsOrigin,
  accountSubdomainsRollback,
  accountSubdomainsScenario,
} from "./e2e/harness/account-subdomains";
import {
  assertRemoteScenarioExclusive,
  REMOTE_SCENARIO_SPECS,
  remoteScenario,
  cutoverCase,
} from "./e2e/harness/remote-scenarios";
import { globalServerStateSpecs, specFilesPattern } from "./e2e/harness/global-state-specs";
import { LOCAL_TSX_BIN, WEB_SERVER_COMMAND } from "./e2e/harness/web-server-command";
import { E2E_POSTGRES_URL_ENV, e2ePostgresDatabaseUrl } from "./e2e/harness/e2e-postgres-database";
import { TEST_LOCAL_KBS_MASTER_KEY } from "./tests/fixtures/kbs";
import { TEST_APP_SECRETS_KEYRING } from "./tests/fixtures/app-secrets";

process.env.LOCAL_KBS_MASTER_KEY ??= TEST_LOCAL_KBS_MASTER_KEY;
process.env.APP_SECRETS_KEYRING ??= TEST_APP_SECRETS_KEYRING;

/**
 * E2E configuration is driven by two env vars:
 *
 *   E2E_DB      – "pglite" (default, in-process WASM) or "postgres" (a real
 *                 server). Both are e2e fixture modes with the same fakes.
 *   CI          – standard CI flag (changes retries and server reuse)
 *
 * Optional:
 *   PLAYWRIGHT_BASE_URL – override the app URL (default: a port claimed for this
 *                         worktree + E2E_DB + scenario, see
 *                         e2e/harness/server-identity.ts)
 *   E2E_POSTGRES_URL    – required when E2E_DB=postgres: a maintenance URL on a
 *                         pgvector server whose role may CREATE DATABASE. Each
 *                         server start gets a fresh, migrated scratch database
 *                         there (e2e/harness/prepare-e2e-postgres.ts).
 *   E2E_WORKERS         – Playwright workers in postgres mode (pglite always
 *                         runs one)
 *   UNC_TEST_MAP_COVERAGE=1, UNC_TEST_MAP_COVERAGE_DIR
 *                       – record the server's coverage per spec for the test
 *                         map (e2e/harness/test-map-coverage-reporter.ts)
 *
 * Every mode verifies or creates a current production build, then launches
 * the compiled custom server so one Node process owns the database (one in-memory PGlite DB,
 * or one pool on the scratch Postgres database) and attaches `/ws/runtime` for
 * the Rust runtime. Plain `next start` does not attach that
 * socket, which breaks manager-agent E2E.
 */
const e2eDb = process.env.E2E_DB ?? "pglite";
// Two workers per four cores (a CI runner): more starve the browsers enough to
// fail scroll layout specs. CI pins the count through E2E_WORKERS.
const DEFAULT_POSTGRES_WORKERS = 2;
const ci = Boolean(process.env.CI);
const slackOriginScenario = process.env.E2E_SLACK_ORIGIN_SCENARIO ?? "unhealthy";
const accountSubdomains = accountSubdomainsScenario();
const accountSubdomainsProject = accountSubdomainsRollback()
  ? "account-subdomains-rollback"
  : "account-subdomains";
const allowNestedRuntime = process.env.UNC_E2E_ALLOW_NESTED_RUNTIME === "1";
// Behavioral runtimes check out real provider refs, so their control plane
// must check and provision those refs too. Select this lane before the server
// key, CA and child environment are resolved.
if (allowNestedRuntime) process.env.UNC_E2E_REAL_GIT ??= "1";
// A remote scenario runs one spec on its own server. The cutover journey proves
// real provider operations, so it is selected before the server key as well.
const remote = remoteScenario();
assertRemoteScenarioExclusive();
if (remote === "cutover") process.env.UNC_E2E_REAL_GIT ??= "1";
const testRunDir = fs.mkdtempSync(path.join(os.tmpdir(), "unc-playwright-"));
process.env.UNC_TEST_RUN_DIR = testRunDir;
const behavioralExclusionNoticeEnv = "UNC_E2E_BEHAVIORAL_EXCLUSION_NOTIFIED";
// UNC_TEST_MAP_COVERAGE=1 records the server's V8 coverage per spec into
// UNC_TEST_MAP_COVERAGE_DIR, for the test map's behavior lane.
const testMapCoverageDir = (() => {
  if (process.env.UNC_TEST_MAP_COVERAGE !== "1") return null;
  const dir = process.env.UNC_TEST_MAP_COVERAGE_DIR;
  if (!dir) throw new Error("UNC_TEST_MAP_COVERAGE=1 needs UNC_TEST_MAP_COVERAGE_DIR");
  const resolved = path.resolve(dir);
  fs.mkdirSync(resolved, { recursive: true });
  return resolved;
})();

if (!allowNestedRuntime && process.env[behavioralExclusionNoticeEnv] !== "1") {
  console.log(
    "[e2e] excluding behavioral runtime specs; set UNC_E2E_ALLOW_NESTED_RUNTIME=1 to include them.",
  );
  process.env[behavioralExclusionNoticeEnv] = "1";
}

// NODE_EXTRA_CA_CERTS is read once when Node starts. Resolve the server-keyed CA
// while the config is evaluated, then start the separate control-plane process
// with that root already installed. Specs inherit the directory so each fake
// GitLab can issue its own loopback leaf from the same root.
const inheritedFakeGitLabCaDirectory = process.env[FAKE_GITLAB_CA_DIRECTORY_ENV];
const stableFakeGitLabCaDirectory = fakeGitLabCaDirectory(serverKey());
const fakeGitLabCa = inheritedFakeGitLabCaDirectory
  ? ensureFakeGitLabCertificateAuthority(inheritedFakeGitLabCaDirectory)
  : stableFakeGitLabCaDirectory === null
    ? createFakeGitLabCertificateAuthority()
    : ensureFakeGitLabCertificateAuthority(stableFakeGitLabCaDirectory);
process.env[FAKE_GITLAB_CA_DIRECTORY_ENV] = fakeGitLabCa.directory;
// `expectedIdentity` runs in this process. Child processes inherit this before
// Node starts, while the already-running runner uses it only as expected data.
process.env.NODE_EXTRA_CA_CERTS = fakeGitLabCa.certificatePath;

if (slackOriginScenario !== "healthy" && slackOriginScenario !== "unhealthy") {
  throw new Error(
    `E2E_SLACK_ORIGIN_SCENARIO must be "healthy" or "unhealthy" (received ${JSON.stringify(slackOriginScenario)}).`,
  );
}

if (e2eDb !== "pglite" && e2eDb !== "postgres") {
  throw new Error(`E2E_DB must be "pglite" or "postgres" (received ${JSON.stringify(e2eDb)}).`);
}
const e2ePostgresUrl = process.env[E2E_POSTGRES_URL_ENV];
if (e2eDb === "postgres" && !e2ePostgresUrl) {
  throw new Error(
    `E2E_DB=postgres requires ${E2E_POSTGRES_URL_ENV}: a pgvector server whose role may CREATE DATABASE.`,
  );
}
const workers = (() => {
  if (e2eDb === "pglite") return 1;
  const raw = process.env.E2E_WORKERS;
  if (raw === undefined || raw === "") return DEFAULT_POSTGRES_WORKERS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`E2E_WORKERS must be a positive integer (received ${JSON.stringify(raw)}).`);
  }
  return parsed;
})();

// A port claimed for this worktree (and this E2E_DB / Slack-origin scenario), so
// two worktrees on this machine cannot land on one URL and silently share a
// server. `e2e/global-setup.ts` then proves the server that answers is the one
// this run built — the claimed port removes the collision, the identity check
// removes the silence. An explicit PLAYWRIGHT_BASE_URL still wins, and is
// checked just as hard. Resolved after the validations above so a rejected
// configuration never claims a port.
const baseURL = resolveBaseURL();
if (slackOriginScenario === "healthy" && !isNonLoopbackOrigin(new URL(baseURL).origin)) {
  throw new Error(
    "Healthy Slack E2E requires PLAYWRIGHT_BASE_URL with a non-loopback hostname resolving to the test server. Browser and public origins must match.",
  );
}
// A plain-HTTP public origin is not a secure context, so WebCrypto and the
// Clipboard API are absent there. Full Chromium honours the secure-origin
// override for every project that loads the app from that origin.
const healthyHttpOrigin =
  slackOriginScenario === "healthy" && baseURL.startsWith("http:") ? new URL(baseURL).origin : null;
const accountSubdomainsAppOrigins = accountSubdomains
  ? [baseURL, ...ACCOUNT_SUBDOMAINS_SLUGS.map((slug) => accountSubdomainsOrigin(slug, baseURL))]
  : [];
const browserUse = {
  ...devices["Desktop Chrome"],
  ...(healthyHttpOrigin
    ? {
        channel: "chromium",
        launchOptions: {
          args: [`--unsafely-treat-insecure-origin-as-secure=${healthyHttpOrigin}`],
        },
      }
    : {}),
};
const accountSubdomainsBrowserUse = {
  ...devices["Desktop Chrome"],
  channel: "chromium",
  launchOptions: {
    args: [
      `--host-resolver-rules=MAP *.${ACCOUNT_SUBDOMAINS_HOST} 127.0.0.1, MAP ${ACCOUNT_SUBDOMAINS_HOST} 127.0.0.1`,
      `--unsafely-treat-insecure-origin-as-secure=${accountSubdomainsAppOrigins.join(",")}`,
    ],
  },
};

function webServerEnv(): Record<string, string> {
  const base: Record<string, string | undefined> = { ...process.env };

  // PGlite mode keeps its database in the server process; postgres mode points
  // the server at this server identity's scratch database, which the web-server
  // command recreates and migrates before `server.ts` starts.
  if (e2eDb === "pglite") delete base.DATABASE_URL;
  else if (e2ePostgresUrl) base.DATABASE_URL = e2ePostgresDatabaseUrl(e2ePostgresUrl, serverKey());

  // Serve every Slack API call from the in-module fake instead of slack.com.
  // The webServer is a SEPARATE, built process, so `vi.mock` cannot reach it —
  // this env var is the only seam an e2e run has, and `e2e/slack-transport.spec.ts`
  // is its live consumer. It fails closed: any e2e path that reaches Slack gets
  // the fake, never the network. Deliberately not `??=` — an empty-string
  // `UNC_SLACK_FAKE=` in the shell is not nullish and would silently disable it.
  // An explicit `UNC_SLACK_FAKE=0` still survives, which is how that spec's
  // negative control is run.
  if (base.UNC_FORGE_FAKE == null || base.UNC_FORGE_FAKE === "") base.UNC_FORGE_FAKE = "1";
  if (base.UNC_SLACK_FAKE == null || base.UNC_SLACK_FAKE === "") {
    base.UNC_SLACK_FAKE = "1";
  }
  // Email goes to the in-memory log sink, which `e2e.sentEmails` reads
  // (seed helpers open verification links from it).
  base.EMAIL_BACKEND = "log";
  base.EMAIL_FROM = "unc <unc@e2e.example.com>";

  // E2E_DB is the signal the app reads for its fixture gate, PGlite bootstrap and
  // skipping git validation. Pass it through along with the migrations folder.
  base.E2E_DB = e2eDb;
  // Explicit rather than inherited: the server reports this back through
  // /api/e2e/server-identity, and the guard compares it. A server started for
  // the other branch is a different server even from the same worktree and the
  // same build, so the run must be able to tell them apart.
  base.E2E_SLACK_ORIGIN_SCENARIO = slackOriginScenario;
  base.E2E_MIGRATIONS_FOLDER = path.resolve(process.cwd(), "drizzle", "migrations");
  base.NODE_EXTRA_CA_CERTS = fakeGitLabCa.certificatePath;
  base[FAKE_GITLAB_CA_DIRECTORY_ENV] = fakeGitLabCa.directory;

  // The tenant lane tests an explicit loopback bind; the browser resolves
  // public names to that socket without modifying the host's DNS.
  const urlPort = new URL(baseURL).port || "80";
  base.PORT = urlPort;
  base.HOSTNAME = accountSubdomains ? "127.0.0.1" : "0.0.0.0";

  // Auth constants for the test harness.
  base.BETTER_AUTH_SECRET ??= "playwright-e2e-better-auth-secret-32chars-min";
  base.LOCAL_KBS_MASTER_KEY ??= TEST_LOCAL_KBS_MASTER_KEY;
  base.APP_SECRETS_KEYRING ??= TEST_APP_SECRETS_KEYRING;
  base.UNC_PUBLIC_URL = new URL(baseURL).origin;
  base.UNC_ACCOUNT_SUBDOMAINS = accountSubdomainsFlag();
  // A fixed instance admin: the oldest-user fallback depends on spec order.
  base.UNC_INSTANCE_ADMIN_EMAILS = E2E_INSTANCE_ADMIN_EMAIL;
  delete base.BETTER_AUTH_URL;
  delete base.MCP_PUBLIC_ORIGIN;
  delete base.NEXT_PUBLIC_APP_URL;
  // The Playwright process signs real coordinator/worker MCP session JWTs and
  // the separately-built server verifies them. This value is intentionally a
  // fixed test key; an explicit runner override is preserved on both sides.
  base.MCP_SESSION_JWT_SECRET ??= E2E_MCP_SESSION_JWT_SECRET;
  // Playwright puts FORCE_COLOR=1 under this env, and Node warns in every
  // server process when NO_COLOR is set too. With NO_COLOR, colour is off.
  if (base.NO_COLOR) base.FORCE_COLOR = "0";
  // The test-map schedule records the server's coverage per spec (see
  // e2e/harness/test-map-coverage-reporter.ts). Only the server gets
  // NODE_V8_COVERAGE: set on the whole run, every Playwright process would
  // dump its own coverage too.
  if (testMapCoverageDir) base.NODE_V8_COVERAGE = testMapCoverageDir;

  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

// Postgres mode recreates and migrates its scratch database first. The step
// exits before the server starts, so it stays out of the server's process group
// concerns (see web-server-command.ts).
const webServerCommand =
  e2eDb === "postgres"
    ? `${LOCAL_TSX_BIN} e2e/harness/prepare-e2e-postgres.ts && ${WEB_SERVER_COMMAND}`
    : WEB_SERVER_COMMAND;

function webServerLog(): string {
  const dir = path.resolve("e2e-logs");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "webserver.log");
}

const isolatedSpecs = [
  /onboarding-first-run\.spec\.ts/,
  ACCOUNT_SUBDOMAINS_SPEC,
  ...Object.values(REMOTE_SCENARIO_SPECS),
];
const nestedRuntimeIgnore = allowNestedRuntime
  ? isolatedSpecs
  : [...isolatedSpecs, /behavioral-runtime.*\.spec\.ts/];
const globalStateSpecs = specFilesPattern(globalServerStateSpecs(path.resolve("e2e")));

const blobReport = process.env.UNC_E2E_BLOB_REPORT;
const reporters: ReporterDescription[] = blobReport
  ? [["line"], ["blob", { outputFile: blobReport }]]
  : ci
    ? [
        ["line"],
        ["junit", { outputFile: "test-results/junit.xml" }],
        // playwright-report/ is a job artifact: it opens each failure's trace and screenshot.
        ["html", { open: "never" }],
      ]
    : [["list"]];
if (testMapCoverageDir) reporters.push(["./e2e/harness/test-map-coverage-reporter.ts"]);

const baselineProjects: PlaywrightTestConfig["projects"] = [
  {
    name: "onboarding",
    testMatch: /onboarding-first-run\.spec\.ts/,
    // Every other project waits on this one journey and its ten-minute budget.
    // An action or navigation that cannot complete fails within a minute and
    // names its locator instead of spending that budget silently.
    use: { ...browserUse, actionTimeout: 60_000, navigationTimeout: 60_000 },
  },
  {
    name: "chromium",
    testIgnore: [...nestedRuntimeIgnore, globalStateSpecs],
    dependencies: ["onboarding"],
    use: browserUse,
  },
  {
    // Specs sharing process-global server state (e2e/harness/global-state-specs.ts)
    // run beside the chromium project but one at a time among themselves.
    name: "global-state",
    testMatch: globalStateSpecs,
    testIgnore: nestedRuntimeIgnore,
    workers: 1,
    // Same browser as chromium, so the same screenshot baselines.
    snapshotPathTemplate:
      "{snapshotDir}/{testFileDir}/{testFileName}-snapshots/{arg}-chromium{-snapshotSuffix}{ext}",
    dependencies: ["onboarding"],
    use: browserUse,
  },
  ...(process.env.TRANSCRIPT_PERF_FIREFOX === "1"
    ? [
        {
          name: "firefox",
          testMatch: /(?:transcript-perf|chat-scroll-bottom|task-chat-interaction-perf)\.spec\.ts/,
          dependencies: ["onboarding"],
          use: { ...devices["Desktop Firefox"] },
        },
      ]
    : []),
];

export default defineConfig({
  testDir: "./e2e",
  // Runs after webServer is up (webServer is a config plugin, and plugin setup
  // precedes global setup) and before any spec: it refuses to let the run start
  // against a server this worktree did not build.
  globalSetup: "./e2e/global-setup.ts",
  // Hands the run lock back so the next run of this worktree can take the
  // server immediately instead of waiting for a pid-liveness reclaim.
  globalTeardown: "./e2e/global-teardown.ts",
  fullyParallel: true,
  forbidOnly: ci,
  retries: 0,
  // PGlite runs every query on the server's main thread, so more workers only
  // queue behind it. Real Postgres serves the workers' requests in parallel.
  workers,
  // CI keeps the job log short: `line` prints failures in full and one status
  // line otherwise, and JUnit XML feeds the CI test report that failure notices
  // read failed tests from.
  reporter: reporters,
  timeout: 30_000,
  // One worker drives one headless browser, so on an oversubscribed host a
  // fast server reply can take seconds to render. Playwright's 5s default
  // fails those waits; 20s matches the suites' UI_TIMEOUT constants. A passing
  // assertion still returns as soon as it holds.
  expect: { timeout: 20_000 },
  // retries is 0, so a failed test gets no second run to trace. Record every run and keep
  // the trace and a final screenshot only for the tests that fail.
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: accountSubdomains
    ? [
        {
          name: accountSubdomainsProject,
          testMatch: ACCOUNT_SUBDOMAINS_SPEC,
          use: accountSubdomainsBrowserUse,
          // Keep this scenario's traces out of the baseline run's cleanup.
          outputDir: `e2e-logs/${accountSubdomainsProject}-results`,
        },
      ]
    : remote
      ? [
          {
            // Its own fresh instance walks first-run onboarding itself, so it
            // depends on no other project.
            name: `remote-${remote}`,
            testMatch: REMOTE_SCENARIO_SPECS[remote],
            use: { ...browserUse, actionTimeout: 60_000, navigationTimeout: 60_000 },
            outputDir: `e2e-logs/remote-${remote}${remote === "cutover" ? "-" + cutoverCase() : ""}-results`,
          },
        ]
      : baselineProjects,
  webServer: {
    // On CI the server's own output goes to e2e-logs/webserver.log, a job artifact. The line
    // reporter relays every output chunk with blank lines around it, which pushed the job log
    // past GitLab's 4 MiB trace limit. The redirect binds to the final `exec`, so
    // ensure-build's output stays in the job log.
    command: ci ? `${webServerCommand} >>${webServerLog()} 2>&1` : webServerCommand,
    url: accountSubdomains ? new URL("/api/health", serverProbeBaseURL(baseURL)).href : baseURL,
    reuseExistingServer: !ci && remote !== "cutover",
    // Every mode may have to run `next build` first (ensure-build).
    timeout: 600_000,
    stdout: "pipe",
    stderr: "pipe",
    env: webServerEnv(),
  },
});
