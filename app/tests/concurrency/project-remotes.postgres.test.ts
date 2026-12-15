import { resolveTargetConnection } from "@/server/git/connection";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { gitTokenBinding } from "@/lib/sealed-secret";
import {
  accounts,
  accountIntegrations,
  accountIntegrationProjects,
  projectGitRemotes,
  projects,
  secrets,
  tasks,
  users,
} from "@/server/db/schema";
import {
  defaultProjectRemote,
  insertProjectRemote,
  readProjectRemote,
  repairProjectRemote,
  retireProjectRemote,
  setDefaultProjectRemote,
} from "@/server/git/project-remotes";
import { verifiedPatCoverage } from "@/server/git/pat-storage";
import { repositoryCoordinates, repositoryIdentityKey } from "@/server/git/repo-url";
import { getEnvelopeWithIdentity, putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { APP_SECRET_COLUMNS, appSecretColumnRef } from "@/server/app-secrets/columns";
import { decryptAppSecret, encryptAppSecret } from "@/server/app-secrets/aead";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresTestEnv,
  type PostgresSession,
} from "../helpers/postgres";
import { openTestSecret, sealTestSecret, seedAccount, unverifiedPat } from "../helpers/secrets";

const owner = { accountId: "account", projectId: "one" };
const repo = {
  ...owner,
  gitProvider: "github" as const,
  origin: "https://github.com",
  repoUrl: "https://WWW.github.com:443/Team/Repo.git/",
  forgeRepoId: "42",
  defaultBranch: "feature/foo",
  state: "attached" as const,
};
const other = {
  ...repo,
  repoUrl: "https://github.com/team/other",
  forgeRepoId: "43",
  name: " Another ",
};
const gitlabBranchPages = ["/tree/main", "/-/tree/main"];
const invalidUrls = [
  "https:/github.com/team/archive/%2e%2e/repo",
  "https:/github.com/team/repo",
  "https:github.com/team/repo",
  "https:///github.com/team/repo",
  "https:////github.com/team/repo",
  "http:/gitlab.example/team/repo",
  "https://github.com/team/..git",
  "https://github.com/team/...git",
  "https://github.com/team/invalid+name",
  "https://github.com/-team/repo",
  "https://gitlab.example/team/-repo",
  "https://user:private@github.com/org/repo",
  "https://github.com/org/repo?private",
  "https://github.com/org/repo#private",
  "https://github.com/org/repo/tree/main",
  "http://github.com/org/repo",
  "https://github.com:8443/org/repo",
  "https://gitlab.example/team//repo",
  "https://gitlab.example/team/repo/-/tree/main",
];

