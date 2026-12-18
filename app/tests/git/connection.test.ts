import { refreshBranchRules, refreshProjectBranchRules } from "@/server/git/branch-rules";
import {
  assertRemoteBranchRules,
  refreshRemoteBranchRules,
  refreshRemoteSettingsBranchRules,
} from "@/server/git/remote-branch-rules";
import { remoteConnections, requireRemoteSelection } from "@/server/git/remote-connection";
import { patSecretTimestamp } from "@/server/git/pat-storage";
import { setDefaultProjectRemote } from "@/server/git/project-remotes";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { GithubAppAdministrationReadRequiredError, GitProviderError } from "@/server/git/errors";
import { RuntimeGitProvider } from "@/server/git/provider";
import { checkBranchExists } from "@/server/git/validate-project-credentials";
import { ensureBaseBranchAvailable } from "@/server/engine/runtime-pinning";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgeIdentityProviderId,
  githubUserCanWrite,
  gitlabUserCanWrite,
} from "@/server/git/forge-identity";
import {
  forgeSenderLinkingAvailable,
  loopNeedsLinkedSender,
} from "@/server/integrations/forge/sender-linking";
import {
  senderLinkUnavailableEventCopy,
  senderLinkUnavailableLoopCopy,
} from "@/lib/sender-linking";
import { encryptGitlabInstanceSecret } from "@/server/app-secrets";
import { eq, isNull, sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { formatConnectionLabel, NOT_CONNECTED_LABEL } from "@/lib/connection-label";
import { canCreateCodeDeliverable } from "@/lib/task-ui-capabilities";
import {
  accountIntegrations,
  projects,
  projectBranchRules,
  projectGitRemotes,
  secrets,
} from "@/server/db/schema";
import { projectRepoSelection } from "@/server/engine/repo";
import {
  connectionReadySql,
  projectConnectionTargetSql,
  resolveProjectConnections,
  resolveTargetConnection,
  selectProjectConnections,
  toConnectionView,
} from "@/server/git/connection";
import { selectedCredentialRelation } from "@/server/git/connection-candidates";
import {
  GITLAB_BOT_PROJECT_SPECIFICITY,
  GITLAB_BOT_REPOSITORY_UNRESOLVED,
  GITLAB_BOT_TOKEN_INVALID,
  gitlabBotCoverageSource,
  gitlabBotMatchPathsSql,
  isAccountGitlabBotUser,
  repoUrlHost,
} from "@/server/git/gitlab-bot/coverage";
import {
  gitlabHostOps,
  probeGitlabBot,
  setGitlabHostOpsForTests,
  unsavedBotCredential,
} from "@/server/git/gitlab-bot/host-ops";
import { currentCredentialAuthority, resolveGitCredential } from "@/server/git/credentials";
import {
  canonicalRepoUrl,
  parseGitHubRepoUrl,
  parseGitLabRepoUrl,
  repositoryCoordinates,
} from "@/server/git/repo-url";
import { canonicalGitlabBotHost } from "@/server/git/gitlab-bot/config";
import { gitTokenBinding } from "@/lib/sealed-secret";
import {
  createTestDatabase,
  destroyTestDatabase,
  instrumentPgliteStatements,
  type TestDb,
} from "../helpers/db";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import {
  fakeBotUser,
  installFakeGitlabHost,
  sealBotToken,
  seedGitlabBot,
} from "../helpers/fake-gitlab-bot";
import {
  coverRepository,
  grantFakeIntegration,
  installFakeCoverage,
  installFakeProjectProblem,
  seedFakeIntegration,
  uninstallFakeCoverage,
} from "../helpers/fake-coverage";
import { stubFakeGithubAppEnv } from "../helpers/fake-github-app";
import { seedAccount, seedProjectGitToken } from "../helpers/secrets";

import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import { GithubAppApiError } from "@/server/git/github-app/client";
import { GITHUB_APP_OPERATION_PERMISSIONS } from "@/server/git/github-app/operation-permissions";
import { GITHUB_APP_DEFAULT_PERMISSIONS } from "@/server/git/github-app/manifest";
import { GITHUB_APP_ENV_KEYS } from "@/server/git/github-app/config";
import {
  GITHUB_APP_ADMINISTRATION_READ_MESSAGE,
  GITHUB_APP_ADMINISTRATION_READ_REQUIRED,
} from "@/lib/connection-label";

const ACCOUNT = "conn-account";
const PROJECT = "conn-project";
const REPO = "https://github.com/acme/platform";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  await seedAccount(db, { id: ACCOUNT, slug: ACCOUNT });
  await db.insert(projects).values({
    id: PROJECT,
    slug: PROJECT,
    accountId: ACCOUNT,
    repoUrl: REPO,
    defaultBranch: "main",
    gitProvider: "github",
  });
  await installFakeCoverage(db);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  uninstallFakeCoverage();
  await destroyTestDatabase(pglite);
});

/** Both halves of the policy for the stored project; they must agree. */
async function outcome() {
  const [row] = await db
    .select({ ...projectRepoSelection(), sqlReady: connectionReadySql() })
    .from(projects)
    .where(eq(projects.id, PROJECT));
  if (!row) throw new Error("project missing");
  const [connection] = await resolveProjectConnections(db, [row]);
  if (!connection) throw new Error("connection missing");
  const identities = await db.execute<{
    kind: string;
    integration_id: string | null;
    credential_key: string;
    narrow_key: string;
  }>(sql`
    SELECT identity.kind, identity.integration_id,identity.credential_key, narrow.credential_key AS narrow_key FROM projects
    CROSS JOIN LATERAL (${selectedCredentialRelation(projectConnectionTargetSql())}) identity
    CROSS JOIN LATERAL (${selectedCredentialRelation(projectConnectionTargetSql(), { identityOnly: true })}) narrow
    WHERE projects.id = ${PROJECT}`);
  expect(identities.rows[0]).toMatchObject({
    kind: connection.kind ?? "none",
    integration_id: connection.integrationId,
  });
  expect(identities.rows[0]?.narrow_key).toBe(identities.rows[0]?.credential_key);
  expect(row.sqlReady).toBe(connection.ready);
  expect(row.connectionReady).toBe(connection.ready);
  return connection;
}

