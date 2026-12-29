import {
  assertRemoteBranchRules,
  recheckRecordedSigningRules,
  refreshRemoteBranchRules,
  refreshRemoteSettingsBranchRules,
} from "@/server/git/remote-branch-rules";
import {
  currentRemoteSelection,
  remoteConnections,
  requireRemoteSelection,
} from "@/server/git/remote-connection";
import { patSecretTimestamp } from "@/server/git/pat-storage";
import { setDefaultProjectRemote } from "@/server/git/project-remotes";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { GithubAppAdministrationReadRequiredError, GitProviderError } from "@/server/git/errors";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import { RuntimeGitProvider } from "@/server/git/provider";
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
import { formatConnectionLabel } from "@/lib/connection-label";
import {
  accountIntegrations,
  accountIntegrationProjects,
  projects,
  projectBranchRules,
  projectGitRemotes,
  secrets,
} from "@/server/db/schema";
import {
  GITLAB_BOT_TOKEN_INVALID,
  gitlabBotCoverageSource,
  isAccountGitlabBotUser,
  repoUrlHost,
} from "@/server/git/gitlab-bot/coverage";
import { gitlabBotMatchPathsSql } from "@/server/git/connection-candidates";
import { GITLAB_BOT_PROJECT_SPECIFICITY } from "@/server/git/connection-candidates";
import {
  gitlabHostOps,
  probeGitlabBot,
  setGitlabHostOpsForTests,
  unsavedBotCredential,
} from "@/server/git/gitlab-bot/host-ops";
import {
  canonicalRepoUrl,
  parseGitHubRepoUrl,
  parseGitLabRepoUrl,
  repositoryCoordinates,
} from "@/server/git/repo-url";
import { canonicalGitlabBotHost } from "@/server/git/gitlab-bot/config";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  fakeBotUser,
  installFakeGitlabHost,
  sealBotToken,
  seedGitlabBot,
} from "../helpers/fake-gitlab-bot";
import { grantFakeIntegration } from "../helpers/fake-coverage";
import { stubFakeGithubAppEnv } from "../helpers/fake-github-app";
import { seedAccount, seedTestGitPat } from "../helpers/secrets";
import { attachFixtureRepository } from "../helpers/fixtures";

import { GITHUB_APP_ENV_KEYS } from "@/server/git/github-app/config";
import {
  GITHUB_APP_ADMINISTRATION_READ_MESSAGE,
  GITHUB_APP_ADMINISTRATION_READ_REQUIRED,
} from "@/lib/connection-label";

const ACCOUNT = "conn-account";
const PROJECT = "conn-project";
const REPO = "https://github.com/acme/platform";
const OWNER = { accountId: ACCOUNT, projectId: PROJECT };

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let fixtureRepo: Awaited<ReturnType<typeof attachFixtureRepository>>;
let repositoryNumber: number;

beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  await seedAccount(db, { id: ACCOUNT, slug: ACCOUNT });
  await db.insert(projects).values({ id: PROJECT, slug: PROJECT, accountId: ACCOUNT });
  repositoryNumber = 0;
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await destroyTestDatabase(pglite);
});

async function pointAtUrl(repoUrl: string, forgeRepoId = "7") {
  fixtureRepo = await attachFixtureRepository(db, OWNER, {
    repoUrl,
    forgeRepoId,
    name: `peer-${++repositoryNumber}`,
  });
  return fixtureRepo;
}

async function seedPat(remote = fixtureRepo) {
  return seedTestGitPat(db, {
    accountId: ACCOUNT,
    gitProvider: remote.gitProvider,
    origin: remote.origin,
    projectIds: [PROJECT],
    repositories: [remote],
  });
}

async function outcome(remote = fixtureRepo) {
  const [view] = await remoteConnections(db, [{ ...OWNER, remoteId: remote.id }]);
  if (!view) throw new Error("Missing attachment view");
  return view;
}

