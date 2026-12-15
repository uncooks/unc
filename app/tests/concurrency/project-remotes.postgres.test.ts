import { lockRemoteSettings, removalBlockers } from "@/server/git/remote-settings";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { ulid } from "ulid";
import type { JsonValue } from "@/lib/json-value";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { importExecutionRepoOwner } from "@/server/engine/execution-repo-owner-import";
import { offlineBackfill } from "@/server/git/offline-backfill";
import { digest, originalPatAuthority, originalWebhookRemote } from "@/server/git/legacy-authority";
import { rotateAppSecrets } from "@/server/app-secrets/rotate";
import { fullGitShaSchema, taskCodeTargetSchema } from "@/server/db/json-types";
import {
  appendAndProjectTaskLifecycle,
  loadTaskLifecycleReplay,
} from "@/server/lifecycle/projector";
import { readCodeTargetRecoveryClosedOwner } from "@/server/engine/code-target-launch";
import {
  insertTaskWithBaselineState,
  insertPendingEffect,
  loadBaselineLifecycleEvent,
  repositoryPreflight,
  seedProjectFixture,
} from "../helpers/postgres-task-state";
import { resolveTargetConnection } from "@/server/git/connection";
import { remoteConnections } from "@/server/git/remote-connection";
import { assertRemoteCredential, prepareRemoteCredential } from "@/server/git/remote-credentials";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { gitTokenBinding } from "@/lib/sealed-secret";
import {
  accounts,
  projectHookCleanups,
  projectHookReconciles,
  projectWebhookRegistrations,
  agents,
  events,
  pendingAgentInputs,
  spawnCredentialWitnesses,
  taskAgentResumeOwners,
  taskEffects,
  gitPushRequests,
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
import { readEligibleAccountPats } from "@/server/git/pat-eligibility";
import { verifiedPatCoverage, patSecretTimestamp } from "@/server/git/pat-storage";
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
import { seedGitlabBot } from "../helpers/fake-gitlab-bot";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { verifiedRepositoryOwnerSchema } from "@/server/git/verified-repository-owner";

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

  it("execution preflight reports paused launch lineage and unanchored reissue before and after pinning", async () => {
    const { db } = first;
    const fixture = await seedProjectFixture(first);
    const taskId = await insertTaskWithBaselineState(first, fixture, { number: 1 });
    const base = "main";
    await db
      .update(tasks)
      .set({
        deliveryCode: "not_required",
        baseBranch: base,
        codeTarget: taskCodeTargetSchema.parse({
          kind: "trigger_pr_head",
          repository: { repoUrl: repo.repoUrl, provider: "github", forgeRepoId: repo.forgeRepoId },
          branch: "pr-head",
          baseBranch: base,
          initialHeadSha: "1".repeat(40),
        }),
      })
      .where(eq(tasks.id, taskId));
    const { runtimeId } = await createTestRuntime(db, { accountId: fixture.accountId });
    const incarnation = crypto.randomUUID();
    const parkedIncarnation = crypto.randomUUID();
    const agentFields = {
      taskId,
      runtimeId,
      roleId: fixture.roleId,
      source: "runtime",
      state: "unknown",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "",
      branchName: "work",
      executionGeneration: 1,
    } as const;
    const [agent, parked] = await db
      .insert(agents)
      .values([
        { ...agentFields, wireName: "coordinator", turnIncarnationId: incarnation },
        {
          ...agentFields,
          wireName: "worker",
          turnIncarnationId: parkedIncarnation,
          lastSpawnAt: new Date(),
        },
      ])
      .returning();
    if (!agent || !parked) throw new Error("Missing execution owners");

    const eventId = ulid();
    const commandId = ulid();
    await db.insert(events).values({
      id: eventId,
      taskId,
      eventType: "TaskPlanningStarted",
      source: "user",
      lifecycleSubjectKind: "task",
      lifecycleTaskId: taskId,
      previousLifecycleEventId: await loadBaselineLifecycleEvent(first, taskId),
      dedupeKey: `task-first-start:${commandId}`,
      payload: { type: "TaskPlanningStarted", cycle: 1 },
    });
    const provision = await insertPendingEffect(first, {
      taskId,
      lifecycleEventId: eventId,
      kind: "base_branch_provision",
      target: base,
    });
    const original = await insertPendingEffect(first, {
      taskId,
      lifecycleEventId: eventId,
      kind: "runtime_spawn",
      target: String(agent.id),
      agentId: String(agent.id),
      runtimeId,
      executionGeneration: 1,
    });
    const oldRequest = ulid();
    const recipe = {
      requestId: oldRequest,
      firstStart: true,
      firstStartProvisionEffectId: provision,
    };
    await db
      .update(taskEffects)
      .set({
        state: "dead",
        payload: recipe,
        spawnIncarnationId: incarnation,
      })
      .where(eq(taskEffects.id, original));
    await db.update(taskEffects).set({ state: "succeeded" }).where(eq(taskEffects.id, provision));
    const assignment = ulid();
    await db.insert(pendingAgentInputs).values({
      id: assignment,
      taskId,
      targetAgentId: agent.id,
      kind: "task_assignment",
      notificationId: `first-start-assignment:${taskId}:${commandId}`,
      payload: "Reserved assignment",
    });
    const pausedOwner = ulid();
    const parkedOwner = ulid();
    const resumeFields = {
      taskId,
      runtimeId,
      state: "remembered",
      predecessorExecutionGeneration: 1,
      stopProvenAt: new Date(),
      stopProofId: "test-stop-proof",
    } as const;
    await db.insert(taskAgentResumeOwners).values([
      {
        ...resumeFields,
        id: pausedOwner,
        agentId: agent.id,
        mode: "rearm",
        predecessorSpawnIncarnationId: incarnation,
        acceptedLaunch: recipe,
        demandOrderId: ulid(),
        continueNotificationId: ulid(),
      },
      {
        ...resumeFields,
        id: parkedOwner,
        agentId: parked.id,
        mode: "continue",
        predecessorSpawnIncarnationId: parkedIncarnation,
        demandOrderId: ulid(),
        continueNotificationId: ulid(),
      },
    ]);

    const wake = await insertPendingEffect(first, {
      taskId,
      lifecycleEventId: eventId,
      kind: "runtime_wake",
      target: String(parked.id),
      agentId: String(parked.id),
      runtimeId,
      executionGeneration: 1,
    });
    const root = ulid();
    const wakeCommand = ulid();
    await db
      .update(taskEffects)
      .set({
        state: "succeeded",
        spawnIncarnationId: parkedIncarnation,
        payload: { requestId: wakeCommand, credentialReissueRoot: root },
      })
      .where(eq(taskEffects.id, wake));
    await db.insert(spawnCredentialWitnesses).values({
      commandId: wakeCommand,
      rootCommandId: root,
      effectId: wake,
      taskId,
      agentId: parked.id,
      runtimeId,
      generation: 1,
      incarnation: parkedIncarnation,
      repoExpiries: [],
      reissued: true,
      kind: "wake",
    });

    const blockedPause = {
      reason: "resume_launch",
      owner_id: pausedOwner,
      original_launch_effect_id: original,
      provision_effect_id: provision,
      provision_state: "succeeded",
      assignment_input_id: assignment,
    };
    const checkpoint = async () => {
      const { execution_continuations, execution_blockers } = await repositoryPreflight(first);
      expect(execution_continuations).toBe(1);
      expect(execution_blockers).toEqual([expect.objectContaining(blockedPause)]);
    };
    await checkpoint();
    const attached = await db.transaction((tx) =>
      insertProjectRemote(tx, {
        ...repo,
        accountId: fixture.accountId,
        projectId: fixture.projectId,
      }),
    );
    await db.update(tasks).set({ remoteId: attached.id }).where(eq(tasks.id, taskId));
    await checkpoint();

    // A rearmed attempt has no current command witness yet; historical evidence
    // from a different incarnation cannot stand in for its missing original.
    const nextRoot = ulid();
    await db
      .update(taskEffects)
      .set({
        state: "pending",
        spawnIncarnationId: crypto.randomUUID(),
        payload: { requestId: ulid(), credentialReissueRoot: nextRoot },
      })
      .where(eq(taskEffects.id, wake));
    const preflight = await repositoryPreflight(first);
    expect(preflight.execution_continuations).toBe(2);
    expect(preflight.execution_blockers).toContainEqual(
      expect.objectContaining({
        reason: "credential_reissue",
        owner_id: wake,
        credential_root_id: nextRoot,
        witness_command_id: null,
      }),
    );
    expect(preflight.execution_blockers).toContainEqual(expect.objectContaining(blockedPause));
    expect(
      await db
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, taskId)),
    ).toEqual([{ id: assignment }]);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await env.destroy();
  });

  it("releases abandoned history after actual worktree cleanup without a user cleanup command", async () => {
    const fixture = await seedProjectFixture(first);
    const { db } = first;
    const remote = await db.transaction((tx) => insertProjectRemote(tx, { ...repo, ...fixture }));
    const taskId = await insertTaskWithBaselineState(first, fixture, { number: 1 });
    await first.query("update tasks set remote_id=$2 where id=$1", [taskId, remote.id]);
    await first.query(
      "update task_states set phase='closed', outcome='abandoned',closure_cause='user',finished_at=now() where task_id=$1",
      [taskId],
    );
    await db.insert(agents).values({
      taskId,
      roleId: fixture.roleId,
      state: "unknown",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "/worktree",
      branchName: "local",
      wireName: "worker",
      executionProjectId: fixture.projectId,
      executionRepo: {
        kind: "git",
        projectId: fixture.projectId,
        repoUrl: remote.repoUrl,
        gitProvider: "github",
        defaultBranch: "trunk",
        readOnly: false,
      },
    });
    const blockers = () =>
      db.transaction(async (tx) =>
        removalBlockers(tx, await lockRemoteSettings(tx, fixture), remote),
      );
    expect(await blockers()).toContainEqual(expect.stringMatching(/workspace cleanup/));
    await db.update(agents).set({ worktreePath: "", pid: null }).where(eq(agents.taskId, taskId));
    expect(await blockers()).toEqual([]);
  });

  it("blocks only matching linked work, pending effects, hook ownership and suspended Forge", async () => {
    const { db } = first;
    const a = await db.transaction((tx) => insertProjectRemote(tx, repo));
    const b = await db.transaction((tx) => insertProjectRemote(tx, other));
    const check = (id: string) =>
      db.transaction(async (tx) => {
        const settings = await lockRemoteSettings(tx, owner);
        const row = settings.rows.find((r) => r.id === id);
        if (!row) throw new Error("Missing test remote");
        return removalBlockers(tx, settings, row);
      });
    const fixture = await seedProjectFixture(first);
    const taskId = await insertTaskWithBaselineState(first, fixture, { number: 1 });
    await db.insert(agents).values({
      taskId,
      roleId: fixture.roleId,
      state: "idle",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "",
      branchName: "local",
      wireName: "reader",
      executionProjectId: owner.projectId,
      executionRepo: {
        kind: "git",
        projectId: owner.projectId,
        repoUrl: a.repoUrl,
        gitProvider: "github",
        defaultBranch: "trunk",
        readOnly: true,
      },
    });
    expect(await check(a.id)).toContainEqual(expect.stringMatching(/linked/));
    expect(await check(b.id)).toEqual([]);
    // A linked workspace retains its immutable owner even across a rename.
    await first.query(
      "update agents set execution_repo=execution_repo || $1::jsonb where task_id=$2",
      [
        JSON.stringify({
          repoUrl: b.repoUrl,
          effectiveRepoUrl: b.repoUrl,
          verifiedOwner: { provider: "github", forgeOrigin: a.origin, repositoryId: a.forgeRepoId },
        }),
        taskId,
      ],
    );
    expect(await check(a.id)).toContainEqual(expect.stringMatching(/linked/));
    expect(await check(b.id)).toEqual([]);
    await insertPendingEffect(first, {
      taskId,
      lifecycleEventId: await loadBaselineLifecycleEvent(first, taskId),
      kind: "runtime_wake",
      target: "reader",
    });
    expect(await check(a.id)).toContainEqual(expect.stringMatching(/pending task/));
    await first.query(
      "update project_git_remotes set webhook_id='99', forge_automation='{}' where id=$1",
      [b.id],
    );
    expect(await check(b.id)).toEqual([
      expect.stringMatching(/Disconnect Forge/),
      expect.stringMatching(/webhook/),
    ]);
    await first.query(
      "update project_git_remotes set webhook_id=null, forge_automation=null where id=$1",
      [b.id],
    );
    await first.query(
      "insert into project_hook_reconciles(project_id,due_at) values ('one',now())",
    );
    expect(await check(b.id)).toEqual([expect.stringMatching(/hook reconcile/)]);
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

  const root = {
    repoUrl: "https://github.com/team/repo.git",
    gitProvider: repo.gitProvider,
    origin: repo.origin,
    forgeRepoId: "42",
  };
  const secondRoot = { ...root, repoUrl: other.repoUrl, forgeRepoId: "43" };
  const verifiedAt = new Date().toISOString();
  const empty = { ...owner, projectId: "two", current: null, code: [] };
  const dry = { mode: "preflight" } as const;
  async function populated(
    expiresAt: string | null = null,
    gitlab?: { membershipExpiresAt: string; origin: string },
  ) {
    const target = gitlab
      ? {
          ...root,
          gitProvider: "gitlab" as const,
          origin: gitlab.origin,
          repoUrl: gitlab.origin + "/team/repo.git",
        }
      : root;
    const { db } = first;
    const forgeAutomation = {
      runtimeId: null,
      implementWorkflowId: "implement",
      converseWorkflowId: "converse",
      runAsUserId: "owner",
      provider: target.gitProvider,
      connectionKey: "pat:one",
      host: new URL(target.origin).host,
      repositoryId: "42",
    };
    const ciphertext = encryptAppSecret(
      { table: "projects", column: "webhook_secret_ciphertext", rowId: "one" },
      "hook-value",
    );
    await db
      .update(projects)
      .set({
        repoUrl: target.repoUrl,
        gitProvider: target.gitProvider,
        forgeRepoId: "42",
        defaultBranch: "main",
        gitTokenLogin: "member",
        webhookId: "17",
        webhookSecret: ciphertext,
        webhookEventsVersion: 2,
        webhookCutoverIntegrationId: "app",
        forgeAutomation,
      })
      .where(eq(projects.id, "one"));
    await db.insert(projectWebhookRegistrations).values({
      id: "owned",
      projectId: "one",
      repoUrl: target.repoUrl,
      provider: target.gitProvider,
      webhookId: "17",
      state: "retired",
    });
    const source = { scope: "project" as const, scopeId: "one", name: SECRET_NAMES.gitToken };
    await putSealedSecret(db, {
      accountId: owner.accountId,
      ...source,
      ...(await sealTestSecret(db, owner.accountId, "legacy-pat", {
        purpose: "git-token",
        target: gitlab ? target.origin : "https://www.github.com",
        label: "",
      })),
    });
    await db.delete(projectHookReconciles);
    await first.query("update secrets set updated_at='2025-01-01 01:02:03.123456Z'");
    const [stored] = await db
      .select({ secret: secrets, stamp: patSecretTimestamp() })
      .from(secrets);
    if (!stored) throw new Error("Missing token");
    const {
      id,
      kid,
      bindPurpose,
      bindTarget,
      bindLabel,
      ciphertext: sealed,
      last4,
    } = stored.secret;
    const pat = {
      slot: "project/git_token",
      secretId: id,
      updatedAt: stored.stamp,
      sealedDigest: digest([kid, bindPurpose, bindTarget, bindLabel, sealed, last4]),
      owner: { login: "member", email: null },
      expiresAt,
      ...(gitlab && { membershipExpiresAt: gitlab.membershipExpiresAt }),
      tokenRepository: true,
      tokenWrite: true,
      principalPush: true,
    };
    const proof = { ...owner, current: { ...target, webhookId: "17", verifiedAt, pat }, code: [] };
    const manifest = { snapshotId: "backup", snapshotAt: verifiedAt, projects: [proof, empty] };
    return { proof, manifest, source, stored, ciphertext, forgeAutomation };
  }

  // Cross-stack gate: build repo_store_preflight with Cargo, then invoke this
  // spec with UNC_REPO_STORE_PREFLIGHT_BIN set to the absolute binary path.
  const preflightBin = process.env.UNC_REPO_STORE_PREFLIGHT_BIN;
  it.skipIf(preflightBin === undefined)(
    "cuts over counted v35 SSH and a surviving parked alias before fencing the PAT baseline",
    async () => {
      if (!preflightBin || !isAbsolute(preflightBin))
        throw new Error(
          "UNC_REPO_STORE_PREFLIGHT_BIN must be the absolute path to the built binary",
        );
      const { db } = first;
      const { manifest, proof } = await populated();
      const fixture = { ...owner, userId: "member", roleId: "role", workflowId: "workflow" };
      await first.query(
        "insert into users(id,name,email) values ('member','member','owner@example.org')",
      );
      await first.query(
        "insert into roles(id,project_id,name,description,system_prompt,agent) values ('role','one','role','','','{}')",
      );
      await first.query(
        "insert into workflows(id,project_id,name,coordinator_role_id) values ('workflow','one','workflow','role')",
      );
      const taskId = await insertTaskWithBaselineState(first, fixture, { number: 1 });
      const { runtimeId } = await createTestRuntime(db, { accountId: owner.accountId });
      const bucket = "github.com-team-repo";
      const historicalOrigin = "https://github.com/team/repo";
      const repoOwner = {
        provider: "github",
        forgeOrigin: "https://github.com",
        repositoryId: "42",
      } as const;
      const snap = {
        kind: "git",
        projectId: owner.projectId,
        repoUrl: root.repoUrl,
        gitProvider: repoOwner.provider,
        readOnly: false,
        defaultBranch: "main",
      } as const;
      const temp = realpathSync(mkdtempSync(join(tmpdir(), "unc-alias-cutover-")));
      try {
        const volumeRoot = join(temp, "repos");
        const bare = join(volumeRoot, bucket + ".git");
        const worktrees = join(volumeRoot, "worktrees", bucket);
        mkdirSync(worktrees, { recursive: true });
        const spawnIncarnationId = crypto.randomUUID();
        const [agent] = await db
          .insert(agents)
          .values({
            taskId,
            runtimeId,
            roleId: fixture.roleId,
            source: "runtime",
            wireName: "coordinator",
            state: "unknown",
            agentConfig: { type: "claude", model: "sonnet" },
            worktreePath: "",
            branchName: "work",
            executionProjectId: owner.projectId,
            executionRepo: snap,
            executionGeneration: 3,
            turnIncarnationId: spawnIncarnationId,
          })
          .returning();
        if (!agent) throw new Error("Missing parked execution");
        const worktreePath = join(worktrees, String(agent.id));
        await db.update(agents).set({ worktreePath }).where(eq(agents.id, agent.id));
        await db.insert(gitPushRequests).values({
          id: "counted-v35-ssh",
          taskId,
          projectId: owner.projectId,
          runtimeId,
          coordinatorAgentId: agent.id,
          repoUrl: snap.repoUrl,
          forgeRepoId: repoOwner.repositoryId,
          gitProvider: snap.gitProvider,
          defaultBranch: snap.defaultBranch,
          branch: agent.branchName,
          origin: "ssh",
          state: "awaiting_result",
          sendAttempts: 1,
          dispatchInstanceId: "drained-v35-instance",
          timeoutSeconds: 30,
          deadlineAt: new Date(),
        });
        const backfillManifest = {
          ...manifest,
          projects: [
            {
              ...proof,
              code: [{ ...root, taskId, defaultBranch: "main", settled: false }],
            },
            empty,
          ],
        };
        // Negative control: an inventory captured before the two repair writes
        // must never authorize the migration.
        const early = await offlineBackfill(db, backfillManifest, dry);

        const v35 = (...args: string[]) =>
          execFileSync(
            process.execPath,
            ["--import", "tsx", "scripts/git-push-v35-cutover.ts", ...args],
            {
              env: { ...process.env, DATABASE_URL: env.url },
              encoding: "utf8",
              timeout: 30_000,
            },
          );
        const counted = JSON.parse(v35("inventory")) as JsonValue;
        expect(counted).toMatchObject({
          counted: [{ id: "counted-v35-ssh", sendAttempts: 1 }],
          classifiedUnknown: [],
        });
        const classification = join(temp, "classification.json");
        writeFileSync(
          classification,
          JSON.stringify({
            allOldAppRuntimeRelayWritersAndHooksStopped: true,
            originalQueuesAndVolumesDrainedAndExactReceiptsReconciled: true,
            inventory: counted,
          }),
        );
        expect(JSON.parse(v35("apply", classification))).toMatchObject({
          counted: [],
          classifiedUnknown: [
            { id: "counted-v35-ssh", state: "failed", failureCause: "runtime_no_report" },
          ],
        });

        // Make a network-free v35 store with a reciprocal Git registration.
        // The only surviving DB row points at .git, but separate historical
        // proof describes the sole origin without that suffix.
        const git = (...args: string[]) =>
          execFileSync("git", args, { cwd: temp, encoding: "utf8", timeout: 10_000 });
        const source = join(temp, "source");
        git("init", "-b", "main", source);
        writeFileSync(join(source, "tracked"), "committed");
        git("-C", source, "add", "tracked");
        git(
          "-C",
          source,
          "-c",
          "user.name=Cutover",
          "-c",
          "user.email=cutover@example.org",
          "-c",
          "commit.gpgSign=false",
          "commit",
          "-m",
          "origin commit",
        );
        git("clone", "--bare", source, bare);
        git("-C", bare, "remote", "set-url", "origin", historicalOrigin);
        git("-C", bare, "worktree", "add", "-b", "work", worktreePath, "main");
        writeFileSync(join(worktreePath, "tracked"), "parked change");
        const preflightInput = { action: "recordLegacy", ...repoOwner, bucket };
        const runPreflight = (repoUrl: string) =>
          spawnSync(preflightBin, [volumeRoot], {
            input: JSON.stringify({ ...preflightInput, repoUrl }),
            encoding: "utf8",
            timeout: 10_000,
          });
        const wrongSpelling = runPreflight(snap.repoUrl);
        expect(wrongSpelling.status).toBe(1);
        expect(wrongSpelling.stderr).toContain("exact frozen spelling");
        const recorded = runPreflight(historicalOrigin);
        expect(recorded.status, recorded.stderr).toBe(0);
        const result = z
          .object({
            marker: z.object({
              bucket: z.string(),
              originUrl: z.string(),
              owner: verifiedRepositoryOwnerSchema,
            }),
            worktreePaths: z.array(z.string()),
          })
          .parse(JSON.parse(recorded.stdout));
        expect(result).toMatchObject({
          marker: { bucket, originUrl: historicalOrigin, owner: repoOwner },
          worktreePaths: [worktreePath],
        });
        const evidence = {
          agentId: agent.id,
          taskId,
          runtimeId,
          spawnIncarnationId,
          worktreePath,
          executionGeneration: agent.executionGeneration,
          volume: {
            ...result.marker.owner,
            bucket: result.marker.bucket,
            originUrl: result.marker.originUrl,
            repoUrl: snap.repoUrl,
            worktreePaths: result.worktreePaths,
          },
        };
        await expect(importExecutionRepoOwner(db, evidence)).resolves.toBe("imported");
        await expect(importExecutionRepoOwner(db, evidence, true)).resolves.toBe("verified");
        expect(
          await env.readCommitted(
            "select worktree_path, execution_repo from agents where id = $1",
            [agent.id],
          ),
        ).toEqual([
          {
            worktree_path: worktreePath,
            execution_repo: { ...snap, effectiveRepoUrl: snap.repoUrl, verifiedOwner: repoOwner },
          },
        ]);
        expect(git("-C", worktreePath, "status", "--short").trim()).toBe("M tracked");

        const apply = { mode: "apply", cutoverReady: true } as const;
        await expect(
          offlineBackfill(db, backfillManifest, { ...apply, baseline: early.baseline }),
        ).rejects.toThrow("baseline");
        const report = await offlineBackfill(db, backfillManifest, dry);
        expect(report).toMatchObject({ projects: 2, remotes: 1, pats: 1 });
        expect(
          await offlineBackfill(db, backfillManifest, { ...apply, baseline: report.baseline }),
        ).toEqual(report);
        expect(
          await offlineBackfill(db, backfillManifest, {
            mode: "verify",
            baseline: report.baseline,
          }),
        ).toEqual(report);
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it("resumes only intact checkpoints, rebinds hooks and preserves the exact original authority", async () => {
    const { db } = first;
    const { proof, source, stored, ciphertext, forgeAutomation } = await populated();
    await db
      .update(projects)
      .set({
        repoUrl: other.repoUrl,
        gitProvider: repo.gitProvider,
        forgeRepoId: "43",
        defaultBranch: "prod",
      })
      .where(eq(projects.id, "two"));
    const manifest = {
      snapshotId: "backup",
      snapshotAt: verifiedAt,
      projects: [
        proof,
        { ...empty, current: { ...secondRoot, webhookId: null, verifiedAt, pat: null } },
      ],
    };
    const report = await offlineBackfill(db, manifest, dry);
    expect(report).toMatchObject({ projects: 2, remotes: 2, pats: 1 });
    const restoreClock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(verifiedAt) + 3600000);
    try {
      await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("stale");
      expect(await offlineBackfill(db, manifest, { ...dry, baseline: report.baseline })).toEqual(
        report,
      );
      await expect(offlineBackfill(db, manifest, { ...dry, baseline: "invalid" })).rejects.toThrow(
        "baseline",
      );
    } finally {
      restoreClock.mockRestore();
    }
    expect(await db.select().from(projectGitRemotes)).toEqual([]);
    expect(await db.select().from(accountIntegrations)).toEqual([]);
    const legacy = await getEnvelopeWithIdentity(db, source);
    if (!legacy) throw new Error("missing legacy secret");
    const witness = {
      ...owner,
      provider: root.gitProvider,
      repoUrl: "https://github.com/Team/Repo",
      forgeRepoId: "42",
      secretId: legacy.secretId,
      secretUpdatedAt: legacy.secretUpdatedAt,
    };
    expect(legacy.envelope.bind.target).toBe("https://www.github.com");
    expect(witness.secretUpdatedAt).toBe("2025-01-01T01:02:03.123Z");
    const apply = { mode: "apply", baseline: report.baseline, cutoverReady: true } as const;
    const verify = { mode: "verify", baseline: report.baseline } as const;
    await expect(offlineBackfill(db, manifest, { ...apply, cutoverReady: false })).rejects.toThrow(
      "acknowledged",
    );
    await expect(offlineBackfill(db, manifest, { ...apply, baseline: "invalid" })).rejects.toThrow(
      "baseline",
    );
    await expect(
      offlineBackfill(db, manifest, {
        ...apply,
        onCommit() {
          throw new Error("interrupted");
        },
      }),
    ).rejects.toThrow("interrupted");
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("missing checkpoint");
    const replacement = await sealTestSecret(db, owner.accountId, "other-token");
    await db
      .update(secrets)
      .set({ ciphertext: replacement.envelope.enc + "." + replacement.envelope.ct });
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("PAT proof");
    await db.update(secrets).set({ ciphertext: stored.secret.ciphertext });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(verifiedAt) + 3600000);
    try {
      expect(await offlineBackfill(db, manifest, apply)).toEqual(report);
      expect(await offlineBackfill(db, manifest, verify)).toEqual(report);
    } finally {
      clock.mockRestore();
    }
    expect(await offlineBackfill(db, manifest, apply)).toEqual(report);
    expect(await offlineBackfill(db, manifest, verify)).toEqual(report);
    expect(await getEnvelopeWithIdentity(db, source)).toBeNull();
    const remote = await originalWebhookRemote(db, owner);
    if (!remote?.webhookSecret) throw new Error("missing hook");
    expect(remote).toMatchObject({
      name: "origin",
      webhookId: "17",
      webhookEventsVersion: 2,
      webhookCutoverIntegrationId: "app",
      forgeAutomation,
    });
    expect(remote.webhookSecret).not.toEqual(ciphertext);
    const ref = {
      table: "project_git_remotes",
      column: "webhook_secret_ciphertext",
      rowId: remote.id,
    };
    expect(() => decryptAppSecret(ref, ciphertext)).toThrow();
    expect(decryptAppSecret(ref, remote.webhookSecret)).toBe("hook-value");
    const [integration] = await db.select().from(accountIntegrations);
    if (!integration) throw new Error("missing integration");
    const accountIntegrationId = integration.id;
    expect(integration.accessMode).toBe("selected_projects");
    expect(await db.select().from(accountIntegrationProjects)).toEqual([
      { ...owner, accountIntegrationId },
    ]);
    expect(await verifiedPatCoverage(db, owner.accountId, integration.id)).toEqual([
      expect.objectContaining({ forgeRepoId: "42", repoUrl: root.repoUrl }),
    ]);
    const slot = {
      scope: "account" as const,
      scopeId: integration.id,
      name: SECRET_NAMES.gitPatToken,
    };
    expect(await db.select().from(secrets)).toEqual([{ ...stored.secret, ...slot }]);
    expect(await getEnvelopeWithIdentity(db, slot)).toEqual({
      ...legacy,
      secretUpdatedAt: stored.stamp,
    });
    const migrated = { ...owner, remoteId: remote.id };
    expect(await remoteConnections(db, [migrated])).toMatchObject([
      { ready: true, kind: "pat", integrationId: accountIntegrationId },
    ]);
    const prepared = await prepareRemoteCredential(db, migrated, "fetch");
    expect(prepared.credential.envelope).toEqual(legacy.envelope);
    expect(await openTestSecret(db, owner.accountId, prepared.credential.envelope)).toBe(
      "legacy-pat",
    );
    await db.transaction((tx) => assertRemoteCredential(tx, prepared));
    await db
      .insert(accountIntegrationProjects)
      .values({ ...owner, projectId: "two", accountIntegrationId });
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("PAT checkpoint");
    await db
      .delete(accountIntegrationProjects)
      .where(eq(accountIntegrationProjects.projectId, "two"));
    await db.update(accountIntegrations).set({ accessMode: "all_projects" });
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("PAT checkpoint");
    await db.update(accountIntegrations).set({ accessMode: "selected_projects" });
    const sibling = await db.transaction((tx) => insertProjectRemote(tx, other));
    await db.transaction((tx) => setDefaultProjectRemote(tx, sibling));
    expect(await originalWebhookRemote(db, owner)).toMatchObject({
      id: remote.id,
      isDefault: false,
      webhookId: "17",
      webhookSecret: remote.webhookSecret,
    });
    expect(await originalWebhookRemote(db, { ...owner, accountId: "other" })).toBeNull();
    const slotReads: string[] = [];
    const observer = await env.session("witness", {
      onQuery(sql) {
        if (sql.includes('"secrets"')) slotReads.push(sql);
      },
    });
    expect(await originalPatAuthority(observer.db, witness)).toEqual({
      remoteId: remote.id,
      integrationId: integration.id,
    });
    expect(slotReads).toHaveLength(1);
    for (const diff of [
      { accountId: "other" },
      { projectId: "two" },
      { forgeRepoId: "41" },
      { repoUrl: other.repoUrl },
      { repoUrl: other.repoUrl, forgeRepoId: "43" },
    ]) {
      expect(await originalPatAuthority(db, { ...witness, ...diff })).toBeNull();
    }
    vi.stubEnv(
      "APP_SECRETS_KEYRING",
      "rotated:" + "54".repeat(32) + "," + process.env.APP_SECRETS_KEYRING,
    );
    await rotateAppSecrets(db);
    const rotated = await originalWebhookRemote(db, owner);
    expect(rotated?.webhookSecret).toMatch(/^as1\.rotated\./);
    expect(decryptAppSecret(ref, rotated?.webhookSecret ?? "")).toBe("hook-value");
    await db.transaction(async (tx) => {
      await putSealedSecret(tx, { accountId: owner.accountId, ...slot, ...replacement });
      await tx.execute(
        sql`update account_integrations set config=jsonb_set(config,'{verifiedSecret,updatedAt}',to_jsonb(${patSecretTimestamp()})) from secrets where account_integrations.id=secrets.scope_id`,
      );
    });
    expect(await verifiedPatCoverage(db, owner.accountId, integration.id)).toHaveLength(1);
    expect(await originalPatAuthority(db, witness)).toBeNull();
  });

  it("rejects a PAT root incompatible with account refresh and replacement", async () => {
    const { manifest } = await populated(null, {
      origin: "http://gitlab.example",
      membershipExpiresAt: new Date(Date.parse(verifiedAt) + 86400000).toISOString(),
    });
    await expect(offlineBackfill(first.db, manifest, dry)).rejects.toThrow("PAT proof");
  });

  it.each(["token", "membership"])(
    "reports outage %s expiry separately from restored integrity but refuses live use",
    async (kind) => {
      const { db } = first;
      const start = Date.parse(verifiedAt);
      const expiry = start + 10 * 60_000;
      const deadline = new Date(expiry).toISOString();
      const { manifest, proof, stored } =
        kind === "token"
          ? await populated(deadline)
          : await populated(null, {
              origin: "https://gitlab.example",
              membershipExpiresAt: deadline,
            });
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      try {
        const report = await offlineBackfill(db, manifest, dry);
        expect(report.expiredPatProjects).toEqual([]);
        const apply = { mode: "apply", baseline: report.baseline, cutoverReady: true } as const;
        const restore = { ...dry, baseline: report.baseline };
        clock.mockReturnValue(expiry);
        expect(await offlineBackfill(db, manifest, restore)).toEqual({
          ...report,
          expiredPatProjects: ["one"],
        });
        await expect(
          offlineBackfill(db, manifest, { ...restore, baseline: "invalid" }),
        ).rejects.toThrow("baseline");
        await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("PAT expired");
        await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("PAT expired");
        expect(await db.select().from(projectGitRemotes)).toEqual([]);
        clock.mockReturnValue(start);
        await offlineBackfill(db, manifest, apply);
        const { gitProvider, origin, forgeRepoId } = proof.current;
        const candidate = { ...owner, provider: gitProvider, origin, forgeRepoId };
        expect(await readEligibleAccountPats(db, candidate)).toMatchObject([
          {
            secretId: stored.secret.id,
            secretUpdatedAt: stored.stamp,
            expiresAt: deadline,
            coverage: kind === "membership" ? { membershipExpiresAt: deadline } : { forgeRepoId },
          },
        ]);
        expect(await readEligibleAccountPats(db, { ...candidate, projectId: "two" })).toEqual([]);
        expect(
          await offlineBackfill(db, manifest, { mode: "verify", baseline: report.baseline }),
        ).toEqual(report);
        clock.mockReturnValue(expiry);
        await expect(
          offlineBackfill(db, manifest, { mode: "verify", baseline: report.baseline }),
        ).rejects.toThrow("PAT expired");
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("blocks scheduled Forge resends and binds settled dedupe evidence to restore and retry", async () => {
    const { db } = first;
    const { manifest } = await populated();
    await first.query("update projects set branch_name_template='custom/{slug}' where id='one'");
    await first.query(`insert into integration_inbox(account_id,provider,connection_key,occurrence_id,payload_hash,
       event_class,event_type,actor,envelope,payload,access_target,received_at)
       select 'account','github','pat:one',occurrence,repeat('a',64),'fresh','issue_comment',
       '{}','{}','{"body":"private-comment"}','{}',now() from (values ('original'),('duplicate')) t(occurrence)`);
    await first.query(`insert into integration_inbox_deliveries(inbox_id,account_id,status)
       select id,account_id,'settled' from integration_inbox`);
    await first.query(`insert into integration_outbox(account_id,project_id,subject_kind,delivery_id,destination,op,payload,
       idempotency_key,status,resolution,resend_count,due_at)
       select 'account','one','pre_task',d.id,'{"provider":"github"}','post','{}','send','pending','resent',1,now()
       from integration_inbox_deliveries d join integration_inbox i on i.id=d.inbox_id where i.occurrence_id='original'`);
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("unresolved forge send");
    await first.query(
      "update integration_outbox set status='unconfirmed',resolution='dismissed',due_at=null",
    );
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("unresolved forge send");
    await first.query("update integration_outbox set resolved_at=now()");
    await first.query(`insert into webhook_deliveries(id,scope,project_id,delivery_id,body_sha256,event,status,completed_at)
       values ('receipt','project','one','original',repeat('a',64),'issue_comment','done',now())`);
    const report = await offlineBackfill(db, manifest, dry);
    expect(JSON.stringify(report)).not.toContain("private-comment");
    const restore = { ...dry, baseline: report.baseline };
    const apply = { mode: "apply", cutoverReady: true, baseline: report.baseline } as const;
    await first.query(
      "update integration_inbox set payload=payload where occurrence_id='original'",
    );
    expect(await offlineBackfill(db, manifest, restore)).toEqual(report);
    await first.query("update webhook_deliveries set delivery_id='other'");
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await first.query("update webhook_deliveries set delivery_id='original'");
    await first.query("update projects set branch_name_template=null where id='one'");
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    await first.query("update projects set branch_name_template='custom/{slug}' where id='one'");
    await first.query("update project_webhook_registrations set webhook_id='18'");
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await first.query("update project_webhook_registrations set webhook_id='17'");
    await first.query(
      "create temporary table saved_occurrence as select * from integration_inbox where occurrence_id='duplicate'",
    );
    await first.query(
      "create temporary table saved_delivery as select * from integration_inbox_deliveries where inbox_id in (select id from saved_occurrence)",
    );
    await first.query("delete from integration_inbox where occurrence_id='duplicate'");
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await first.query("insert into integration_inbox select * from saved_occurrence");
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await first.query("insert into integration_inbox_deliveries select * from saved_delivery");
    expect(await offlineBackfill(db, manifest, restore)).toEqual(report);
    await expect(
      offlineBackfill(db, manifest, {
        ...apply,
        onCommit() {
          throw new Error("interrupted");
        },
      }),
    ).rejects.toThrow("interrupted");
    await first.query("delete from integration_inbox where occurrence_id='duplicate'");
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    await expect(
      offlineBackfill(db, manifest, { mode: "verify", baseline: report.baseline }),
    ).rejects.toThrow("baseline");
  });

  it("requires installation and downstream hook reconciliation even with a done receipt", async () => {
    const { db } = first;
    const { manifest } = await populated();
    await first.query(`insert into webhook_deliveries(id,scope,installation_id,delivery_id,body_sha256,event,status,completed_at)
       values ('receipt','installation','101','delivery',repeat('a',64),'push','done',now())`);
    await first.query(`insert into github_app_installation_reconciles(installation_id,generation,due_at)
       values ('101',1,now())`);
    const blocked = () =>
      expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("installation reconcile");
    await blocked();
    await first.query("update github_app_installation_reconciles set due_at=null");
    await blocked();
    await first.query(
      "update github_app_installation_reconciles set reconciled_generation=1,due_at=now()",
    );
    await blocked();
    await first.query(
      "update github_app_installation_reconciles set due_at=null,claim_token='claim',claim_until=now()",
    );
    await blocked();
    await first.query(
      "update github_app_installation_reconciles set claim_token=null,claim_until=null,retry_gave_up_at=now()",
    );
    await blocked();
    await first.query("update github_app_installation_reconciles set retry_gave_up_at=null");
    await first.query(`insert into integration_change_events(account_id,integration_id,provider,kind,lifecycle_revision)
       values ('account','app','github_app','synced',1),('account','bot','gitlab_bot','removed',2)`);
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("hook eligibility change");
    await first.query(
      "update integration_change_events set consumed_at=now() where provider='github_app'",
    );
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("hook eligibility change");
    await first.query(
      "update integration_change_events set consumed_at=now() where provider='gitlab_bot'",
    );
    const { baseline } = await offlineBackfill(db, manifest, dry);
    await offlineBackfill(db, manifest, { mode: "apply", baseline, cutoverReady: true });
    await first.query("update github_app_installation_reconciles set generation=2");
    await expect(offlineBackfill(db, manifest, { mode: "verify", baseline })).rejects.toThrow(
      "installation reconcile",
    );
  });

  it("binds unchanged GitLab bot slots and GitHub App settings without exposing them", async () => {
    const { db } = first;
    const { proof } = await populated();
    const gitlab = {
      gitProvider: "gitlab" as const,
      repoUrl: "https://gitlab.example/team/app",
      forgeRepoId: "77",
    };
    await db
      .update(projects)
      .set({ ...gitlab, defaultBranch: "main" })
      .where(eq(projects.id, "two"));
    await seedGitlabBot(db, {
      accountId: owner.accountId,
      memberships: [{ kind: "group", path: "team", accessLevel: 30 }],
      grants: ["two"],
    });
    const current = {
      ...gitlab,
      origin: "https://gitlab.example",
      webhookId: null,
      verifiedAt,
      pat: null,
    };
    const manifest = {
      snapshotId: "backup",
      snapshotAt: verifiedAt,
      projects: [proof, { ...empty, current }],
    };
    await first.query(`insert into instance_settings(key,value) values ('github_app',
      '{"clientSecretCiphertext":"as1.client","privateKeyCiphertext":"as1.private"}')`);
    const report = await offlineBackfill(db, manifest, dry);
    const restore = { ...dry, baseline: report.baseline };
    const apply = { mode: "apply", baseline: report.baseline, cutoverReady: true } as const;
    const [bot] = await db
      .select()
      .from(secrets)
      .where(eq(secrets.name, SECRET_NAMES.gitlabBotToken));
    if (!bot) throw new Error("Missing bot slot");
    expect(JSON.stringify(report)).not.toContain(bot.ciphertext);
    expect(JSON.stringify(report)).not.toContain("as1.private");
    await first.query(
      "update instance_settings set value=value || jsonb_build_object('privateKeyCiphertext','as1.changed') where key='github_app'",
    );
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await first.query(
      "update instance_settings set value=value || jsonb_build_object('privateKeyCiphertext','as1.private') where key='github_app'",
    );
    expect(await offlineBackfill(db, manifest, restore)).toEqual(report);
    await first.query(
      "create temporary table saved_bot as select * from secrets where name='gitlab_bot_token'",
    );
    await db.delete(secrets).where(eq(secrets.id, bot.id));
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    await first.query("insert into secrets select * from saved_bot");
    await offlineBackfill(db, manifest, restore);
    await offlineBackfill(db, manifest, apply);
    await db.delete(secrets).where(eq(secrets.id, bot.id));
    await expect(
      offlineBackfill(db, manifest, { mode: "verify", baseline: report.baseline }),
    ).rejects.toThrow("baseline");
  });

  it("requires settled CI demand, not a cleared stall clock", async () => {
    const { manifest } = await populated();
    await first.query(`insert into forge_ci_head_states(account_id,provider,host,forge_repo_id,head_sha,authority,project_ids,inventory_status,covered_demand_revision,pending_since)
      values('account','github','github.com','42',repeat('a',40),'{}','{one}','pending',1,now())`);
    await expect(offlineBackfill(first.db, manifest, dry)).rejects.toThrow("forge CI");
    await first.query(
      "update forge_ci_head_states set last_outcome='passed',inventory_status='passed',terminal_demand=true",
    );
    await expect(offlineBackfill(first.db, manifest, dry)).rejects.toThrow("forge CI");
    await first.query("update forge_ci_head_states set terminal_demand=false");
    const { baseline } = await offlineBackfill(first.db, manifest, dry);
    await first.query(
      `update forge_ci_head_states set candidate_authorities='[{"secretId":"another"}]'`,
    );
    await expect(offlineBackfill(first.db, manifest, { ...dry, baseline })).rejects.toThrow(
      "baseline",
    );
  });

  it("blocks old cleanup, stale or read-only PAT proof, cross-account changes and invalid clone roots", async () => {
    const { db } = first;
    const { manifest, proof } = await populated();
    const pat = proof.current.pat;
    const stale = "2025-01-02T00:00:00.000Z";
    await expect(offlineBackfill(db, { ...manifest, snapshotAt: stale }, dry)).rejects.toThrow(
      "stale",
    );
    await expect(
      offlineBackfill(
        db,
        {
          ...manifest,
          projects: [{ ...proof, current: { ...proof.current, verifiedAt: stale } }, empty],
        },
        dry,
      ),
    ).rejects.toThrow("outside snapshot");
    for (const diff of [
      { tokenWrite: false },
      { tokenRepository: false },
      { principalPush: false },
      { updatedAt: "2025-01-01T01:02:03.123457Z" },
      { sealedDigest: "0".repeat(64) },
      { secretId: "another" },
    ]) {
      await expect(
        offlineBackfill(
          db,
          {
            ...manifest,
            projects: [
              { ...proof, current: { ...proof.current, pat: { ...pat, ...diff } } },
              empty,
            ],
          },
          dry,
        ),
      ).rejects.toThrow();
    }
    await db.update(secrets).set({ accountId: "other" });
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("account");
    await db.update(secrets).set({ accountId: owner.accountId });
    await db.update(projectWebhookRegistrations).set({ state: "ready" });
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("hook registration");
    await db.update(projectWebhookRegistrations).set({ state: "retired" });
    await db.insert(projectHookCleanups).values({
      ...owner,
      id: "cleanup",
      provider: "github",
      repoUrl: other.repoUrl,
      hookId: "12",
    });
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("hook cleanup");
    await db.update(projectHookCleanups).set({ completedAt: new Date(), outcome: "deleted" });
    await first.query(
      "insert into pr_reconciles(id,project_id,repo_id,pr_number,generation) values ('pr','one','43',1,1)",
    );
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("PR reconcile");
    await first.query("update pr_reconciles set reconciled_generation=generation");
    for (const repoUrl of [...invalidUrls, "https://gitlab.example/team/repo/issues/123"]) {
      await db.update(projects).set({ repoUrl }).where(eq(projects.id, "one"));
      await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("project identity mismatch");
    }
    expect(await db.select().from(accountIntegrations)).toEqual([]);
    expect(await db.select().from(projectGitRemotes)).toEqual([]);
  });

  async function prTask(projectRoot: typeof root) {
    const { db } = first;
    const fixture = await seedProjectFixture(first);
    const { accountId, projectId } = fixture;
    await db
      .update(projects)
      .set({
        repoUrl: projectRoot.repoUrl,
        gitProvider: projectRoot.gitProvider,
        forgeRepoId: projectRoot.forgeRepoId,
        defaultBranch: "main",
      })
      .where(eq(projects.id, projectId));
    const taskId = await insertTaskWithBaselineState(first, fixture, { number: 1 });
    await db
      .update(tasks)
      .set({
        codeTarget: {
          kind: "trigger_pr_head",
          repository: {
            provider: secondRoot.gitProvider,
            repoUrl: secondRoot.repoUrl,
            forgeRepoId: secondRoot.forgeRepoId,
          },
          branch: "feature/foo",
          baseBranch: "main",
          initialHeadSha: fullGitShaSchema.parse("a".repeat(40)),
        },
      })
      .where(eq(tasks.id, taskId));
    const current = { ...projectRoot, webhookId: null, verifiedAt, pat: null };
    const code = [{ ...secondRoot, taskId, defaultBranch: "main", settled: true }];
    const manifest = {
      snapshotId: "backup",
      snapshotAt: verifiedAt,
      projects: [{ ...empty, projectId: "one" }, empty, { accountId, projectId, current, code }],
    };
    return { taskId, manifest };
  }

  async function archivedPr(projectRoot: typeof root) {
    const { db } = first;
    const { taskId, manifest } = await prTask(projectRoot);
    await db
      .update(tasks)
      .set({ codeTargetPushRefusedAt: new Date(verifiedAt) })
      .where(eq(tasks.id, taskId));
    const cancel = async (recovery: boolean) => {
      const previousLifecycleEventId = await loadBaselineLifecycleEvent(first, taskId);
      await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId,
          previousLifecycleEventId,
          source: "user",
          dedupeKey: `cancel:${previousLifecycleEventId}`,
          payload: {
            type: "TaskCancelled",
            cycle: 1,
            cause: "user",
            ...(recovery ? { codeTargetRecoveryReopen: true as const } : {}),
          },
        }),
      );
    };
    await cancel(true);
    const recovery = await readCodeTargetRecoveryClosedOwner(db, taskId);
    if (!recovery) throw new Error("Missing recovery cancellation");
    return { taskId, manifest, cancel, recovery };
  }

  it("binds the successful PR close even when an obsolete event advances the cursor", async () => {
    const { db } = first;
    const { taskId, manifest } = await prTask(secondRoot);
    const previousLifecycleEventId = await loadBaselineLifecycleEvent(first, taskId);
    const closeTime = "2026-01-02T00:00:00.001Z";
    const mergeTime = "2026-01-02T00:00:00.002Z";
    const cancelled = await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId,
        previousLifecycleEventId,
        dedupeKey: "pr-close",
        source: "system",
        payload: {
          type: "TaskCancelled",
          cycle: 1,
          cause: "pr_closed",
          providerOccurredAt: closeTime,
        },
      }),
    );
    expect(cancelled.applied).toBe(true);
    const completed = await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId,
        previousLifecycleEventId: cancelled.event.id,
        dedupeKey: "pr-merge",
        source: "system",
        payload: {
          type: "TaskCompleted",
          cycle: 1,
          cause: "pr_merged",
          providerOccurredAt: mergeTime,
        },
      }),
    );
    expect(completed.applied).toBe(true);
    const obsolete = await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId,
        previousLifecycleEventId: completed.event.id,
        dedupeKey: "obsolete",
        source: "system",
        payload: { type: "TaskFailed", cycle: 1, cause: "agent_exit" },
      }),
    );
    expect(obsolete.applied).toBe(false);
    expect(await loadBaselineLifecycleEvent(first, taskId)).toBe(obsolete.event.id);

    const report = await offlineBackfill(db, manifest, dry);
    const restore = { ...dry, baseline: report.baseline };
    const apply = { mode: "apply", baseline: report.baseline, cutoverReady: true } as const;
    const verify = { mode: "verify", baseline: report.baseline } as const;
    const shiftCompletion = (milliseconds: number) =>
      first.query(
        "update events set created_at=created_at + $1 * interval '1 millisecond' where id=$2",
        [milliseconds, completed.event.id],
      );
    const setMergeTime = (time: string) =>
      first.query(
        "update events set payload=jsonb_set(payload,'{providerOccurredAt}',to_jsonb($1::text)) where id=$2",
        [time, completed.event.id],
      );
    const terminalId = async () =>
      (await loadTaskLifecycleReplay(db, taskId)).state.terminalOwner?.eventId;
    expect(await terminalId()).toBe(completed.event.id);
    // A provider tie leaves the cancellation in force despite the projected success.
    await setMergeTime(closeTime);
    expect(await terminalId()).toBe(cancelled.event.id);
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    await setMergeTime(mergeTime);

    await shiftCompletion(1);
    expect(await terminalId()).toBe(completed.event.id);
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    await shiftCompletion(-1);
    expect(await offlineBackfill(db, manifest, restore)).toEqual(report);
    expect(await offlineBackfill(db, manifest, apply)).toEqual(report);
    expect(await offlineBackfill(db, manifest, verify)).toEqual(report);
    await setMergeTime(closeTime);
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("baseline");
    await setMergeTime(mergeTime);
    await shiftCompletion(1);
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("baseline");
  });

  it("binds the applied recovery cancellation even when the PR stays attached", async () => {
    const { db } = first;
    const { taskId, manifest, recovery } = await archivedPr(secondRoot);
    const report = await offlineBackfill(db, manifest, dry);
    const restore = { ...dry, baseline: report.baseline };
    const apply = { mode: "apply", baseline: report.baseline, cutoverReady: true } as const;
    const shiftClosure = (milliseconds: number) =>
      first.query(
        "update task_states set phase_changed_at=phase_changed_at + $1 * interval '1 millisecond' where task_id=$2",
        [milliseconds, taskId],
      );
    await shiftClosure(1);
    expect(await readCodeTargetRecoveryClosedOwner(db, taskId)).toEqual(recovery);
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    await shiftClosure(-1);
    expect(await offlineBackfill(db, manifest, restore)).toEqual(report);
    const loseRecovery = () =>
      first.query("update events set payload=payload-'codeTargetRecoveryReopen' where id=$1", [
        recovery.closedEventId,
      ]);
    await loseRecovery();
    expect(await readCodeTargetRecoveryClosedOwner(db, taskId)).toBeNull();
    await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    expect(await db.select().from(projectGitRemotes)).toEqual([]);
    await first.query(
      `update events set payload=payload || '{"codeTargetRecoveryReopen":true}'::jsonb where id=$1`,
      [recovery.closedEventId],
    );
    expect(await offlineBackfill(db, manifest, restore)).toEqual(report);
    expect(await offlineBackfill(db, manifest, apply)).toEqual(report);
    expect(await readCodeTargetRecoveryClosedOwner(db, taskId)).toEqual(recovery);
    const verify = { mode: "verify", baseline: report.baseline } as const;
    await shiftClosure(1);
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("baseline");
    await shiftClosure(-1);
    expect(await offlineBackfill(db, manifest, verify)).toEqual(report);
    await loseRecovery();
    await expect(offlineBackfill(db, manifest, verify)).rejects.toThrow("baseline");
  });

  it("blocks retirement only while the applied PR cancellation authorizes recovery", async () => {
    const { db } = first;
    const { taskId, manifest, cancel } = await archivedPr(root);
    await db
      .update(tasks)
      .set(withTaskExecutionPolicy({ deliveryCode: "not_required" }))
      .where(eq(tasks.id, taskId));
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("reopenable PR recovery");
    expect(await db.select().from(projectGitRemotes)).toEqual([]);
    await cancel(false);
    expect(await readCodeTargetRecoveryClosedOwner(db, taskId)).toBeNull();
    await expect(offlineBackfill(db, manifest, dry)).resolves.toMatchObject({
      pins: 1,
      remotes: 2,
    });
  });

  it("pins proven PR-head Other but not scratch, keeps branches distinct and retires only settled history", async () => {
    const { db } = first;
    await db
      .update(projects)
      .set({
        repoUrl: root.repoUrl,
        gitProvider: root.gitProvider,
        forgeRepoId: "42",
        defaultBranch: "trunk",
      })
      .where(eq(projects.id, "one"));
    const fixture = { ...owner, userId: "member", roleId: "role", workflowId: "workflow" };
    await first.query(
      "insert into users(id,name,email) values ('member','member','owner@example.org')",
    );
    await first.query(
      "insert into roles(id,project_id,name,description,system_prompt,agent) values ('role','one','role','','','{}')",
    );
    await first.query(
      "insert into workflows(id,project_id,name,coordinator_role_id) values ('workflow','one','workflow','role')",
    );
    const live = await insertTaskWithBaselineState(first, fixture, { number: 1 });
    const past = await insertTaskWithBaselineState(first, fixture, { number: 2 });
    const scratch = await insertTaskWithBaselineState(first, fixture, { number: 3 });
    await db
      .update(tasks)
      .set(withTaskExecutionPolicy({ deliveryCode: "not_required" }))
      .where(eq(tasks.id, scratch));
    await db
      .update(tasks)
      .set(withTaskExecutionPolicy({ deliveryCode: "not_required" }))
      .where(eq(tasks.id, live));
    const target = {
      kind: "trigger_pr_head",
      repository: {
        repoUrl: "https://github.com/Team/Repo",
        forgeRepoId: "42",
        provider: "github",
      },
      branch: "feature/foo",
      baseBranch: "main",
      initialHeadSha: "a".repeat(40),
    };
    await first.query(
      "update tasks set code_target=$1::jsonb, base_branch='override' where id=$2",
      [JSON.stringify(target), live],
    );
    const agent = {
      roleId: "role",
      state: "idle" as const,
      agentConfig: { type: "claude" as const, model: "sonnet" },
      worktreePath: "",
      branchName: "local",
      wireName: "worker",
    };
    const snap = {
      kind: "git" as const,
      projectId: "one",
      repoUrl: root.repoUrl,
      gitProvider: root.gitProvider,
      readOnly: false,
      defaultBranch: "old-default",
    };
    await db.insert(agents).values([
      { ...agent, taskId: live, executionRepo: snap },
      {
        ...agent,
        taskId: scratch,
        executionRepo: { ...snap, projectId: "two", readOnly: true, repoUrl: other.repoUrl },
      },
    ]);
    const current = { ...root, webhookId: null, verifiedAt, pat: null };
    const code = [
      { ...root, taskId: live, defaultBranch: "old-default", settled: false },
      { ...secondRoot, taskId: past, defaultBranch: "historical-default", settled: true },
    ];
    const manifest = {
      snapshotId: "backup",
      snapshotAt: verifiedAt,
      projects: [{ ...owner, current, code }, empty],
    };
    await expect(
      offlineBackfill(
        db,
        {
          ...manifest,
          projects: [
            { ...owner, current: { ...current, verifiedAt: "2025-01-02T00:00:00.000Z" }, code },
            empty,
          ],
        },
        dry,
      ),
    ).rejects.toThrow("outside snapshot");
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("unsettled");
    await first.query(
      "update task_states set phase='closed', outcome='success',closure_cause='user',finished_at=now() where task_id=$1",
      [past],
    );
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("reopenable");
    await first.query("update task_states set outcome='abandoned' where task_id=$1", [past]);
    const effect = await insertPendingEffect(first, {
      taskId: past,
      lifecycleEventId: await loadBaselineLifecycleEvent(first, past),
      kind: "runtime_wake",
      target: "worker",
    });
    await first.query("update task_effects set state='dead' where id=$1", [effect]);
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("unsettled");
    await first.query(
      "update task_effects set last_error='Task paused by user.',ambiguous_at=now() where id=$1",
      [effect],
    );
    await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("unsettled");
    await first.query("update task_effects set ambiguous_at=null where id=$1", [effect]);
    const withoutTargetProof = {
      ...owner,
      current,
      code: code.filter((item) => item.taskId !== live),
    };
    await expect(
      offlineBackfill(db, { ...manifest, projects: [withoutTargetProof, empty] }, dry),
    ).rejects.toThrow("missing or unexpected task proof");
    const conflicting = code.map((item) =>
      item.taskId === live ? { ...item, forgeRepoId: "99" } : item,
    );
    await expect(
      offlineBackfill(
        db,
        { ...manifest, projects: [{ ...owner, current, code: conflicting }, empty] },
        dry,
      ),
    ).rejects.toThrow("code target mismatch");
    const reused = structuredClone(manifest);
    for (const p of reused.projects)
      for (const item of p.code) if (item.taskId === past) item.repoUrl = root.repoUrl;
    await expect(offlineBackfill(db, reused, dry)).rejects.toThrow("reused");
    for (const diff of [{ projectId: "two" }, { repoUrl: other.repoUrl }]) {
      await db
        .update(agents)
        .set({ executionRepo: { ...snap, ...diff } })
        .where(eq(agents.taskId, live));
      await expect(offlineBackfill(db, manifest, dry)).rejects.toThrow("writable execution");
    }
    await db.update(agents).set({ executionRepo: snap }).where(eq(agents.taskId, live));
    const lease = {
      codeTargetRemoteHeadSha: "b".repeat(40),
      codeTargetAdoptFromSha: null,
      codeTargetPushRefusedAt: null,
      codeTargetEpoch: 2,
    };
    await db.update(tasks).set(lease).where(eq(tasks.id, live));
    const report = await offlineBackfill(db, manifest, dry);
    expect(report).toMatchObject({ projects: 2, remotes: 2, pats: 0, tasks: 3, pins: 2 });
    const restore = { ...dry, baseline: report.baseline };
    for (const drift of [
      { codeTargetRemoteHeadSha: null },
      { codeTargetAdoptFromSha: target.initialHeadSha },
      { codeTargetPushRefusedAt: new Date(verifiedAt) },
      { codeTargetEpoch: 3 },
    ]) {
      await db
        .update(tasks)
        .set({ ...lease, ...drift })
        .where(eq(tasks.id, live));
      await expect(offlineBackfill(db, manifest, restore)).rejects.toThrow("baseline");
    }
    await db.update(tasks).set(lease).where(eq(tasks.id, live));
    expect(await offlineBackfill(db, manifest, restore)).toEqual(report);
    await db.update(tasks).set({ baseBranch: "drift" }).where(eq(tasks.id, live));
    const apply = { mode: "apply", baseline: report.baseline, cutoverReady: true } as const;
    await expect(offlineBackfill(db, manifest, apply)).rejects.toThrow("baseline");
    await db.update(tasks).set({ baseBranch: "override" }).where(eq(tasks.id, live));
    const before = await db.select().from(tasks).orderBy(tasks.id);
    await offlineBackfill(db, manifest, apply);
    const origin = await originalWebhookRemote(db, owner);
    const [historical] = await db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.state, "retired"));
    expect(historical).toMatchObject({
      isDefault: false,
      defaultBranch: "historical-default",
      repoUrl: other.repoUrl,
    });
    expect(origin).toMatchObject({ defaultBranch: "trunk", isDefault: true });
    expect(await db.select().from(tasks).orderBy(tasks.id)).toEqual(
      before.map((row) => ({
        ...row,
        remoteId: row.id === live ? origin?.id : row.id === past ? historical?.id : null,
      })),
    );
    expect(await originalWebhookRemote(db, empty)).toBeNull();
    await db.update(tasks).set({ codeTargetRemoteHeadSha: null }).where(eq(tasks.id, live));
    await expect(
      offlineBackfill(db, manifest, { mode: "verify", baseline: report.baseline }),
    ).rejects.toThrow("baseline");
  });
});