describe("commenter identity and permission", () => {
  it("maps public hosts and account-scoped GitLab hosts while preserving non-default ports", async () => {
    await db.insert(accountIntegrations).values({
      id: "comment-gitlab-instance",
      displayName: "Comment GitLab",
      accountId: ACCOUNT,
      provider: "gitlab_instance",
      externalId: "gitlab.example.test:8443",
      config: { applicationId: "app", clientSecretCiphertext: "as1.synthetic" },
    });
    const resolve = (provider: "github" | "gitlab", host: string, accountId = ACCOUNT) =>
      forgeIdentityProviderId(db, { accountId, provider, host });
    expect(await resolve("github", "GITHUB.COM:443")).toBe("github");
    expect(await resolve("github", "github.example.test")).toBeNull();
    expect(await resolve("gitlab", "gitlab.com")).toBe("gitlab");
    expect(await resolve("gitlab", "GITLAB.EXAMPLE.TEST:8443")).toBe(
      "gitlab:comment-gitlab-instance",
    );
    expect(await resolve("gitlab", "gitlab.example.test")).toBeNull();
    expect(await resolve("gitlab", "gitlab.example.test:8443", "other-account")).toBeNull();
    expect(await resolve("gitlab", "gitlab.com/other")).toBeNull();
  });

  it("requires writer access and binds a GitHub permission result to the author id", () => {
    for (const permission of ["admin", "write", "read", "none"] as const) {
      expect(githubUserCanWrite({ permission, userId: "42" }, "42")).toBe(
        permission === "admin" || permission === "write",
      );
      expect(githubUserCanWrite({ permission, userId: "43" }, "42")).toBe(false);
    }
    expect(gitlabUserCanWrite({ accessLevel: 20 })).toBe(false);
    expect(gitlabUserCanWrite({ accessLevel: 30 })).toBe(true);
    expect(gitlabUserCanWrite({ accessLevel: 50 })).toBe(true);
  });

  it("uses instance GitHub sign-in independently of the project token", async () => {
    for (const key of GITHUB_APP_ENV_KEYS) vi.stubEnv(key, undefined);
    await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
    const input = { accountId: ACCOUNT, provider: "github", host: "github.com" } as const;
    expect(await forgeSenderLinkingAvailable(db, input)).toBe(false);

    stubFakeGithubAppEnv(vi.stubEnv);
    expect(await forgeSenderLinkingAvailable(db, input)).toBe(true);
    expect(await forgeSenderLinkingAvailable(db, { ...input, host: "github.example.test" })).toBe(
      false,
    );
  });

  it("uses the GitLab.com OAuth pair and exact account-scoped self-hosted namespace", async () => {
    vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_ID", undefined);
    vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_SECRET", undefined);
    const available = (host: string, accountId = ACCOUNT) =>
      forgeSenderLinkingAvailable(db, { accountId, provider: "gitlab", host });
    expect(await available("gitlab.com")).toBe(false);
    vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_ID", "test-app");
    vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_SECRET", "test-secret");
    expect(await available("gitlab.com")).toBe(true);
    expect(await available("gitlab.example.test:8443")).toBe(false);

    const id = "sender-linking-gitlab-instance";
    await db.insert(accountIntegrations).values({
      id,
      displayName: "GitLab sign-in",
      accountId: ACCOUNT,
      provider: "gitlab_instance",
      externalId: "gitlab.example.test:8443",
      config: {
        applicationId: "test-app",
        clientSecretCiphertext: encryptGitlabInstanceSecret(id, "test-secret"),
      },
    });
    expect(await available("GITLAB.EXAMPLE.TEST:8443")).toBe(true);
    expect(await available("gitlab.example.test")).toBe(false);
    expect(await available("gitlab.example.test:8443", "other-account")).toBe(false);
  });

  it.each(["github", "gitlab"] as const)(
    "requires linked senders only for human-only %s loop triggers",
    (provider) => {
      const needsLink = (...types: string[]) =>
        loopNeedsLinkedSender(
          provider,
          types.map((type) => `${provider}.${type}`),
        );
      expect(needsLink("comment.created", "issue.updated", "pr.updated", "review.submitted")).toBe(
        true,
      );
      for (const machine of ["ci", "deployment", "release", "tag", "push"]) {
        expect(needsLink(machine)).toBe(false);
        expect(needsLink("comment.created", machine)).toBe(false);
      }
      expect(needsLink()).toBe(false);
      expect(needsLink("unknown")).toBe(false);
      expect(needsLink("comment.deleted")).toBe(false);
      expect(loopNeedsLinkedSender("slack", ["slack.app_mention"])).toBe(false);
    },
  );

  it("explains sender linking separately for loop settings and ignored events", () => {
    expect(senderLinkUnavailableLoopCopy("github")).toContain(
      "An instance admin can set up the GitHub App to enable this loop.",
    );
    expect(senderLinkUnavailableEventCopy("gitlab")).toBe(
      "Ignored: loops triggered by people on GitLab are disabled because this unc instance can't link GitLab accounts (GitLab sign-in isn't configured). An instance admin can set up GitLab sign-in to enable them.",
    );
  });
});

describe("connection readiness parity", () => {
  it("PAT only: ready on the PAT", async () => {
    await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
    const connection = await outcome();
    expect(connection).toMatchObject({ kind: "pat", ready: true, problems: [], fence: null });
    expect(connection.label).toBe("Personal access token (fallback)");
  });

  it("nothing configured: not ready with no_credential", async () => {
    const connection = await outcome();
    expect(connection).toMatchObject({ kind: null, ready: false, label: NOT_CONNECTED_LABEL });
    expect(connection.problems.map((p) => p.code)).toEqual(["no_credential"]);
  });

  it("PAT plus a covering source: the source wins and carries its fence", async () => {
    await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
    const integrationId = await seedFakeIntegration(db, { accountId: ACCOUNT });
    const { forgeRepoId } = await coverRepository(db, {
      integrationId,
      accountId: ACCOUNT,
      repoUrl: REPO,
    });
    const connection = await outcome();
    expect(connection).toMatchObject({
      kind: "github_app",
      integrationId,
      ready: true,
      forgeRepoId,
      label: "GitHub App · installation acme",
      fence: { integrationId, lifecycleRevision: 0, accessRevision: 0 },
    });
  });

  it("selected access counts only for granted projects", async () => {
    const integrationId = await seedFakeIntegration(db, {
      accountId: ACCOUNT,
      accessMode: "selected_projects",
    });
    await coverRepository(db, { integrationId, accountId: ACCOUNT, repoUrl: REPO });
    expect((await outcome()).ready).toBe(false);
    await grantFakeIntegration(db, { integrationId, accountId: ACCOUNT, projectId: PROJECT });
    expect(await outcome()).toMatchObject({ kind: "github_app", ready: true });
  });

  it("a NULL project id sees all-projects coverage only", async () => {
    const selected = await seedFakeIntegration(db, {
      accountId: ACCOUNT,
      accessMode: "selected_projects",
    });
    await coverRepository(db, { integrationId: selected, accountId: ACCOUNT, repoUrl: REPO });
    await grantFakeIntegration(db, {
      integrationId: selected,
      accountId: ACCOUNT,
      projectId: PROJECT,
    });
    const target = {
      projectId: null,
      accountId: ACCOUNT,
      provider: "github" as const,
      repoUrl: REPO,
      forgeRepoId: null,
    };
    expect((await resolveTargetConnection(db, target, { hasPat: false })).candidates).toEqual([]);
    const all = await seedFakeIntegration(db, { accountId: ACCOUNT });
    await coverRepository(db, { integrationId: all, accountId: ACCOUNT, repoUrl: REPO });
    const resolved = await resolveTargetConnection(db, target, { hasPat: false });
    expect(resolved.connection).toMatchObject({ integrationId: all, ready: true });
  });

  it("a disabled integration covers nothing", async () => {
    await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
    const integrationId = await seedFakeIntegration(db, { accountId: ACCOUNT });
    await coverRepository(db, { integrationId, accountId: ACCOUNT, repoUrl: REPO });
    await db
      .update(accountIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "revoked" })
      .where(eq(accountIntegrations.id, integrationId));
    expect(await outcome()).toMatchObject({ kind: "pat", ready: true });
  });

  it.each([false, true])("two top candidates are ambiguous (PAT stored: %s)", async (withPat) => {
    if (withPat) await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
    for (let i = 0; i < 2; i++) {
      const integrationId = await seedFakeIntegration(db, { accountId: ACCOUNT });
      await coverRepository(db, {
        integrationId,
        accountId: ACCOUNT,
        repoUrl: REPO,
        kind: "gitlab_bot",
      });
    }
    const connection = await outcome();
    expect(connection).toMatchObject({ kind: null, ready: false, candidate: null });
    expect(connection.problems.map((p) => p.code)).toEqual(["ambiguous_coverage"]);
  });

  it("a lower-specificity second candidate does not compete", async () => {
    const group = await seedFakeIntegration(db, { accountId: ACCOUNT });
    const project = await seedFakeIntegration(db, { accountId: ACCOUNT });
    await coverRepository(db, {
      integrationId: group,
      accountId: ACCOUNT,
      repoUrl: REPO,
      kind: "gitlab_bot",
      specificity: 1,
    });
    await coverRepository(db, {
      integrationId: project,
      accountId: ACCOUNT,
      repoUrl: REPO,
      kind: "gitlab_bot",
      specificity: 2,
    });
    expect(await outcome()).toMatchObject({ integrationId: project, ready: true });
  });

  it("a project problem blocks even with a PAT", async () => {
    await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
    installFakeProjectProblem(PROJECT, { code: "repo_moved", message: "The repository moved." });
    const connection = await outcome();
    expect(connection).toMatchObject({ kind: "pat", ready: false });
    expect(connection.problems).toEqual([{ code: "repo_moved", message: "The repository moved." }]);
  });

  it("the browser view and capability follow readiness", async () => {
    const notReady = toConnectionView(await outcome());
    expect(canCreateCodeDeliverable({ repoUrl: REPO, connection: notReady })).toBe(false);
    await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
    const ready = toConnectionView(await outcome());
    expect(ready).toEqual({
      kind: "pat",
      integrationId: null,
      label: "Personal access token (fallback)",
      ready: true,
      problems: [],
      warnings: [],
    });
    expect(canCreateCodeDeliverable({ repoUrl: REPO, connection: ready })).toBe(true);
    expect(canCreateCodeDeliverable({ repoUrl: null, connection: ready })).toBe(false);
    expect(canCreateCodeDeliverable({ repoUrl: REPO, connection: null })).toBe(false);
  });
});