describe("exact repository readiness", () => {
  it("uses only the covered attachment, regardless of which one is the project default", async () => {
    const original = await pointAtUrl(REPO);
    const peer = await pointAtUrl("https://github.com/acme/peer", "8");
    const id = await seedPat(peer);
    expect(await outcome(original)).toMatchObject({ kind: null, ready: false });
    expect(await outcome(peer)).toMatchObject({ integrationId: id, kind: "pat", ready: true });
    await db.transaction((tx) => setDefaultProjectRemote(tx, { ...OWNER, id: peer.id }));
    expect(await outcome(original)).toMatchObject({ kind: null, ready: false });
    expect(await outcome(peer)).toMatchObject({ integrationId: id, kind: "pat", ready: true });
  });

  it("invalidates a held selection when its winning grant is withdrawn", async () => {
    const remote = await pointAtUrl(REPO);
    const id = await seedPat();
    const ref = { ...OWNER, remoteId: remote.id };
    const { anchor } = await requireRemoteSelection(db, ref);
    expect(anchor).toMatchObject({ integrationId: id, forgeRepoId: "7", kind: "pat" });
    await db.transaction(async (tx) => {
      await tx
        .delete(accountIntegrationProjects)
        .where(eq(accountIntegrationProjects.accountIntegrationId, id));
      await tx
        .update(accountIntegrations)
        .set({ accessRevision: 1 })
        .where(eq(accountIntegrations.id, id));
    });
    await expect(currentRemoteSelection(db, anchor)).rejects.toThrow(CoverageChangedError);
    expect(await outcome()).toMatchObject({ ready: false });
  });

  it("does not choose a PAT arbitrarily when two cover the same attachment", async () => {
    await pointAtUrl(REPO);
    await seedPat();
    await seedPat();
    expect(await outcome()).toMatchObject({
      ready: false,
      problems: [{ code: "ambiguous_coverage" }],
    });
  });
});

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
    await pointAtUrl(REPO);
    await seedPat();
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
        capabilities: {
          permissions: { contents: "write", workflows: "write", metadata: "read" },
          events: null,
          appPermissions: null,
          checkedAt: new Date().toISOString(),
        },
      },
      coverage: [{ repoId: "7", fullName: "Acme/Platform", key: "acme/platform" }],
    });
  }
  it.each([REPO, "https://www.github.com/ACME/Platform.git/"])(
    "matches a canonical key: %s",
    async (repoUrl) => {
      await install();
      await pointAtUrl(repoUrl);
      expect(await outcome()).toMatchObject({
        kind: "github_app",
        ready: true,
        label: "GitHub App · installation Acme",
      });
    },
  );
  it("requires the coverage name and immutable ID to agree", async () => {
    await install();
    const renamed = await pointAtUrl("https://github.com/renamed/repo");
    const reused = await pointAtUrl(REPO, "8");
    expect(await outcome(renamed)).toMatchObject({ ready: false });
    expect(await outcome(reused)).toMatchObject({ ready: false });
  });

  it.each(["suspended", "sync_failed", "uninstalled", "ungranted"])(
    "excludes %s installations",
    async (state) => {
      await install();
      await pointAtUrl(REPO);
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
      expect(await outcome()).toMatchObject({ ready: false, kind: null });
    },
  );
  it("honors project grants and rejects ambiguous installations", async () => {
    await install();
    await pointAtUrl(REPO);
    await seedPat(); // Exact native coverage must take precedence, and a tie must fail closed.
    await db
      .update(accountIntegrations)
      .set({ accessMode: "selected_projects" })
      .where(eq(accountIntegrations.id, "app-42"));
    expect(await outcome()).toMatchObject({ kind: "pat", ready: true });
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
  const group = (path: string, accessLevel = 30) => ({
    kind: "group" as const,
    path,
    accessLevel,
    membershipExpiresAt: null,
  });
  const project = (path: string, accessLevel = 30) => ({
    kind: "project" as const,
    path,
    accessLevel,
    projectId: "7",
    membershipExpiresAt: null,
  });

  beforeEach(async () => {
    await pointAt("team/app", HOST, "99");
  });

  afterEach(() => {
    setGitlabHostOpsForTests(null);
  });

  function pointAt(path: string, host = HOST, forgeRepoId = "7") {
    return pointAtUrl(`https://${host}/${path}`, forgeRepoId);
  }

  async function seedBot(connection: Parameters<typeof seedGitlabBot>[1]) {
    const id = await seedGitlabBot(db, connection);
    const [slot] = await db
      .select({ secretId: secrets.id, updatedAt: patSecretTimestamp() })
      .from(secrets)
      .where(eq(secrets.scopeId, id));
    if (!slot) throw new Error("Missing GitLab bot credential");
    await db
      .update(accountIntegrations)
      .set({
        config: sql`jsonb_set(${accountIntegrations.config}, '{writeEvidence}', ${JSON.stringify({ ...slot, canPush: true })}::jsonb)`,
      })
      .where(eq(accountIntegrations.id, id));
    return id;
  }

  it("knows the account's bot users on a host whatever their grants or health", async () => {
    await seedBot({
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
    "team/../secret/repo",
    "team/%2e%2e/secret/repo",
    "team/.%2E/secret/repo",
    "team/./secret/repo",
  ])("refuses traversal before attaching %s", async (path) => {
    expect(() => canonicalRepoUrl(`https://${HOST}/${path}`)).toThrow(/segments/);
    expect(() => parseGitLabRepoUrl(`https://${HOST}/${path}`)).toThrow(/segments/);
    await expect(pointAt(path)).rejects.toThrow(/segments/);
  });

  it("refuses a tab-split dot segment and an encoded separator on input", () => {
    expect(() => canonicalRepoUrl(`https://${HOST}/team/.\t./secret/repo`)).toThrow(/segments/);
    expect(() => canonicalRepoUrl(`https://${HOST}/team%2fsecret/repo`)).toThrow(/segments/);
    expect(() => canonicalRepoUrl(`https://${HOST}/team\\..\\secret/repo`)).toThrow(/segments/);
    expect(canonicalRepoUrl(` https://GitLab.Example/Team/App.git `)).toBe(
      "https://gitlab.example/Team/App.git",
    );
  });

  it("an explicit default TLS port names the same host for coverage and the self-filter", async () => {
    const bot = await seedBot({
      accountId: ACCOUNT,
      botUserId: "917",
      memberships: [group("team")],
    });
    await pointAt("team/alias", `${HOST}:443`);
    expect(await outcome()).toMatchObject({ kind: "gitlab_bot", integrationId: bot, ready: true });
    const host = repoUrlHost(`https://${HOST}:443/team/app`);
    expect(host).toBe(HOST);
    expect(
      await isAccountGitlabBotUser(db, { accountId: ACCOUNT, host: host ?? "", userId: "917" }),
    ).toBe(true);
    expect(canonicalRepoUrl(`https://${HOST}:443/team/app`)).toBe(`https://${HOST}/team/app`);
  });

  it("keeps the explicit non-default TLS endpoint", async () => {
    const bot = await seedBot({
      accountId: ACCOUNT,
      host: `${HOST}:80`,
      memberships: [group("team")],
    });
    const usual = fixtureRepo;
    const exact = await pointAt("team/app", `${HOST}:80`);
    expect(await outcome(exact)).toMatchObject({ kind: "gitlab_bot", integrationId: bot });
    expect(await outcome(usual)).toMatchObject({ kind: null });
  });

  it("an IPv6 literal host covers like any other host", async () => {
    const host = canonicalGitlabBotHost("https://[FD00:0::10]:8443");
    expect(host).toBe("[fd00::10]:8443");
    const bot = await seedBot({ accountId: ACCOUNT, host, memberships: [group("team")] });
    await pointAt("team/app", "[FD00:0::10]:8443");
    expect(await outcome()).toMatchObject({ kind: "gitlab_bot", integrationId: bot, ready: true });
    expect(repoUrlHost("https://[fd00::10]:8443/team/app")).toBe(host);
  });

  it("a group membership covers a repository created under it after the last refresh", async () => {
    const bot = await seedBot({
      accountId: ACCOUNT,
      botLogin: "group_9_bot_x",
      memberships: [group("team")],
    });
    await pointAt("Team/New/Sub/Repo.git");
    expect(await outcome()).toMatchObject({
      kind: "gitlab_bot",
      integrationId: bot,
      ready: true,
      label: "GitLab bot · @group_9_bot_x (group team)",
    });
  });

  it.each([
    ["a deeper group beats a shallower one", [group("team")], [group("team/sub")], "b"],
    ["a project entry beats a group entry", [group("team")], [project("team/sub/x")], "b"],
    ["equal top rank is ambiguous", [group("team")], [group("team")], null],
  ] as const)("%s", async (_name, a, b, winner) => {
    const botA = await seedBot({
      accountId: ACCOUNT,
      botUserId: "1",
      memberships: [...a],
    });
    const botB = await seedBot({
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
      await seedBot({
        accountId: ACCOUNT,
        botUserId: id,
        botLogin: login,
        memberships: [group("team")],
      });
    const connection = await outcome();
    expect(connection.problems.map((p) => p.code)).toEqual(["ambiguous_coverage"]);
  });

  it("a Reporter membership is listed but covers nothing", async () => {
    await seedBot({ accountId: ACCOUNT, memberships: [group("docs", 20)] });
    await pointAt("docs/x");
    expect((await outcome()).problems.map((p) => p.code)).toEqual(["no_credential"]);
    await seedPat();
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
    await seedBot({ accountId: ACCOUNT, memberships: probe.namespaces });
    await pointAt("team/repo");
    expect((await outcome()).problems.map((p) => p.code)).toEqual(["no_credential"]);
    await pointAt("tools/own", HOST, "8");
    expect(await outcome()).toMatchObject({ kind: "gitlab_bot", ready: true });
  });

  it.each([
    ["another host", { host: "gitlab.other" }],
    ["a rejected token", { healthError: GITLAB_BOT_TOKEN_INVALID }],
    ["an expired token", { tokenExpiresAt: "2020-01-01" }],
  ])("covers nothing on %s", async (_name, overrides) => {
    await seedBot({ accountId: ACCOUNT, memberships: [group("team")], ...overrides });
    expect((await outcome()).problems.map((p) => p.code)).toEqual(["no_credential"]);
  });

  it("pins a verified bot slot and expiry rather than its PAT fallback", async () => {
    const bot = await seedBot({
      accountId: ACCOUNT,
      tokenExpiresAt: "2099-01-01",
      memberships: [group("team")],
    });
    await seedPat();
    const { anchor } = await requireRemoteSelection(db, { ...OWNER, remoteId: fixtureRepo.id });
    expect(anchor).toMatchObject({
      kind: "gitlab_bot",
      integrationId: bot,
      forgeRepoId: "99",
      lifecycleRevision: 0,
      accessRevision: 0,
      slot: { secretId: expect.any(String) as string, updatedAt: expect.any(String) as string },
      expiresAt: "2099-01-01",
    });
  });

  it("a GitHub repository never matches a bot", async () => {
    await seedBot({
      accountId: ACCOUNT,
      host: "github.com",
      memberships: [group("acme")],
    });
    await pointAtUrl(REPO);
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

describe("remote signed-commit readiness", () => {
  const first = { accountId: ACCOUNT, projectId: PROJECT, remoteId: "branch-r1" };
  const second = { accountId: ACCOUNT, projectId: PROJECT, remoteId: "branch-r2" };
  const installation = "remote-branch-app";
  const sibling = "https://github.com/acme/sibling";

  beforeEach(async () => {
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

  describe("a publication's reread of recorded signing rules", () => {
    const branches = ["main", "goals/head"];
    const recordedRules = async () =>
      Object.fromEntries(
        (await db.select().from(projectBranchRules)).map((rule) => [
          rule.branch,
          rule.requiresSignedCommits,
        ]),
      );
    /** Record `rules` for the first remote, then count only the publication's reads. */
    async function record(rules: Record<string, boolean>) {
      const read = vi.spyOn(RuntimeGitProvider.prototype, "branchRules");
      for (const [branch, requiresSignedCommits] of Object.entries(rules)) {
        read.mockResolvedValueOnce({ requiresSignedCommits });
        await refreshRemoteBranchRules(db, first, branch);
      }
      read.mockReset();
      return read;
    }

    it("sends nothing without a recorded rule on one of its branches", async () => {
      const read = await record({ main: false, "release/other": true });
      expect(await recheckRecordedSigningRules(db, first, branches)).toEqual({ outcome: "clear" });
      expect(read).not.toHaveBeenCalled();
    });

    it("clears the record of every rule that now reads as lifted", async () => {
      const read = await record({ main: true, "goals/head": true, "release/other": true });
      read.mockResolvedValue({ requiresSignedCommits: false });
      expect(await recheckRecordedSigningRules(db, first, branches)).toEqual({ outcome: "clear" });
      expect(read.mock.calls).toEqual([["goals/head"], ["main"]]);
      expect(await recordedRules()).toEqual({
        main: false,
        "goals/head": false,
        "release/other": true,
      });
    });

    it("names the branch whose rule still stands after another one lifted", async () => {
      const read = await record({ main: true, "goals/head": true });
      read.mockImplementation((branch) =>
        Promise.resolve({ requiresSignedCommits: branch === "main" }),
      );
      expect(await recheckRecordedSigningRules(db, first, branches)).toEqual({
        outcome: "required",
        branch: "main",
      });
      expect(await recordedRules()).toEqual({ main: true, "goals/head": false });
    });

    it.each([
      ["a 401", () => new GitProviderError("Bad credentials", 401, "unauthorized")],
      ["a 403", () => new GitProviderError("Resource not accessible", 403, "forbidden")],
      ["a missing Administration read", () => new GithubAppAdministrationReadRequiredError()],
      ["a timeout", () => new GitProviderError("Deadline reached", null, "deadline")],
      ["a forge outage", () => new GitProviderError("Unavailable", 503, "transient")],
    ])("keeps the recorded rule after %s", async (_name, error) => {
      const read = await record({ main: true });
      read.mockRejectedValue(error());
      expect(await recheckRecordedSigningRules(db, first, branches)).toEqual({
        outcome: "required",
        branch: "main",
      });
      expect(await recordedRules()).toEqual({ main: true });
    });

    it.each([true, false])(
      "keeps the recorded rule when the forge rejects the credential (rule in reply=%s)",
      async (requiresSignedCommits) => {
        const read = await record({ main: true });
        read.mockResolvedValue({ requiresSignedCommits, credentialRejected: true });
        expect(await recheckRecordedSigningRules(db, first, branches)).toEqual({
          outcome: "required",
          branch: "main",
        });
        expect(await recordedRules()).toEqual({ main: true });
      },
    );

    it("keeps the recorded rule when the remote has no API credential left", async () => {
      const read = await record({ main: true });
      await db
        .update(accountIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "uninstalled" })
        .where(eq(accountIntegrations.id, installation));
      expect(await recheckRecordedSigningRules(db, first, branches)).toEqual({
        outcome: "required",
        branch: "main",
      });
      expect(read).not.toHaveBeenCalled();
    });

    it("waits for a runtime when none could read the rule", async () => {
      const read = await record({ main: true });
      read.mockRejectedValue(new RuntimeRequiredError());
      expect(await recheckRecordedSigningRules(db, first, branches)).toEqual({
        outcome: "no_runtime",
      });
      expect(await recordedRules()).toEqual({ main: true });
    });

    it("refuses a repository that changed during the read", async () => {
      const read = await record({ main: true });
      read.mockImplementation(async () => {
        await db
          .update(projectGitRemotes)
          .set({ forgeRepoId: "99" })
          .where(eq(projectGitRemotes.id, first.remoteId));
        return { requiresSignedCommits: false };
      });
      await expect(recheckRecordedSigningRules(db, first, branches)).rejects.toThrow(
        CoverageChangedError,
      );
      expect(await recordedRules()).toEqual({ main: true });
    });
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