describePostgres("project remote storage", () => {
  let env: PostgresTestEnv, first: PostgresSession;
  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "project_remotes", schema: { kind: "app" } });
    first = await env.session("first");
    const { db } = first;
    await seedAccount(db, { id: owner.accountId, slug: "org" });
    await seedAccount(db, { id: "other", slug: "other" });
    await db
      .insert(projects)
      .values(["one", "two"].map((id) => ({ id, slug: id, accountId: owner.accountId })));
  }, 120000);
  afterEach(async () => {
    await env.destroy();
  });

  it("serializes first attachments, default switch and retirement while retaining pinned history", async () => {
    const { db } = first;
    const second = await env.session("second");
    expect(await defaultProjectRemote(db, owner)).toBeNull();
    const [a, b] = await db.transaction(async (tx) => {
      const a = await insertProjectRemote(tx, repo);
      const operation = second.db.transaction((writer) => insertProjectRemote(writer, other));
      expect(await env.waitUntilBlocked(second, { operation })).toContain(first.pid);
      return [a, operation] as const;
    });
    const sibling = await b;
    expect(a).toMatchObject({
      name: "origin",
      repoUrlKey: "github.com/team/repo",
      isDefault: true,
      defaultBranch: "feature/foo",
    });
    expect(sibling).toMatchObject({ name: "another", isDefault: false });
    const elsewhere = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...repo, projectId: "two" }),
    );
    expect(elsewhere.name).toBe("origin");
    expect(await readProjectRemote(db, { ...owner, id: elsewhere.id })).toBeNull();
    await expect(
      db.transaction((tx) => insertProjectRemote(tx, { ...repo, accountId: "other" })),
    ).rejects.toThrow("Project not found");
    await expect(
      db
        .update(projectGitRemotes)
        .set({ accountId: "other" })
        .where(eq(projectGitRemotes.id, a.id)),
    ).rejects.toMatchObject({ cause: { code: "23503" } });
    await db.insert(users).values({ id: "owner", name: "Owner", email: "owner@example.test" });
    await first.query(
      "INSERT INTO tasks(id,project_id,slug,number,title,content,execution_policy,created_by) VALUES ('task','one','work',1,'Work','','{}','owner')",
    );
    await expect(db.update(tasks).set({ remoteId: elsewhere.id })).rejects.toMatchObject({
      cause: { code: "23503" },
    });
    await db.update(tasks).set({ remoteId: a.id });
    for (const duplicate of [
      { ...other, name: "ORIGIN", repoUrl: "https://github.com/team/new", forgeRepoId: "44" },
      { ...repo, name: "new", repoUrl: "https://github.com/team/repo", forgeRepoId: "44" },
      { ...repo, name: "new", repoUrl: "https://github.com/team/new" },
    ])
      await expect(
        db.transaction((tx) => insertProjectRemote(tx, duplicate)),
      ).rejects.toMatchObject({ cause: { code: "23505" } });
    await expect(db.transaction((tx) => retireProjectRemote(tx, a, "retiring"))).rejects.toThrow(
      "Choose another",
    );
    const { retirement } = await db.transaction(async (tx) => {
      await setDefaultProjectRemote(tx, sibling);
      const retirement = second.db.transaction((writer) =>
        retireProjectRemote(writer, a, "retiring"),
      );
      expect(await env.waitUntilBlocked(second, { operation: retirement })).toContain(first.pid);
      return { retirement };
    });
    await retirement;
    expect(await defaultProjectRemote(db, owner)).toMatchObject({ id: sibling.id });
    await expect(
      db.transaction((tx) => insertProjectRemote(tx, { ...repo, name: "origin" })),
    ).rejects.toMatchObject({ cause: { code: "23505" } });
    await db.transaction((tx) => retireProjectRemote(tx, a, "retired"));
    expect(await readProjectRemote(db, a)).toMatchObject({ state: "retired", isDefault: false });
    await expect(
      db.delete(projectGitRemotes).where(eq(projectGitRemotes.id, a.id)),
    ).rejects.toMatchObject({ cause: { code: "23503" } });
    expect(await db.select({ remoteId: tasks.remoteId }).from(tasks)).toEqual([{ remoteId: a.id }]);
    await db.transaction((tx) => retireProjectRemote(tx, sibling, "retiring"));
    expect(await defaultProjectRemote(db, owner)).toBeNull();
    const replacement = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...repo, name: "origin" }),
    );
    expect(replacement.id).not.toBe(a.id);
    await db.delete(projects).where(eq(projects.id, owner.projectId));
    expect(await db.select().from(projectGitRemotes)).toEqual([elsewhere]);
    await db.delete(accounts).where(eq(accounts.id, owner.accountId));
    expect(await db.select().from(projectGitRemotes)).toEqual([]);
  });

  it("keeps origin available for a nested GitLab clone and refuses page evidence", async () => {
    const { db } = first;
    const target = {
      ...repo,
      gitProvider: "gitlab" as const,
      origin: "https://gitlab.example",
      repoUrl: "https://gitlab.example/Team/Sub/App.git/",
    };
    const pages = gitlabBranchPages.map((suffix) => ({
      ...target,
      repoUrl: target.origin + "/Team/Sub/App" + suffix,
    }));
    const invalid = /^Expected a credential-free repository clone URL$/;
    for (const page of pages) {
      await expect(
        db.transaction((tx) =>
          insertProjectRemote(tx, { ...page, state: "quarantined", forgeRepoId: null }),
        ),
      ).rejects.toThrow(invalid);
      await expect(db.transaction((tx) => insertProjectRemote(tx, page))).rejects.toThrow(invalid);
    }
    const expected = {
      name: "origin",
      repoUrl: target.repoUrl,
      repoUrlKey: "gitlab.example/team/sub/app",
      isDefault: true,
    };
    expect(await db.transaction((tx) => insertProjectRemote(tx, target))).toMatchObject(expected);
    const known = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...target, projectId: "two", state: "quarantined" }),
    );
    for (const page of pages) {
      await expect(db.transaction((tx) => repairProjectRemote(tx, known, page))).rejects.toThrow(
        invalid,
      );
    }
    expect(await readProjectRemote(db, known)).toEqual(known);
    await db.transaction((tx) => repairProjectRemote(tx, known, target));
    expect(await defaultProjectRemote(db, known)).toMatchObject({ ...expected, id: known.id });
  });

  it("reserves GitLab path case variants even when quarantine has no forge ID", async () => {
    const { db } = first;
    const target = {
      ...owner,
      gitProvider: "gitlab" as const,
      origin: "https://gitlab.com",
      defaultBranch: "main",
      repoUrl: "https://gitlab.com/GitLab-Org/GitLab.git",
    };
    const row = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...target, state: "quarantined", forgeRepoId: null }),
    );
    expect(row).toMatchObject({
      name: "origin",
      repoUrl: target.repoUrl,
      repoUrlKey: "gitlab.com/gitlab-org/gitlab",
    });
    expect(repositoryIdentityKey(target.repoUrl, "gitlab")).toBe("gitlab.com/GitLab-Org/GitLab");
    await expect(
      db.transaction((tx) =>
        insertProjectRemote(tx, {
          ...target,
          state: "attached",
          name: "replacement",
          repoUrl: target.repoUrl.toLowerCase(),
          forgeRepoId: "278964",
        }),
      ),
    ).rejects.toMatchObject({
      cause: { code: "23505", constraint: "project_git_remotes_url_uidx" },
    });
    expect(await defaultProjectRemote(db, owner)).toBeNull();
    expect(await readProjectRemote(db, row)).toEqual(row);
  });

  it("keeps quarantine reserved, refuses path reuse and repairs only a known identity", async () => {
    const { db } = first;
    const legacy = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...repo, state: "quarantined", forgeRepoId: null }),
    );
    expect(await defaultProjectRemote(db, owner)).toBeNull();
    await expect(db.transaction((tx) => repairProjectRemote(tx, legacy, repo))).rejects.toThrow(
      "identity",
    );
    await expect(db.transaction((tx) => setDefaultProjectRemote(tx, legacy))).rejects.toThrow(
      "not attached",
    );
    await expect(
      db.transaction((tx) => insertProjectRemote(tx, { ...other, name: "origin" })),
    ).rejects.toMatchObject({ cause: { code: "23505" } });
    expect(await db.transaction((tx) => insertProjectRemote(tx, other))).toMatchObject({
      isDefault: true,
      name: "another",
    });
    const known = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...repo, projectId: "two", state: "quarantined" }),
    );
    await expect(db.transaction((tx) => repairProjectRemote(tx, known, other))).rejects.toThrow(
      "identity",
    );
    for (const repoUrl of invalidUrls) {
      for (const state of ["attached", "quarantined"] as const) {
        await expect(
          db.transaction((tx) => insertProjectRemote(tx, { ...repo, state, repoUrl })),
        ).rejects.toThrow(/^Expected a credential-free repository clone URL$/);
      }
      await expect(
        db.transaction((tx) => repairProjectRemote(tx, known, { ...repo, repoUrl })),
      ).rejects.toThrow(/^Expected a credential-free repository clone URL$/);
    }
    for (const mismatch of [
      { ...repo, origin: "https://other.example" },
      { ...repo, gitProvider: "gitlab" as const },
    ]) {
      await expect(db.transaction((tx) => insertProjectRemote(tx, mismatch))).rejects.toThrow(
        "authority mismatch",
      );
      await expect(
        db.transaction((tx) => repairProjectRemote(tx, known, mismatch)),
      ).rejects.toThrow("authority mismatch");
    }
    await db.transaction((tx) => repairProjectRemote(tx, known, repo));
    expect(await defaultProjectRemote(db, known)).toMatchObject({
      id: known.id,
      state: "attached",
    });
    const spec = APP_SECRET_COLUMNS.find((col) => col.table === "project_git_remotes");
    if (!spec) throw new Error("Missing rotation entry");
    const ref = appSecretColumnRef(spec, known.id);
    const old = encryptAppSecret({ ...ref, table: "projects", rowId: known.projectId }, "hook");
    expect(() => decryptAppSecret(ref, old)).toThrow();
    expect(decryptAppSecret(ref, encryptAppSecret(ref, "hook"))).toBe("hook");
  });

  it("attaches and repairs GitHub repositories with punctuation without invalidating mixed PAT coverage", async () => {
    const { db } = first;
    const dot = { ...repo, repoUrl: "https://github.com/octo-org/.github" };
    const privateDot = { ...other, repoUrl: "https://github.com/octo-org/.github-private.git" };
    const attached = await db.transaction((tx) => insertProjectRemote(tx, dot));
    const quarantined = await db.transaction((tx) =>
      insertProjectRemote(tx, { ...privateDot, state: "quarantined" }),
    );
    await db.transaction((tx) => repairProjectRemote(tx, quarantined, privateDot));
    expect(attached.repoUrlKey).toBe("github.com/octo-org/.github");
    expect(await readProjectRemote(db, quarantined)).toMatchObject({
      state: "attached",
      repoUrlKey: "github.com/octo-org/.github-private",
    });
    for (const path of [
      "../repo",
      "%2e%2e/repo",
      ".github/tree/main",
      ".github?token=private",
      ".github#private",
    ]) {
      expect(() => repositoryCoordinates("https://github.com/octo-org/" + path)).toThrow();
    }
    const pat = unverifiedPat(owner.accountId);
    const config = { ...pat.config, provider: repo.gitProvider, origin: repo.origin };
    await db.insert(accountIntegrations).values({ ...pat, config });
    const slot = {
      accountId: owner.accountId,
      scope: "account" as const,
      scopeId: pat.id,
      name: SECRET_NAMES.gitPatToken,
    };
    await putSealedSecret(db, {
      ...slot,
      ...(await sealTestSecret(db, owner.accountId, "github-token")),
    });
    const stored = await getEnvelopeWithIdentity(db, slot);
    if (!stored) throw new Error("Missing GitHub PAT");
    const coverage = [
      dot,
      privateDot,
      ...["app", "-repo", "..dots", "_repo", "42", "A_b..c-d", "...", "--", "_"].map(
        (name, index) => ({
          repoUrl: "https://github.com/octo-org/" + name + ".git/",
          forgeRepoId: String(44 + index),
        }),
      ),
    ].map(({ repoUrl, forgeRepoId }) => ({
      repoUrl,
      forgeRepoId,
      repoUrlKey: repositoryCoordinates(repoUrl).repoUrlKey,
      verifiedAt: new Date().toISOString(),
    }));
    await db
      .update(accountIntegrations)
      .set({
        config: {
          ...config,
          verifiedSecret: { id: stored.secretId, updatedAt: stored.secretUpdatedAt },
        },
        coverage,
      })
      .where(eq(accountIntegrations.id, pat.id));
    expect(await verifiedPatCoverage(db, owner.accountId, pat.id)).toEqual(coverage);
  });

  it("binds sealed PAT coverage to a single owner, origin and exact persisted generation", async () => {
    const { db } = first;
    const pat = unverifiedPat(owner.accountId);
    await db
      .insert(accountIntegrations)
      .values([
        pat,
        unverifiedPat(owner.accountId),
        { id: "slack", accountId: owner.accountId, provider: "slack", displayName: "Slack" },
      ]);
    await db.insert(accountIntegrationProjects).values({ ...owner, accountIntegrationId: pat.id });
    const slot = {
      accountId: owner.accountId,
      scope: "account" as const,
      scopeId: pat.id,
      name: SECRET_NAMES.gitPatToken,
    };
    const seal = (value: string) =>
      sealTestSecret(db, owner.accountId, value, gitTokenBinding(pat.config.origin));
    const input = { ...slot, ...(await seal("private-value")) };
    for (const invalid of [
      { ...input, scope: "project" as const },
      { ...input, scopeId: "slack" },
      {
        ...input,
        accountId: "other",
        ...(await sealTestSecret(db, "other", "private-value", gitTokenBinding(pat.config.origin))),
      },
      { ...input, ...(await sealTestSecret(db, owner.accountId, "wrong-host")) },
    ]) {
      await expect(putSealedSecret(db, invalid)).rejects.toThrow("Invalid account PAT");
    }
    expect(await getEnvelopeWithIdentity(db, slot)).toBeNull();
    await putSealedSecret(db, input);
    const stored = await getEnvelopeWithIdentity(db, slot);
    if (!stored) throw new Error("Missing secret");
    expect(await openTestSecret(db, owner.accountId, stored.envelope)).toBe("private-value");
    expect(stored.secretUpdatedAt).toMatch(/\.\d{6}Z$/);
    const read = () => verifiedPatCoverage(db, owner.accountId, pat.id);
    expect(await read()).toEqual([]);
    const config = {
      ...pat.config,
      verifiedSecret: { id: stored.secretId, updatedAt: stored.secretUpdatedAt },
    };
    const entry = {
      repoUrl: pat.config.origin + "/Team/Sub/App.git",
      repoUrlKey: "gitlab.example/team/sub/app",
      forgeRepoId: "42",
      verifiedAt: new Date().toISOString(),
    };
    const publish = (coverage: (typeof entry)[]) =>
      db
        .update(accountIntegrations)
        .set({ config, coverage })
        .where(eq(accountIntegrations.id, pat.id));
    const second = {
      ...entry,
      repoUrl: pat.config.origin + "/Team/Sub/Other",
      repoUrlKey: "gitlab.example/team/sub/other",
      forgeRepoId: "43",
    };
    await publish([entry, second]);
    expect(await read()).toEqual([entry, second]);
    for (const suffix of gitlabBranchPages) {
      await publish([
        entry,
        { ...second, repoUrl: second.repoUrl + suffix, repoUrlKey: second.repoUrlKey + suffix },
      ]);
      expect(await read()).toEqual([]);
    }
    await publish([entry]);
    expect(await read()).toEqual([entry]);
    expect(
      await resolveTargetConnection(
        db,
        { ...owner, provider: "gitlab", repoUrl: entry.repoUrl, forgeRepoId: entry.forgeRepoId },
        { hasPat: false },
      ),
    ).toMatchObject({ candidates: [], connection: { ready: false } });
    await db
      .update(accountIntegrations)
      .set({ config: { ...config, verifiedSecret: { ...config.verifiedSecret, id: "different" } } })
      .where(eq(accountIntegrations.id, pat.id));
    expect(await read()).toEqual([]);
    await publish([entry]);
    expect(await verifiedPatCoverage(db, "other", pat.id)).toEqual([]);
    const { envelope } = await seal("private-value");
    await db
      .update(secrets)
      .set({ ciphertext: envelope.enc + "." + envelope.ct })
      .where(eq(secrets.id, stored.secretId));
    expect(await read()).toEqual([entry]);
    for (const coverage of [
      [entry, { ...entry, repoUrl: entry.repoUrl.toLowerCase(), forgeRepoId: "43" }],
      [entry, { ...entry, repoUrl: entry.repoUrl + "2", repoUrlKey: entry.repoUrlKey + ".git2" }],
      [{ ...entry, repoUrlKey: "wrong" }],
      [{ ...entry, repoUrl: "https://elsewhere/team/app", repoUrlKey: "elsewhere/team/app" }],
      ...invalidUrls.map((repoUrl) => [{ ...entry, repoUrl }]),
      ...["?private", "#private"].map((suffix) => [{ ...entry, repoUrl: entry.repoUrl + suffix }]),
      [{ ...entry, repoUrl: "https://user:private@gitlab.example/team/sub/app" }],
    ]) {
      await publish(coverage);
      expect(await read()).toEqual([]);
    }
    expect(repositoryCoordinates(entry.repoUrl)).toMatchObject({ repoUrlKey: entry.repoUrlKey });
    await publish([entry]);
    await putSealedSecret(db, { ...slot, ...(await seal("replacement")) });
    expect(await read()).toEqual([]);
    await db.delete(secrets).where(eq(secrets.id, stored.secretId));
    expect(await read()).toEqual([]);
  });
});