describe("formatConnectionLabel", () => {
  it("renders the frame 7 strings", () => {
    expect(formatConnectionLabel({ kind: "github_app", account: "acme" })).toBe(
      "GitHub App · installation acme",
    );
    expect(
      formatConnectionLabel({
        kind: "gitlab_bot",
        login: "unc-bot",
        namespaceKind: "group",
        path: "acme/platform",
      }),
    ).toBe("GitLab bot · @unc-bot (group acme/platform)");
    expect(formatConnectionLabel({ kind: "pat" })).toBe("Personal access token (fallback)");
    expect(formatConnectionLabel(null)).toBe("Not connected");
  });
});

/** Production coverage relation, exercised without the fake registry. */
describe("GitHub App coverage", () => {
  async function install(id = "app-42", externalId = "42") {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    uninstallFakeCoverage();
    await db.insert(accountIntegrations).values({
      id,
      externalId,
      accountId: ACCOUNT,
      provider: "github_app",
      displayName: "Acme",
      accessMode: "all_projects",
      config: {
        targetLogin: "Acme",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: new Date().toISOString(),
      },
      coverage: [{ repoId: "7", fullName: "Acme/Platform", key: "acme/platform" }],
    });
  }
  it.each([REPO, "https://www.github.com/ACME/Platform.git/"])(
    "matches a canonical key: %s",
    async (repoUrl) => {
      await install();
      await db.update(projects).set({ repoUrl }).where(eq(projects.id, PROJECT));
      expect(await outcome()).toMatchObject({
        kind: "github_app",
        ready: true,
        label: "GitHub App · installation Acme",
        candidate: { forgeRepoId: "7", specificity: 1 },
      });
    },
  );
  it.each(["", ":443"])("selects GitHub App coverage for HTTP alias port %j", async (port) => {
    await install();
    await db
      .update(projects)
      .set({ repoUrl: `http://github.com${port}/acme/platform` })
      .where(eq(projects.id, PROJECT));
    expect(await outcome()).toMatchObject({ kind: "github_app", ready: true });
  });
  it("matches the numeric identity before the name", async () => {
    await install();
    await db
      .update(projects)
      .set({ repoUrl: "https://github.com/renamed/repo", forgeRepoId: "7" })
      .where(eq(projects.id, PROJECT));
    expect(await outcome()).toMatchObject({ kind: "github_app", ready: true });
    await db
      .update(projects)
      .set({ repoUrl: REPO, forgeRepoId: "8" })
      .where(eq(projects.id, PROJECT));
    expect(await outcome()).toMatchObject({ ready: false, candidate: null });
  });
  it.each([
    "http://github.com:80/acme/platform",
    "https://github.com:8443/acme/platform",
    "https://github.com/acme/platform/tree/main",
    "https://github.com/acme/platform?x=1",
  ])("leaves non-canonical URLs to the PAT: %s", async (repoUrl) => {
    await install();
    await db.update(projects).set({ repoUrl }).where(eq(projects.id, PROJECT));
    await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
    expect(await outcome()).toMatchObject({ kind: "pat", ready: true });
  });
  it.each(["suspended", "sync_failed", "uninstalled", "ungranted"])(
    "excludes %s installations",
    async (state) => {
      await install();
      const [row] = await db
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, "app-42"));
      if (!row?.config || !("targetLogin" in row.config)) throw new Error("installation missing");
      await db
        .update(accountIntegrations)
        .set({
          ...(state === "suspended"
            ? { config: { ...row.config, suspendedAt: new Date().toISOString() } }
            : {}),
          ...(state === "sync_failed" ? { healthError: "sync_failed" } : {}),
          ...(state === "uninstalled"
            ? { disabledAt: new Date(), disabledReason: "uninstalled" }
            : {}),
          ...(state === "ungranted" ? { accessMode: "selected_projects" as const } : {}),
        })
        .where(eq(accountIntegrations.id, "app-42"));
      expect(await outcome()).toMatchObject({ ready: false, candidate: null });
    },
  );
  it("honors project grants and rejects ambiguous installations", async () => {
    await install();
    await db
      .update(accountIntegrations)
      .set({ accessMode: "selected_projects" })
      .where(eq(accountIntegrations.id, "app-42"));
    await grantFakeIntegration(db, {
      integrationId: "app-42",
      projectId: PROJECT,
      accountId: ACCOUNT,
    });
    expect(await outcome()).toMatchObject({ kind: "github_app", ready: true });
    await install("app-43", "43");
    expect(await outcome()).toMatchObject({
      ready: false,
      kind: null,
      problems: [{ code: "ambiguous_coverage" }],
    });
  });
});

