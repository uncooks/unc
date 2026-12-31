import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  expectedIdentity,
  fakeGitLabCaDirectory,
  resolveBaseURL,
  serverKey,
} from "../../e2e/harness/server-identity";
import {
  ACCOUNT_SUBDOMAINS_ENV,
  ACCOUNT_SUBDOMAINS_SPEC,
  selectAccountSubdomains,
} from "../../e2e/harness/account-subdomains";
import { splitCiSpecs } from "../../e2e/harness/remote-scenarios";
import { FAKE_UNC_CLOUD_CONTROL_KEY_ENV } from "../../e2e/helpers/fake-unc-cloud";
import { oauthConfigFingerprint } from "@/server/e2e/server-identity";
import { skipE2EBranchOperations } from "@/server/git/e2e-branch-operations";
import { assertRealGitOptIn } from "../../e2e/helpers/behavioral-runtime";
import { TEST_LOCAL_KBS_MASTER_KEY } from "../fixtures/kbs";
import { TEST_APP_SECRETS_KEYRING } from "../fixtures/app-secrets";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

it.each([
  { nested: "1", realGit: undefined, expected: "1", root: undefined, appKeyring: undefined },
  { nested: "1", realGit: "0", expected: "0", root: undefined, appKeyring: undefined },
  { nested: "1", realGit: "1", expected: "1", root: undefined, appKeyring: undefined },
  {
    nested: undefined,
    realGit: undefined,
    expected: undefined,
    root: undefined,
    appKeyring: undefined,
  },
  { nested: undefined, realGit: "1", expected: "1", root: undefined, appKeyring: undefined },
  {
    nested: "1",
    realGit: "1",
    expected: "1",
    root: "ab".repeat(32),
    appKeyring: `new:${"cd".repeat(32)},old:${"ef".repeat(32)}`,
  },
])(
  "configures branch operations before server identity for nested=$nested, realGit=$realGit",
  async ({ nested, realGit, expected, root, appKeyring }) => {
    const registry = mkdtempSync(path.join(tmpdir(), "unc-playwright-config-"));
    directories.push(registry);
    vi.stubEnv("UNC_E2E_PORT_REGISTRY", registry);
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("E2E_SLACK_ORIGIN_SCENARIO", "unhealthy");
    vi.stubEnv(ACCOUNT_SUBDOMAINS_ENV, undefined);
    vi.stubEnv("UNC_E2E_ALLOW_NESTED_RUNTIME", nested);
    vi.stubEnv("UNC_E2E_REAL_GIT", realGit);
    vi.stubEnv("LOCAL_KBS_MASTER_KEY", root);
    vi.stubEnv("APP_SECRETS_KEYRING", appKeyring);
    vi.stubEnv("UNC_CLOUD_URL", "https://127.0.0.1:34567");
    vi.stubEnv("UNC_CLOUD_ACCESS", "none");
    vi.stubEnv(FAKE_UNC_CLOUD_CONTROL_KEY_ENV, "fixture-control-key");
    vi.stubEnv("PLAYWRIGHT_BASE_URL", undefined);
    vi.stubEnv("UNC_E2E_GITLAB_CA_DIR", undefined);
    vi.stubEnv("UNC_E2E_BEHAVIORAL_EXCLUSION_NOTIFIED", "1");
    vi.stubEnv("NODE_EXTRA_CA_CERTS", process.env.NODE_EXTRA_CA_CERTS);
    vi.stubEnv("UNC_TEST_RUN_DIR", process.env.UNC_TEST_RUN_DIR);
    vi.resetModules();

    const { default: config } = await import("../../playwright.config");
    if (process.env.UNC_TEST_RUN_DIR) directories.push(process.env.UNC_TEST_RUN_DIR);
    const server = config.webServer;
    if (!server || Array.isArray(server)) throw new Error("Expected one Playwright server");

    expect(process.env.UNC_E2E_REAL_GIT).toBe(expected);
    expect(server.env?.UNC_E2E_REAL_GIT).toBe(expected);
    expect(process.env.LOCAL_KBS_MASTER_KEY).toBe(root ?? TEST_LOCAL_KBS_MASTER_KEY);
    expect(server.env?.LOCAL_KBS_MASTER_KEY).toBe(process.env.LOCAL_KBS_MASTER_KEY);
    expect(process.env.APP_SECRETS_KEYRING).toBe(appKeyring ?? TEST_APP_SECRETS_KEYRING);
    expect(server.env?.APP_SECRETS_KEYRING).toBe(process.env.APP_SECRETS_KEYRING);
    expect(server.env?.UNC_CLOUD_URL).toBe("https://127.0.0.1:34567");
    expect(server.env?.UNC_CLOUD_ACCESS).toBe("none");
    expect(server.env?.[FAKE_UNC_CLOUD_CONTROL_KEY_ENV]).toBe("fixture-control-key");
    expect(skipE2EBranchOperations()).toBe(expected !== "1");
    expect(serverKey().endsWith("#real-git")).toBe(expected === "1");
    expect(process.env.UNC_E2E_GITLAB_CA_DIR).toBe(fakeGitLabCaDirectory());
    expect(server.env?.UNC_E2E_GITLAB_CA_DIR).toBe(fakeGitLabCaDirectory());
    if (nested === "1") {
      if (expected === "1") expect(assertRealGitOptIn).not.toThrow();
      else expect(assertRealGitOptIn).toThrow("require real provider branch operations");
    }
  },
);