describe("GitLab bot coverage source", () => {
  const HOST = "gitlab.example";
  const group = (path: string, accessLevel = 30) => ({ kind: "group" as const, path, accessLevel });
  const project = (path: string, accessLevel = 30) => ({
    kind: "project" as const,
    path,
    accessLevel,
    projectId: "55",
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    uninstallFakeCoverage();
    // A resolved GitLab project id; the unresolved case has its own test.
    await db
      .update(projects)
      .set({ gitProvider: "gitlab", repoUrl: `https://${HOST}/team/app`, forgeRepoId: "77" })
      .where(eq(projects.id, PROJECT));
  });

  afterEach(() => {
    setGitlabHostOpsForTests(null);
  });

  async function pointAt(path: string, host = HOST) {
    await db
      .update(projects)
      .set({ repoUrl: `https://${host}/${path}` })
      .where(eq(projects.id, PROJECT));
  }

  it("knows the account's bot users on a host whatever their grants or health", async () => {
    await seedGitlabBot(db, {
      accountId: ACCOUNT,
      botUserId: "917",
      memberships: [group("team")],
      healthError: GITLAB_BOT_TOKEN_INVALID,
      grants: [],
    });
    const isBot = (input: { accountId?: string; host?: string; userId?: string }) =>
      isAccountGitlabBotUser(db, {
        accountId: input.accountId ?? ACCOUNT,
        host: input.host ?? HOST,
        userId: input.userId ?? "917",
      });
    expect(await isBot({})).toBe(true);
    expect(await isBot({ host: "other.example" })).toBe(false);
    expect(await isBot({ userId: "918" })).toBe(false);
    expect(await isBot({ accountId: "another-account" })).toBe(false);
    expect(repoUrlHost("https://GitLab.Example/team/app")).toBe(HOST);
    expect(repoUrlHost("git@gitlab.example:team/app")).toBeNull();
  });

  it.each([
    ["a literal dot segment", "team/../secret/repo"],
    ["a percent-encoded dot segment", "team/%2e%2e/secret/repo"],
    ["a mixed-encoding dot segment", "team/.%2E/secret/repo"],
    ["a single dot segment", "team/./secret/repo"],
  ])(
    "%s never borrows the coverage of the group before it, stored or submitted",
    async (_name, path) => {
      await seedGitlabBot(db, { accountId: ACCOUNT, memberships: [group("team")] });
      // A row stored before input canonicalization: the SQL guard refuses it.
      await db
        .update(projects)
        .set({ repoUrl: `https://${HOST}/${path}` })
        .where(eq(projects.id, PROJECT));
      const stored = await outcome();
      expect(stored.kind).not.toBe("gitlab_bot");
      expect(stored.problems.map((p) => p.code)).toEqual(["no_credential"]);
      // A submitted URL never reaches storage or dispatch.
      expect(() => canonicalRepoUrl(`https://${HOST}/${path}`)).toThrow(/segments/);
      expect(() => parseGitLabRepoUrl(`https://${HOST}/${path}`)).toThrow(/segments/);
    },
  );

  it("refuses a tab-split dot segment and an encoded separator on input", () => {
    expect(() => canonicalRepoUrl(`https://${HOST}/team/.\t./secret/repo`)).toThrow(/segments/);
    expect(() => canonicalRepoUrl(`https://${HOST}/team%2fsecret/repo`)).toThrow(/segments/);
    expect(() => canonicalRepoUrl(`https://${HOST}/team\\..\\secret/repo`)).toThrow(/segments/);
    expect(canonicalRepoUrl(` https://GitLab.Example/Team/App.git `)).toBe(
      "https://gitlab.example/Team/App.git",
    );
  });

  it("an explicit default TLS port names the same host for coverage and the self-filter", async () => {
    const bot = await seedGitlabBot(db, {
      accountId: ACCOUNT,
      botUserId: "917",
      memberships: [group("team")],
    });
    // A row stored before input canonicalization keeps its `:443`.
    await db
      .update(projects)
      .set({ repoUrl: `https://${HOST}:443/team/app` })
      .where(eq(projects.id, PROJECT));
    expect(await outcome()).toMatchObject({ kind: "gitlab_bot", integrationId: bot, ready: true });
    const host = repoUrlHost(`https://${HOST}:443/team/app`);
    expect(host).toBe(HOST);
    expect(
      await isAccountGitlabBotUser(db, { accountId: ACCOUNT, host: host ?? "", userId: "917" }),
    ).toBe(true);
    expect(canonicalRepoUrl(`https://${HOST}:443/team/app`)).toBe(`https://${HOST}/team/app`);
  });

  it("selects GitLab bot coverage on the explicit TLS endpoint, not the HTTP default", async () => {
    const bot = await seedGitlabBot(db, {
      accountId: ACCOUNT,
      host: `${HOST}:80`,
      memberships: [group("team")],
    });
    const repoUrl = canonicalRepoUrl(`http://${HOST}:80/team/app`);
    await db.update(projects).set({ repoUrl }).where(eq(projects.id, PROJECT));
    expect(await outcome()).toMatchObject({ kind: "gitlab_bot", integrationId: bot });
    await db
      .update(projects)
      .set({ repoUrl: `http://${HOST}/team/app` })
      .where(eq(projects.id, PROJECT));
    expect(await outcome()).toMatchObject({ candidate: null });
  });

  it("an IPv6 literal host covers like any other host", async () => {
    const host = canonicalGitlabBotHost("https://[FD00:0::10]:8443");
    expect(host).toBe("[fd00::10]:8443");
    const bot = await seedGitlabBot(db, { accountId: ACCOUNT, host, memberships: [group("team")] });
    await db
      .update(projects)
      .set({ repoUrl: canonicalRepoUrl("https://[FD00:0::10]:8443/team/app") })
      .where(eq(projects.id, PROJECT));
    expect(await outcome()).toMatchObject({ kind: "gitlab_bot", integrationId: bot, ready: true });
    expect(repoUrlHost("https://[fd00::10]:8443/team/app")).toBe(host);
  });

  it("a stored project the bot covers is not ready until its GitLab project id is resolved", async () => {
    await seedGitlabBot(db, { accountId: ACCOUNT, memberships: [group("team")] });
    await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
    const unresolved = await outcome();
    expect(unresolved).toMatchObject({ kind: "gitlab_bot", ready: false });
    expect(unresolved.problems).toEqual([
      {
        code: GITLAB_BOT_REPOSITORY_UNRESOLVED,
        message:
          "A GitLab bot covers this repository, but its GitLab project id is not resolved yet.",
      },
    ]);
    // Validation before the project exists resolves the id itself.
    const preProject = await resolveTargetConnection(
      db,
      {
        projectId: null,
        accountId: ACCOUNT,
        provider: "gitlab",
        repoUrl: `https://${HOST}/team/app`,
        forgeRepoId: null,
      },
      { hasPat: false },
    );
    expect(preProject.connection.ready).toBe(true);
  });

  it("a group membership covers a repository created under it after the last refresh", async () => {
    const bot = await seedGitlabBot(db, {
      accountId: ACCOUNT,
      botLogin: "group_9_bot_x",
      memberships: [group("team")],
    });
    await pointAt("Team/New/Sub/Repo.git");
    expect(await outcome()).toMatchObject({
      kind: "gitlab_bot",
      integrationId: bot,
      ready: true,
      forgeRepoId: null,
      label: "GitLab bot · @group_9_bot_x (group team)",
      fence: { integrationId: bot, lifecycleRevision: 0, accessRevision: 0 },
    });
  });

  it.each([
    ["a deeper group beats a shallower one", [group("team")], [group("team/sub")], "b"],
    ["a project entry beats a group entry", [group("team")], [project("team/sub/x")], "b"],
    ["equal top rank is ambiguous", [group("team")], [group("team")], null],
  ] as const)("%s", async (_name, a, b, winner) => {
    const botA = await seedGitlabBot(db, {
      accountId: ACCOUNT,
      botUserId: "1",
      memberships: [...a],
    });
    const botB = await seedGitlabBot(db, {
      accountId: ACCOUNT,
      botUserId: "2",
      memberships: [...b],
    });
    await pointAt("team/sub/x");
    const connection = await outcome();
    if (winner === null) {
      expect(connection).toMatchObject({ kind: null, ready: false });
      expect(connection.problems.map((p) => p.code)).toEqual(["ambiguous_coverage"]);
    } else {
      expect(botA).not.toBe(botB);
      expect(connection).toMatchObject({ kind: "gitlab_bot", integrationId: botB });
    }
  });

  it("ranks by membership kind only, whatever the username", async () => {
    for (const [login, id] of [
      ["project_3_bot_abc", "11"],
      ["service_account_build", "12"],
    ] as const)
      await seedGitlabBot(db, {
        accountId: ACCOUNT,
        botUserId: id,
        botLogin: login,
        memberships: [group("team")],
      });
    const connection = await outcome();
    expect(connection.problems.map((p) => p.code)).toEqual(["ambiguous_coverage"]);
  });

  it("a Reporter membership is listed but covers nothing", async () => {
    await seedGitlabBot(db, { accountId: ACCOUNT, memberships: [group("docs", 20)] });
    await pointAt("docs/x");
    expect((await outcome()).problems.map((p) => p.code)).toEqual(["no_credential"]);
    await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
    expect(await outcome()).toMatchObject({ kind: "pat", ready: true });
  });

  it("access through a shared group or project is not coverage", async () => {
    // GitLab reports the shares only as inherited access; the runtime keeps direct memberships.
    const host = installFakeGitlabHost(fakeBotUser({ memberships: [group("tools", 40)] }));
    const probe = await probeGitlabBot(
      gitlabHostOps(db, {
        accountId: ACCOUNT,
        host: HOST,
        credential: unsavedBotCredential((await sealBotToken(db, ACCOUNT, HOST)).envelope),
      }),
    );
    expect(host.calls.map((call) => call.op)).toEqual(["identity", "coverage"]);
    await seedGitlabBot(db, { accountId: ACCOUNT, memberships: probe.namespaces });
    await pointAt("team/repo");
    expect((await outcome()).problems.map((p) => p.code)).toEqual(["no_credential"]);
    await pointAt("tools/own");
    expect(await outcome()).toMatchObject({ kind: "gitlab_bot", ready: true });
  });

  it.each([
    ["another host", { host: "gitlab.other" }],
    ["a rejected token", { healthError: GITLAB_BOT_TOKEN_INVALID }],
    ["an expired token", { tokenExpiresAt: "2020-01-01" }],
  ])("covers nothing on %s", async (_name, overrides) => {
    await seedGitlabBot(db, { accountId: ACCOUNT, memberships: [group("team")], ...overrides });
    expect((await outcome()).problems.map((p) => p.code)).toEqual(["no_credential"]);
  });

  it.each(["fetch", "push", "provider_read", "provider_write", "webhook_admin"] as const)(
    "%s resolves the bot token with its fence over a project PAT",
    async (op) => {
      await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
      const bot = await seedGitlabBot(db, {
        accountId: ACCOUNT,
        tokenExpiresAt: "2099-01-01",
        memberships: [group("team")],
      });
      const credential = await resolveGitCredential(db, { projectId: PROJECT, op, actor: null });
      expect(credential.authority).toMatchObject({
        kind: "bot",
        integrationId: bot,
      });
      if (credential.authority?.kind !== "bot") throw new Error("Bot authority missing");
      expect(credential.authority.secretId).not.toBe("");
      expect(credential.authority.secretUpdatedAt).toMatch(/^\d{4}-/);
      expect(await currentCredentialAuthority(db, PROJECT)).toEqual(credential.authority);
      expect(credential).toMatchObject({
        authScheme: "gitlab_private_token",
        principal: "gitlab_bot",
        expiresAt: new Date("2099-01-01"),
        coverageFence: { integrationId: bot, lifecycleRevision: 0, accessRevision: 0 },
        envelope: { bind: gitTokenBinding(`https://${HOST}`) },
      });
    },
  );

  it("a GitHub repository never matches a bot", async () => {
    await seedGitlabBot(db, {
      accountId: ACCOUNT,
      host: "github.com",
      memberships: [group("acme")],
    });
    await db
      .update(projects)
      .set({ gitProvider: "github", repoUrl: REPO })
      .where(eq(projects.id, PROJECT));
    expect((await outcome()).problems.map((p) => p.code)).toEqual(["no_credential"]);
  });

  it("renders the repository path once and matches the per-branch paths it replaced", async () => {
    const path = (url: SQL) =>
      sql`lower(regexp_replace(regexp_replace(${url}, '^https://[^/]+/+', ''), '(\\.git)?/*$', ''))`;
    const canonical = "^[a-z0-9_.][a-z0-9_.-]*(/[a-z0-9_.][a-z0-9_.-]*)*$";
    const dotSegment = "(^|/)[.]{1,2}(/|$)";
    const perBranch = (url: SQL) =>
      sql`SELECT 'project'::text AS kind, rp.path, ${GITLAB_BOT_PROJECT_SPECIFICITY}::int AS rank
          FROM (SELECT ${path(url)} AS path) rp
          WHERE rp.path ~ ${canonical} AND rp.path !~ ${dotSegment}
        UNION ALL
        SELECT 'group'::text, array_to_string((string_to_array(rp.path, '/'))[1:n], '/'), n
          FROM (SELECT ${path(url)} AS path) rp,
            generate_series(1, cardinality(string_to_array(rp.path, '/')) - 1) n
          WHERE rp.path ~ ${canonical} AND rp.path !~ ${dotSegment}`;
    for (const repoUrl of [
      "https://gitlab.example/A/b/c/Repo.git",
      "https://gitlab.example//group/repo/",
      "https://gitlab.example:443/solo",
      "https://gitlab.example/group/./repo",
      "https://gitlab.example/group/../repo.git",
      "https://gitlab.example/group/re%20po",
      "https://gitlab.example/",
    ]) {
      const url = sql`${repoUrl}::text`;
      const read = async (statement: SQL) =>
        (
          await db.execute<{ kind: string; path: string; rank: number }>(
            sql`${statement} ORDER BY rank DESC, path`,
          )
        ).rows;
      expect(await read(gitlabBotMatchPathsSql(url)), repoUrl).toEqual(await read(perBranch(url)));
    }
    expect(new PgDialect().sqlToQuery(gitlabBotMatchPathsSql(sql`${"u"}::text`)).params).toEqual([
      "u",
      GITLAB_BOT_PROJECT_SPECIFICITY,
      "^[a-z0-9_.][a-z0-9_.-]*(/[a-z0-9_.][a-z0-9_.-]*)*$",
      "(^|/)[.]{1,2}(/|$)",
    ]);
  });

  it("probes one exact path per repository path segment and never expands coverage", async () => {
    const rows = await db.execute<{ kind: string; path: string; rank: number }>(
      sql`${gitlabBotMatchPathsSql(sql`${"https://gitlab.example/A/b/c/Repo.git"}::text`)} ORDER BY rank DESC`,
    );
    expect(rows.rows).toEqual([
      { kind: "project", path: "a/b/c/repo", rank: GITLAB_BOT_PROJECT_SPECIFICITY },
      { kind: "group", path: "a/b/c", rank: 3 },
      { kind: "group", path: "a/b", rank: 2 },
      { kind: "group", path: "a", rank: 1 },
    ]);
    const query = new PgDialect().sqlToQuery(
      gitlabBotCoverageSource.candidatesSql({
        projectId: sql`NULL::text`,
        accountId: sql`${ACCOUNT}::text`,
        provider: sql`'gitlab'::text`,
        repoUrl: sql`${"https://gitlab.example/a/b/c/repo"}::text`,
        forgeRepoId: sql`NULL::text`,
      }),
    ).sql;
    expect(query).toContain(
      "bot.coverage @> jsonb_build_array(jsonb_build_object('kind', m.kind, 'path', m.path))",
    );
    expect(query).not.toContain("jsonb_array_elements");
  });
});

describe("canonical forge repository URLs", () => {
  it("rejects GitLab project routes at any nesting depth", () => {
    for (const path of [
      "gitlab-org/gitlab/tree/master",
      "group/subgroup/project/tree/main",
      "group/subgroup/project/-/tree/main",
      "team/app/BloB/main/file.ts",
      "team/app/raw/main/file.ts",
      "team/app/commits/main",
      "team/app/badges/main/build.svg",
      "team/app/environments/folders/test",
      "team/app/gitlab-lfs/objects/oid",
      "team/app/info/lfs/objects/batch",
    ]) {
      expect(() => repositoryCoordinates("https://gitlab.com/" + path), path).toThrow(
        "Expected a credential-free repository clone URL",
      );
    }
  });
  it("allows GitLab namespaces and names that do not identify reserved routes", () => {
    for (const path of [
      "tree/subgroup/project.git",
      "team/sub/tree-tools",
      "team/sub/environments",
      "team/sub/info/lfs/client",
      "team/sub/issues/543293",
    ]) {
      const repoUrl = "https://gitlab.com/" + path;
      expect(repositoryCoordinates(repoUrl).repoUrl).toBe(repoUrl);
    }
  });
  it.each(["", "/", ".git", ".git/"])(
    "resolves clone suffix %j to the same API paths",
    (suffix) => {
      expect(parseGitHubRepoUrl(`https://github.com/team/app${suffix}`)).toEqual({
        owner: "team",
        repo: "app",
      });
      expect(parseGitLabRepoUrl(`https://gitlab.example/team/sub/app${suffix}`).projectPath).toBe(
        "team/sub/app",
      );
    },
  );
  it("normalizes the GitHub alias and default HTTPS port together", () => {
    expect(canonicalRepoUrl(" https://WWW.GITHUB.com:443/Acme/Platform.git ")).toBe(
      "https://github.com/Acme/Platform.git",
    );
  });
  it.each([
    "o/../secret/repo",
    "o/%2e%2e/secret/repo",
    "o/.%2e/secret/repo",
    "o/./repo",
    "o%2frepo",
    "o/.\t./secret/repo",
  ])("rejects a noncanonical GitHub path %s", (path) => {
    const repoUrl = `https://www.github.com/${path}`;
    expect(() => canonicalRepoUrl(repoUrl)).toThrow(/segments/);
    expect(() => parseGitHubRepoUrl(repoUrl)).toThrow(/segments/);
  });
});