it.each(["enabled", "rollback", "baseline"] as const)(
  "isolates the account-subdomains scenario (%s)",
  async (mode) => {
    const tenant = mode !== "baseline";
    const enabled = mode === "enabled";
    const registry = mkdtempSync(path.join(tmpdir(), "unc-playwright-config-"));
    directories.push(registry);
    vi.stubEnv("UNC_E2E_PORT_REGISTRY", registry);
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("E2E_SLACK_ORIGIN_SCENARIO", "unhealthy");
    vi.stubEnv("UNC_E2E_ALLOW_NESTED_RUNTIME", undefined);
    vi.stubEnv("UNC_E2E_BEHAVIORAL_EXCLUSION_NOTIFIED", "1");
    vi.stubEnv(ACCOUNT_SUBDOMAINS_ENV, undefined);
    vi.stubEnv("PLAYWRIGHT_BASE_URL", undefined);
    vi.stubEnv("UNC_E2E_GITLAB_CA_DIR", undefined);
    vi.stubEnv("NODE_EXTRA_CA_CERTS", undefined);
    vi.stubEnv("UNC_TEST_RUN_DIR", undefined);
    vi.stubEnv("LOCAL_KBS_MASTER_KEY", TEST_LOCAL_KBS_MASTER_KEY);
    vi.stubEnv("APP_SECRETS_KEYRING", TEST_APP_SECRETS_KEYRING);
    // An inherited app flag cannot change the launcher-selected server config.
    vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", enabled ? "false" : "true");
    const baselineKey = serverKey();
    selectAccountSubdomains([
      "test",
      tenant ? "e2e/account-subdomains.spec.ts" : "auth-redirect.spec.ts",
    ]);
    const enabledKey = serverKey();
    if (mode === "rollback") vi.stubEnv(ACCOUNT_SUBDOMAINS_ENV, "rollback");
    const launcherBaseURL = resolveBaseURL();
    vi.resetModules();

    const { default: config } = await import("../../playwright.config");
    if (process.env.UNC_TEST_RUN_DIR) directories.push(process.env.UNC_TEST_RUN_DIR);
    const server = config.webServer;
    if (!server || Array.isArray(server)) throw new Error("Expected one Playwright server");

    const port = new URL(launcherBaseURL).port;
    expect(server.env?.PORT).toBe(port);
    expect(config.use?.baseURL).toBe(launcherBaseURL);
    expect(server.env?.UNC_PUBLIC_URL).toBe(launcherBaseURL);
    expect(server.env?.UNC_ACCOUNT_SUBDOMAINS).toBe(enabled ? "true" : "false");
    expect(expectedIdentity().oauthConfigFingerprint).toBe(oauthConfigFingerprint(server.env));
    if (tenant) {
      expect(serverKey()).not.toBe(baselineKey);
      if (!enabled) expect(serverKey()).not.toBe(enabledKey);
      expect(launcherBaseURL).toBe(`http://unc.test:${port}`);
      expect(server.url).toBe(`http://127.0.0.1:${port}/api/health`);
      expect(server.env?.HOSTNAME).toBe("127.0.0.1");
      expect(config.projects).toHaveLength(1);
      const project = config.projects?.[0];
      expect(project?.name).toBe(enabled ? "account-subdomains" : "account-subdomains-rollback");
      expect(project?.testMatch).toEqual(ACCOUNT_SUBDOMAINS_SPEC);
      expect(project?.use?.channel).toBe("chromium");
      expect(project?.use?.launchOptions?.args).toEqual([
        "--host-resolver-rules=MAP *.unc.test 127.0.0.1, MAP unc.test 127.0.0.1",
        `--unsafely-treat-insecure-origin-as-secure=http://unc.test:${port},http://acme.unc.test:${port},http://beta.unc.test:${port}`,
      ]);
    } else {
      expect(serverKey()).toBe(baselineKey);
      expect(server.url).toBe(`http://127.0.0.1:${port}`);
      const chromium = config.projects?.find((project) => project.name === "chromium");
      expect(chromium?.testIgnore).toContainEqual(ACCOUNT_SUBDOMAINS_SPEC);
      expect(chromium?.use?.launchOptions?.args).toBeUndefined();
    }
  },
);

it("rejects a baseline URL override in the account-subdomains scenario", () => {
  vi.stubEnv(ACCOUNT_SUBDOMAINS_ENV, "1");
  vi.stubEnv("PLAYWRIGHT_BASE_URL", "http://127.0.0.1:23456");
  expect(() => resolveBaseURL()).toThrow("requires PLAYWRIGHT_BASE_URL=http://unc.test:<port>");
});

it("partitions bare CI shard files without dropping any scenario or baseline spec", () => {
  expect(
    splitCiSpecs([
      "test",
      "auth.spec.ts",
      "onboarding-remote-fixtures.spec.ts",
      "page-routes.spec.ts",
    ]),
  ).toEqual([
    { specs: ["auth.spec.ts", "page-routes.spec.ts"] },
    { specs: ["onboarding-remote-fixtures.spec.ts"] },
  ]);
  expect(
    splitCiSpecs([
      "test",
      "account-subdomains.spec.ts",
      "auth.spec.ts",
      "project-remotes-cutover.spec.ts",
    ]),
  ).toEqual([
    { specs: ["auth.spec.ts"] },
    { specs: ["account-subdomains.spec.ts"], accountSubdomains: "1" },
    { specs: ["account-subdomains.spec.ts"], accountSubdomains: "rollback" },
    { specs: ["project-remotes-cutover.spec.ts"] },
  ]);
  expect(splitCiSpecs(["test", "project-remotes-cutover.spec.ts"])).toBeNull();
  expect(splitCiSpecs(["test", "account-subdomains.spec.ts", "-g", "tenant"])).toBeNull();
});