describe("signed-commit readiness", () => {
  // https://docs.github.com/en/rest/branches/branch-protection#get-commit-signature-protection
  it.each(["issued", "403", "422"])(
    "requests branch-rule permissions and explains a confirmed missing grant: %s",
    async (failure) => {
      vi.stubEnv("UNC_E2E_REAL_GIT", "1");
      uninstallFakeCoverage();
      await db.insert(accountIntegrations).values({
        id: "branch-app",
        accountId: ACCOUNT,
        provider: "github_app",
        externalId: "42",
        displayName: "Branch App",
        coverage: [{ repoId: "7", fullName: "acme/platform", key: "acme/platform" }],
        config: {
          targetLogin: "acme",
          targetType: "Organization",
          repositorySelection: "all",
          suspendedAt: null,
          boundByUserId: null,
          coverageSyncedAt: null,
        },
      });
      const minted = {
        token: "ghs_branch",
        repositorySelection: "selected" as const,
        repositoryIds: [7],
        expiresAt: new Date(Date.now() + 3600_000),
        permissions: { metadata: "read" },
      };
      const mint = vi.spyOn(getForgeTokenMinter(), "mintInstallationToken");
      if (failure === "issued") mint.mockResolvedValue(minted);
      else mint.mockRejectedValue(new GithubAppApiError("installation token", Number(failure)));
      const live = vi.spyOn(getForgeTokenMinter(), "getInstallation").mockResolvedValue({
        id: 42,
        targetLogin: "acme",
        targetType: "Organization",
        repositorySelection: "all",
        suspendedAt: null,
        permissions: { metadata: "read" },
      });
      const rules = vi
        .spyOn(RuntimeGitProvider.prototype, "branchRules")
        .mockResolvedValue({ requiresSignedCommits: false });
      expect(GITHUB_APP_DEFAULT_PERMISSIONS.administration).toBe("read");
      expect(GITHUB_APP_OPERATION_PERMISSIONS.branch_rules).toEqual({
        metadata: "read",
        administration: "read",
      });
      await refreshBranchRules(db, PROJECT);
      expect(mint).toHaveBeenCalledWith(
        42,
        expect.objectContaining({
          repositoryIds: [7],
          permissions: { metadata: "read", administration: "read" },
        }),
      );
      expect(rules).not.toHaveBeenCalled();
      expect(toConnectionView(await outcome()).warnings).toEqual([
        { code: "branch_rules_unchecked", message: GITHUB_APP_ADMINISTRATION_READ_MESSAGE },
      ]);
      if (failure !== "issued") {
        expect(live).toHaveBeenCalledWith(42, undefined, expect.any(Function));
        live.mockResolvedValue({
          id: 42,
          targetLogin: "acme",
          targetType: "Organization",
          repositorySelection: "all",
          suspendedAt: null,
          permissions: { administration: "read" },
        });
        await refreshBranchRules(db, PROJECT);
        expect(toConnectionView(await outcome()).warnings[0]?.message).toContain(
          "Couldn't read branch rules",
        );
      }
      mint.mockResolvedValue({
        ...minted,
        permissions: { metadata: "read", administration: "read" },
      });
      await refreshBranchRules(db, PROJECT);
      expect(rules).toHaveBeenCalledWith("main");
      expect(toConnectionView(await outcome()).warnings).toEqual([]);
      expect((await db.select().from(projectBranchRules))[0]?.readError).toBeNull();
    },
  );

  it.each(["github", "gitlab"] as const)(
    "keeps SQL and TS readiness equal for %s and ignores another base or repository",
    async (gitProvider) => {
      await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
      await db.update(projects).set({ gitProvider }).where(eq(projects.id, PROJECT));
      for (const [branch, repoUrl, required, ready, unchecked] of [
        ["main", REPO, true, false, false],
        ["main", REPO, false, true, false],
        ["main", REPO, null, true, true],
        ["custom", REPO, true, true, false],
        ["main", "https://github.com/another/repo", true, true, false],
        ["custom", REPO, null, true, false],
        ["main", "https://github.com/another/repo", null, true, false],
      ] as const) {
        await db.delete(projectBranchRules);
        await db.insert(projectBranchRules).values({
          projectId: PROJECT,
          repoUrl,
          gitProvider,
          branch,
          requiresSignedCommits: required,
          checkedAt: new Date(),
        });
        const connection = await outcome();
        expect(connection.ready).toBe(ready);
        expect(connection.problems.map((p) => p.code)).toEqual(
          ready ? [] : ["signed_commits_required"],
        );
        expect(toConnectionView(connection).warnings.map((p) => p.code)).toEqual(
          unchecked ? ["branch_rules_unchecked"] : [],
        );
        if (!ready)
          expect(connection.problems[0]?.message).toBe(
            "Branch main requires signed commits; unc cannot push to it. Remove the rule or change the default branch, then Refresh.",
          );
      }
    },
  );

  it("selection picks the resolved connection without reading problem sources", async () => {
    const integrationId = await seedFakeIntegration(db, { accountId: ACCOUNT });
    await coverRepository(db, { integrationId, accountId: ACCOUNT, repoUrl: REPO });
    await db.insert(projectBranchRules).values({
      projectId: PROJECT,
      repoUrl: REPO,
      gitProvider: "github",
      branch: "main",
      requiresSignedCommits: true,
      checkedAt: new Date(),
    });
    const [row] = await db.select(projectRepoSelection()).from(projects);
    if (!row) throw new Error("project missing");
    const [resolved] = await resolveProjectConnections(db, [row]);
    expect(resolved?.problems.map((problem) => problem.code)).toEqual(["signed_commits_required"]);
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(pglite, counter);
    let selected;
    try {
      [selected] = await selectProjectConnections(db, [row]);
    } finally {
      restore();
    }
    expect(selected).toEqual({
      kind: resolved?.kind,
      integrationId: integrationId,
      labelParts: resolved?.labelParts,
      label: resolved?.label,
      forgeRepoId: resolved?.forgeRepoId,
      fence: resolved?.fence,
      candidate: resolved?.candidate,
    });
    expect(counter.queries).toHaveLength(1);
    expect(counter.queries[0]?.sql).not.toContain("project_branch_rules");
  });

  it("refreshes blocked automation connections, clears removed rules and persists unknown reads", async () => {
    vi.stubEnv("UNC_E2E_REAL_GIT", "1");
    const integrationId = await seedFakeIntegration(db, { accountId: ACCOUNT });
    await coverRepository(db, { integrationId, accountId: ACCOUNT, repoUrl: REPO });
    const rules = vi
      .spyOn(RuntimeGitProvider.prototype, "branchRules")
      .mockResolvedValue({ requiresSignedCommits: true });
    await refreshProjectBranchRules(db, PROJECT);
    expect((await outcome()).ready).toBe(false);
    rules.mockResolvedValue({ requiresSignedCommits: false });
    await refreshProjectBranchRules(db, PROJECT);
    expect((await outcome()).ready).toBe(true);
    expect(toConnectionView(await outcome()).warnings).toEqual([]);
    rules.mockResolvedValue({ requiresSignedCommits: true });
    await refreshProjectBranchRules(db, PROJECT);
    expect((await outcome()).ready).toBe(false);
    rules.mockRejectedValue(new Error("rule read denied"));
    await refreshProjectBranchRules(db, PROJECT);
    expect(toConnectionView(await outcome())).toMatchObject({
      ready: true,
      problems: [],
      warnings: [
        {
          code: "branch_rules_unchecked",
          message:
            "Couldn't read branch rules for main with this credential. Signed-commit requirements are unchecked.",
        },
      ],
    });
    expect((await db.select().from(projectBranchRules))[0]?.requiresSignedCommits).toBeNull();
  });

  it("re-reads every stored base after repoint and on subsequent Refresh", async () => {
    vi.stubEnv("UNC_E2E_REAL_GIT", "1");
    await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
    const rules = vi
      .spyOn(RuntimeGitProvider.prototype, "branchRules")
      .mockResolvedValue({ requiresSignedCommits: false });
    await refreshBranchRules(db, PROJECT, "release");
    const nextRepo = "https://github.com/acme/next";
    await db
      .update(projects)
      .set({ repoUrl: nextRepo, forgeRepoId: "next" })
      .where(eq(projects.id, PROJECT));
    rules.mockClear();
    rules.mockImplementation((branch) =>
      Promise.resolve({ requiresSignedCommits: branch === "release" }),
    );
    await refreshProjectBranchRules(db, PROJECT);
    expect(rules.mock.calls.map(([branch]) => branch).sort()).toEqual(["main", "release"]);
    expect(
      await db
        .select({
          repoUrl: projectBranchRules.repoUrl,
          branch: projectBranchRules.branch,
          required: projectBranchRules.requiresSignedCommits,
        })
        .from(projectBranchRules)
        .orderBy(projectBranchRules.branch),
    ).toEqual([
      { repoUrl: nextRepo, branch: "main", required: false },
      { repoUrl: nextRepo, branch: "release", required: true },
    ]);
    expect((await outcome()).ready).toBe(true);
    rules.mockClear();
    rules.mockResolvedValue({ requiresSignedCommits: false });
    await refreshProjectBranchRules(db, PROJECT);
    expect(rules.mock.calls.map(([branch]) => branch).sort()).toEqual(["main", "release"]);
    expect(
      (await db.select().from(projectBranchRules)).every(
        (fact) => fact.requiresSignedCommits === false,
      ),
    ).toBe(true);
  });

  it("rejects custom bases before existence checks or provisioning and keeps the local bypass", async () => {
    vi.stubEnv("UNC_E2E_REAL_GIT", "1");
    await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
    vi.spyOn(RuntimeGitProvider.prototype, "branchRules").mockResolvedValue({
      requiresSignedCommits: true,
    });
    const check = vi.spyOn(RuntimeGitProvider.prototype, "checkBranch");
    const provision = vi.spyOn(RuntimeGitProvider.prototype, "pushBranch");
    await expect(checkBranchExists({ projectId: PROJECT, branch: "release" }, db)).rejects.toThrow(
      'Branch "release" requires signed commits. unc cannot push to it.',
    );
    expect((await db.select().from(projectBranchRules))[0]?.branch).toBe("release");
    expect((await outcome()).ready).toBe(true);
    const [project] = await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, PROJECT));
    if (!project) throw new Error("Missing project");
    const repo = {
      ...project,
      repoUrl: REPO,
      gitProvider: "github" as const,
      defaultBranch: "main",
    };
    await expect(
      ensureBaseBranchAvailable(repo, "release", { provisionIfMissing: true }, db),
    ).rejects.toThrow("requires signed commits");
    await ensureBaseBranchAvailable(
      repo,
      "local-goal",
      { provisionIfMissing: true, bypassOriginCheck: true },
      db,
    );
    expect(check).not.toHaveBeenCalled();
    expect(provision).not.toHaveBeenCalled();
  });

  it("fences overlapping observations even when both start within the same clock tick", async () => {
    vi.stubEnv("UNC_E2E_REAL_GIT", "1");
    await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
    const rules = vi.spyOn(RuntimeGitProvider.prototype, "branchRules");
    rules.mockImplementationOnce(async () => {
      rules.mockResolvedValue({ requiresSignedCommits: true });
      await refreshBranchRules(db, PROJECT);
      return { requiresSignedCommits: false };
    });
    await refreshBranchRules(db, PROJECT);
    expect((await outcome()).ready).toBe(false);
  });

  it("discards a late response after a repository repoint", async () => {
    vi.stubEnv("UNC_E2E_REAL_GIT", "1");
    await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
    vi.spyOn(RuntimeGitProvider.prototype, "branchRules").mockImplementation(async () => {
      await db
        .update(projects)
        .set({ repoUrl: "https://github.com/new/repo" })
        .where(eq(projects.id, PROJECT));
      return { requiresSignedCommits: true };
    });
    await refreshBranchRules(db, PROJECT);
    expect((await db.select().from(projectBranchRules))[0]).toMatchObject({
      repoUrl: REPO,
      requiresSignedCommits: null,
    });
    expect((await outcome()).ready).toBe(true);
  });
});

describe("remote signed-commit readiness", () => {
  const first = { accountId: ACCOUNT, projectId: PROJECT, remoteId: "branch-r1" };
  const second = { accountId: ACCOUNT, projectId: PROJECT, remoteId: "branch-r2" };
  const installation = "remote-branch-app";
  const sibling = "https://github.com/acme/sibling";

  beforeEach(async () => {
    uninstallFakeCoverage();
    await db.insert(projectGitRemotes).values([
      {
        id: first.remoteId,
        accountId: ACCOUNT,
        projectId: PROJECT,
        ...repositoryCoordinates(REPO),
        name: "origin",
        forgeRepoId: "7",
        defaultBranch: "main",
        state: "attached",
        isDefault: true,
      },
      {
        id: second.remoteId,
        accountId: ACCOUNT,
        projectId: PROJECT,
        ...repositoryCoordinates(sibling),
        name: "sibling",
        forgeRepoId: "8",
        defaultBranch: "main",
        state: "attached",
      },
    ]);
    await db.insert(accountIntegrations).values({
      id: installation,
      accountId: ACCOUNT,
      provider: "github_app",
      externalId: "42",
      displayName: "Branch App",
      accessMode: "all_projects",
      coverage: [
        { repoId: "7", fullName: "acme/platform", key: "acme/platform" },
        { repoId: "8", fullName: "acme/sibling", key: "acme/sibling" },
      ],
      config: {
        targetLogin: "acme",
        targetType: "Organization",
        repositorySelection: "all",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: null,
        capabilities: {
          permissions: { contents: "write", workflows: "write", metadata: "read" },
          events: null,
          appPermissions: null,
          checkedAt: new Date().toISOString(),
        },
      },
    });
  });

  it("isolates identical branch names, follows explicit remotes through a default switch, and refreshes slash bases", async () => {
    const rules = vi
      .spyOn(RuntimeGitProvider.prototype, "branchRules")
      .mockImplementation(function (this: RuntimeGitProvider) {
        return Promise.resolve({ requiresSignedCommits: this.repository.forgeRepoId === "7" });
      });
    expect(await refreshRemoteBranchRules(db, first)).toBe(true);
    expect(await refreshRemoteBranchRules(db, second)).toBe(false);
    await db.transaction((tx) => setDefaultProjectRemote(tx, { ...second, id: second.remoteId }));

    expect(await remoteConnections(db, [first, second])).toMatchObject([
      { ready: false, sshReady: false, branchRules: true },
      { ready: true, sshReady: true, branchRules: false },
    ]);
    expect((await requireRemoteSelection(db, first)).anchor.forgeRepoId).toBe("7");

    await expect(assertRemoteBranchRules(db, first, " release/v2 ")).rejects.toThrow(
      'Branch "release/v2" requires signed commits',
    );
    await expect(assertRemoteBranchRules(db, second, "release/other")).resolves.toBeUndefined();
    rules.mockClear();
    await refreshRemoteSettingsBranchRules(db, first);
    expect(rules.mock.calls).toEqual([["main"], ["release/v2"]]);

    rules.mockResolvedValue({ requiresSignedCommits: false });
    await refreshRemoteSettingsBranchRules(db, first);
    expect(await remoteConnections(db, [first])).toMatchObject([{ ready: true, warnings: [] }]);
    expect(
      await db.select().from(projectBranchRules).where(isNull(projectBranchRules.remoteId)),
    ).toEqual([]);
  });

  it("keeps GitLab repository-wide push rules separate for two repositories with the same base", async () => {
    await db
      .update(projectGitRemotes)
      .set(repositoryCoordinates("https://gitlab.com/team/api"))
      .where(eq(projectGitRemotes.id, first.remoteId));
    await db
      .update(projectGitRemotes)
      .set(repositoryCoordinates("https://gitlab.com/team/web"))
      .where(eq(projectGitRemotes.id, second.remoteId));
    const bot = await seedGitlabBot(db, {
      accountId: ACCOUNT,
      host: "gitlab.com",
      memberships: [
        {
          kind: "project",
          path: "team/api",
          projectId: "7",
          accessLevel: 40,
          membershipExpiresAt: null,
        },
        {
          kind: "project",
          path: "team/web",
          projectId: "8",
          accessLevel: 40,
          membershipExpiresAt: null,
        },
      ],
    });
    const [witness] = await db
      .select({ secretId: secrets.id, updatedAt: patSecretTimestamp() })
      .from(secrets)
      .where(eq(secrets.scopeId, bot));
    if (!witness) throw new Error("Missing GitLab bot slot");
    await db
      .update(accountIntegrations)
      .set({
        config: sql`jsonb_set(${accountIntegrations.config}, '{writeEvidence}',
        ${JSON.stringify({ ...witness, canPush: true })}::jsonb)`,
      })
      .where(eq(accountIntegrations.id, bot));

    const rules = vi
      .spyOn(RuntimeGitProvider.prototype, "branchRules")
      .mockImplementation(function (this: RuntimeGitProvider) {
        expect(this.repository.provider).toBe("gitlab");
        return Promise.resolve({ requiresSignedCommits: this.repository.forgeRepoId === "8" });
      });
    await refreshRemoteBranchRules(db, first);
    await refreshRemoteBranchRules(db, second);
    expect(rules.mock.calls).toEqual([["main"], ["main"]]);
    expect(await remoteConnections(db, [first, second])).toMatchObject([
      { ready: true, branchRules: false },
      { ready: false, branchRules: true },
    ]);
  });

  it("projects Administration-read only for the exact default and clears it on a later read", async () => {
    const rules = vi
      .spyOn(RuntimeGitProvider.prototype, "branchRules")
      .mockRejectedValueOnce(new GithubAppAdministrationReadRequiredError())
      .mockResolvedValueOnce({ requiresSignedCommits: null })
      .mockResolvedValueOnce({ requiresSignedCommits: false });
    await expect(refreshRemoteBranchRules(db, first)).resolves.toBeNull();
    expect(await remoteConnections(db, [first, second])).toMatchObject([
      {
        ready: true,
        branchRules: "unchecked",
        warnings: [
          { code: "branch_rules_unchecked", message: GITHUB_APP_ADMINISTRATION_READ_MESSAGE },
        ],
      },
      { ready: true, branchRules: "unchecked", warnings: [] },
    ]);
    await expect(assertRemoteBranchRules(db, first, "main")).resolves.toBeUndefined();
    expect((await remoteConnections(db, [first]))[0]?.warnings[0]?.message).toContain(
      "Couldn't read branch rules for main",
    );
    await refreshRemoteBranchRules(db, first);
    expect(await remoteConnections(db, [first])).toMatchObject([
      { ready: true, branchRules: false, warnings: [] },
    ]);
    expect(rules).toHaveBeenCalledTimes(3);
  });

  it("does not apply an older read or use it for admission after a later reservation", async () => {
    const started = Promise.withResolvers<true>();
    const resumed = Promise.withResolvers<{ requiresSignedCommits: boolean }>();
    vi.spyOn(RuntimeGitProvider.prototype, "branchRules")
      .mockImplementationOnce(() => {
        started.resolve(true);
        return resumed.promise;
      })
      .mockResolvedValueOnce({ requiresSignedCommits: true });

    const stale = assertRemoteBranchRules(db, first, "main");
    try {
      await started.promise;
      expect(await refreshRemoteBranchRules(db, first)).toBe(true);
    } finally {
      resumed.resolve({ requiresSignedCommits: false });
    }
    await expect(stale).rejects.toThrow(CoverageChangedError);
    expect(await remoteConnections(db, [first])).toMatchObject([
      { branchRules: true, ready: false },
    ]);
  });

  it("keeps a confirmed unsigned default while projecting and clearing Administration-read warnings", async () => {
    vi.spyOn(RuntimeGitProvider.prototype, "branchRules")
      .mockResolvedValueOnce({ requiresSignedCommits: false })
      .mockRejectedValueOnce(new GithubAppAdministrationReadRequiredError())
      .mockResolvedValueOnce({ requiresSignedCommits: false });

    expect(await refreshRemoteBranchRules(db, first)).toBe(false);
    expect(await refreshRemoteBranchRules(db, first)).toBe(false);
    expect(await db.select().from(projectBranchRules)).toMatchObject([
      {
        branch: "main",
        requiresSignedCommits: false,
        readError: GITHUB_APP_ADMINISTRATION_READ_REQUIRED,
      },
    ]);
    expect(await remoteConnections(db, [first])).toMatchObject([
      {
        branchRules: false,
        ready: true,
        warnings: [
          { code: "branch_rules_unchecked", message: GITHUB_APP_ADMINISTRATION_READ_MESSAGE },
        ],
      },
    ]);
    expect(await refreshRemoteBranchRules(db, first)).toBe(false);
    expect(await db.select().from(projectBranchRules)).toMatchObject([
      { branch: "main", requiresSignedCommits: false, readError: null },
    ]);
    expect(await remoteConnections(db, [first])).toMatchObject([
      { branchRules: false, ready: true, warnings: [] },
    ]);
  });

  it("keeps a confirmed remote signing requirement until a definitive refresh clears it", async () => {
    vi.spyOn(RuntimeGitProvider.prototype, "branchRules")
      .mockResolvedValueOnce({ requiresSignedCommits: true })
      .mockRejectedValueOnce(new GithubAppAdministrationReadRequiredError())
      .mockResolvedValueOnce({ requiresSignedCommits: null })
      .mockResolvedValueOnce({ requiresSignedCommits: false });

    expect(await refreshRemoteBranchRules(db, first)).toBe(true);
    expect(await refreshRemoteBranchRules(db, first)).toBe(true);
    expect(await db.select().from(projectBranchRules)).toMatchObject([
      {
        branch: "main",
        requiresSignedCommits: true,
        readError: GITHUB_APP_ADMINISTRATION_READ_REQUIRED,
      },
    ]);
    await expect(assertRemoteBranchRules(db, first, "main")).rejects.toThrow(
      'Branch "main" requires signed commits',
    );
    expect(await remoteConnections(db, [first])).toMatchObject([
      { ready: false, branchRules: true },
    ]);
    expect(await refreshRemoteBranchRules(db, first)).toBe(false);
    expect(await remoteConnections(db, [first])).toMatchObject([
      { ready: true, branchRules: false },
    ]);
  });

  it.each(["default branch", "repository identity", "credential revision"] as const)(
    "fails closed if %s changes after dispatch",
    async (change) => {
      vi.spyOn(RuntimeGitProvider.prototype, "branchRules").mockImplementationOnce(async () => {
        if (change === "credential revision") {
          await db
            .update(accountIntegrations)
            .set({ lifecycleRevision: 42 })
            .where(eq(accountIntegrations.id, installation));
        } else {
          await db
            .update(projectGitRemotes)
            .set(
              change === "default branch"
                ? { defaultBranch: "release/main" }
                : { forgeRepoId: "99" },
            )
            .where(eq(projectGitRemotes.id, first.remoteId));
        }
        return { requiresSignedCommits: true };
      });
      await expect(refreshRemoteBranchRules(db, first)).rejects.toThrow(CoverageChangedError);
      expect(await db.select().from(projectBranchRules)).toMatchObject([
        {
          remoteId: first.remoteId,
          repoUrl: "https://github.com/acme/platform",
          branch: "main",
          requiresSignedCommits: null,
        },
      ]);
      expect(await remoteConnections(db, [first])).toMatchObject([{ branchRules: "unchecked" }]);
    },
  );

  it("allows only initially credential-less SSH against the exact attached remote, and still enforces a cached rule", async () => {
    const rules = vi
      .spyOn(RuntimeGitProvider.prototype, "branchRules")
      .mockResolvedValueOnce({ requiresSignedCommits: true });
    await refreshRemoteBranchRules(db, first, "release/cached");
    await db
      .update(accountIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "uninstalled" })
      .where(eq(accountIntegrations.id, installation));
    const ssh = { transport: "ssh" } as const;

    await expect(assertRemoteBranchRules(db, first, "release/cached", ssh)).rejects.toThrow(
      'Branch "release/cached" requires signed commits',
    );
    await expect(
      assertRemoteBranchRules(db, second, "release/cached", ssh),
    ).resolves.toBeUndefined();
    await expect(assertRemoteBranchRules(db, second, "main")).rejects.toThrow(CoverageChangedError);
    await seedAccount(db, { id: "foreign", slug: "foreign" });
    await expect(
      assertRemoteBranchRules(db, { ...second, accountId: "foreign" }, "main", ssh),
    ).rejects.toThrow(CoverageChangedError);
    await db
      .update(projectGitRemotes)
      .set({ state: "retiring" })
      .where(eq(projectGitRemotes.id, second.remoteId));
    await expect(assertRemoteBranchRules(db, second, "main", ssh)).rejects.toThrow(
      CoverageChangedError,
    );
    expect(rules).toHaveBeenCalledTimes(1);
  });

  it("rejects ambiguous credentials even for SSH", async () => {
    const [existing] = await db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, installation));
    if (!existing) throw new Error("Missing GitHub App fixture");
    await db
      .insert(accountIntegrations)
      .values({ ...existing, id: "remote-tie", externalId: "43" });
    await expect(assertRemoteBranchRules(db, first, "main", { transport: "ssh" })).rejects.toThrow(
      CoverageChangedError,
    );
    expect(
      await db.select().from(projectBranchRules).where(isNull(projectBranchRules.remoteId)),
    ).toEqual([]);
  });

  it("does not fall back to SSH's missing-credential path after selecting a winner", async () => {
    vi.spyOn(RuntimeGitProvider.prototype, "branchRules").mockImplementationOnce(async () => {
      await db
        .update(accountIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "uninstalled" })
        .where(eq(accountIntegrations.id, installation));
      return { requiresSignedCommits: null };
    });
    await expect(assertRemoteBranchRules(db, first, "main", { transport: "ssh" })).rejects.toThrow(
      CoverageChangedError,
    );
  });

  it("does not turn a provider-bound repository mismatch into an advisory result", async () => {
    const error = new GitProviderError(
      "Repository ID differs",
      null,
      "repository_identity_mismatch",
    );
    vi.spyOn(RuntimeGitProvider.prototype, "branchRules").mockRejectedValueOnce(error);
    await expect(assertRemoteBranchRules(db, first, "main")).rejects.toBe(error);
  });
});
