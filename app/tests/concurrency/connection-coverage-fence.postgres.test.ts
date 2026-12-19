import {
  authorityForRuntime,
  isRuntimeConnected,
  runtimeHasCapability,
} from "@/server/runtime/connection";
import { forgeCiHeadStates } from "@/server/db/schema";
import { ingestAndDrainForgeFacts, seedForgeTaskContinuation } from "../helpers/forge-routing";
import { freezeForgeConnection } from "@/server/integrations/forge/authority";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import { integrationInboxDeliveries } from "@/server/db/schema";
import { nowaitProbe } from "../helpers/postgres-lock-probes";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import { and, eq, ne, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setTestDb } from "@/server/db/client";
import {
  accountIntegrations,
  agents,
  artifacts,
  credentialAccounts,
  prReconciles,
  projects,
  projectWebhookRegistrations,
  projectHookCleanups,
  taskEffects,
  taskStates,
  providerEventReceipts,
} from "@/server/db/schema";
import { projectRepoSelection } from "@/server/engine/repo";
import { driveGitPush, insertGitPushRequest } from "@/server/engine/git-push-requests";
import { CONNECTION_CHANGED_MESSAGE } from "@/server/git/connection";
import { createGitProviderForProject } from "@/server/git/provider";
import { seedProjectGitToken } from "../helpers/secrets";
import {
  beginWebhookUpdate,
  claimWebhookRegistration,
  cleanupRegistrationFence,
  settleWebhookUpdate,
} from "@/server/git/webhook-registration";
import { GitProviderError, WebhookRegistrationChangedError } from "@/server/git/errors";
import { repointProjectRepository, setupProjectWebhook } from "@/server/git/webhook-setup";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { providerOpResultSchemas, RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import {
  coverRepository,
  installFakeCoverage,
  seedFakeIntegration,
  uninstallFakeCoverage,
} from "../helpers/fake-coverage";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import {
  assertSessionConnectionFree,
  barrier,
  createPostgresTestEnv,
  gateBeforeCommit,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

import { encryptAppSecret } from "@/server/app-secrets";
import { syncInstallation } from "@/server/git/github-app/installation-sync";
import {
  armProjectHookReconcile,
  consumeGithubAppCutovers,
  createProjectHookCleanupJob,
  createProjectHookReconcileJob,
} from "@/server/git/github-app/project-cutover";
import { createFakeGithubApp, stubFakeGithubAppEnv } from "../helpers/fake-github-app";
import { createFakeGithubProvider } from "../helpers/fake-github-provider";

import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import { createPrReconcileJob } from "@/server/scheduler/due-work-jobs";
import { forgeDueAdmission } from "@/server/git/forge-retry";
import { externalFailureReport, recordExternalFailure } from "@/server/external-failure";
import {
  claimWebhookDelivery,
  failWebhookDelivery,
  finishWebhookDelivery,
} from "@/server/git/webhook-deliveries";
import {
  ingestProjectWebhook,
  recordFailedProjectWebhook,
  type ProjectWebhookIngestInput,
} from "@/server/git/webhook-ingest";
import { advanceWebhookEffectStage } from "@/server/task-state/effects/webhook-stages";
import { githubWebhookPayload } from "../helpers/fake-forge-webhooks";

// Cyclic consumers must share the same runtime connection spies.
vi.mock("@/server/runtime/connection", { spy: true });
beforeEach(() => {
  vi.mocked(authorityForRuntime).mockImplementation((runtimeId) => ({
    runtimeId,
    connectionId: `test:${runtimeId}`,
    activeConnectionSeq: 1,
    assertHeld: () => Promise.resolve(),
    runFenced: (db, mutate) => db.transaction(mutate),
  }));
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeHasCapability).mockReturnValue(false);
});
vi.mock("@/server/runtime/commands", async (original) => {
  const actual = await original<typeof import("@/server/runtime/commands")>();
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock() };
});

const REPO = "https://github.com/o/r";
const OTHER_ORIGIN_REPO = "https://gitlab.com/o/r";

/**
 * A credential issued under an App or bot grant carries the integration's
 * revisions. Every dispatch path re-reads them FOR SHARE first in its send
 * transaction, before any project lock, so a revocation (integration FOR
 * UPDATE plus a revision bump) either lands before the send and refuses it, or
 * waits for it; and a coverage writer (integration, then project) never
 * deadlocks against a dispatch.
 */
describePostgres("connection coverage fence", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let holder: PostgresSession;
  let projectHolder: PostgresSession;
  let sent: string[];

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "connection_coverage", schema: { kind: "app" } });
    seed = await env.session("fixture");
    first = await env.session("dispatcher");
    second = await env.session("revocation writer");
    holder = await env.session("integration holder");
    projectHolder = await env.session("project holder");
    setTestDb(seed.db);
    await installFakeCoverage(seed.db);
    sent = [];
    vi.mocked(sendRuntimeCommand).mockReset();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      await runSendBoundary(args, () => {
        sent.push(command.type);
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "test",
        accepted: true,
        result:
          command.type === "ProviderOp"
            ? providerOpResultSchemas.checkBranch.parse({ ok: true, value: { exists: true } })
            : command.type === "GitPush"
              ? { pushId: command.pushId, started: true }
              : undefined,
      };
    });
  }, 120_000);

  afterEach(async () => {
    uninstallFakeCoverage();
    setTestDb(null);
    await holder.query("ROLLBACK");
    await projectHolder.query("ROLLBACK");
    await env.destroy();
  });

  /** A code project covered by the fake App, with a connected account runtime. */
  async function fixture() {
    const s = await scaffoldTask(seed.db, { withWorker: false, coordinatorState: "idle" });
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: s.accountId,
    });
    await connectTestRuntime(seed.db, runtimeId);
    await seed.db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
    const integrationId = await seedFakeIntegration(seed.db, { accountId: s.accountId });
    const { forgeRepoId } = await coverRepository(seed.db, {
      integrationId,
      accountId: s.accountId,
      repoUrl: REPO,
      forgeRepoId: "7",
    });
    await seed.db.update(projects).set({ forgeRepoId }).where(eq(projects.id, s.projectId));
    return { ...s, runtimeId, integrationId };
  }

  async function project(projectId: string) {
    const [row] = await seed.db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, projectId));
    if (!row) throw new Error("project missing");
    return row;
  }

  async function pushRow(f: Awaited<ReturnType<typeof fixture>>) {
    const pushId = ulid();
    const row = await project(f.projectId);
    await seed.db.transaction((tx) =>
      insertGitPushRequest(tx, {
        pushId,
        origin: "auto",
        taskId: f.taskId,
        project: row,
        coordinator: { id: f.coordinator.id, branchName: "b1" },
        runtimeId: f.runtimeId,
        ownerEffectId: null,
      }),
    );
    return pushId;
  }

  async function gitlabHookFixture() {
    const s = await scaffoldTask(seed.db, { withWorker: false, coordinatorState: "idle" });
    await seed.db
      .update(projects)
      .set({
        repoUrl: "https://gitlab.test/team/repo",
        gitProvider: "gitlab",
        forgeRepoId: "7",
        webhookId: null,
        webhookSecret: null,
      })
      .where(eq(projects.id, s.projectId));
    await seedProjectGitToken(seed.db, { accountId: s.accountId, projectId: s.projectId });
    const runtime = await createTestRuntime(seed.db, {
      accountId: s.accountId,
    });
    await connectTestRuntime(seed.db, runtime.runtimeId);
    return { ...s, captured: await project(s.projectId) };
  }

  function remoteHooks(holdFirstCreate = false, holdFirstActivation = false) {
    const hooks = new Map<string, { active: boolean; secret: string }>();
    const deleted: string[] = [];
    const created = barrier();
    const release = barrier();
    let nextId = 17;
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      await runSendBoundary(args);
      if (command.type !== "ProviderOp") throw new Error("Expected a provider operation");
      const op = command.op;
      let value: { id: string; signed: boolean; pendingActivation: boolean } | null = null;
      if (op.type === "registerWebhook") {
        const id = String(nextId++);
        hooks.set(id, { active: false, secret: op.signingSecret ?? op.secret });
        value = { id, signed: true, pendingActivation: true };
        if (holdFirstCreate && id === "17") {
          created.release();
          await release.wait;
        }
      } else if (op.type === "updateWebhookEvents") {
        if (!hooks.has(op.webhookId)) throw new Error("Missing owned hook");
        hooks.set(op.webhookId, { active: !op.disabled, secret: op.secret });
        if (holdFirstActivation && op.webhookId === "17" && !op.disabled) {
          created.release();
          await release.wait;
        }
      } else if (op.type === "deleteWebhook") {
        deleted.push(op.webhookId);
        hooks.delete(op.webhookId);
      } else throw new Error("Unexpected provider operation");
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "test",
        accepted: true,
        result: { ok: true, value },
      };
    });
    return {
      hooks,
      deleted,
      created: created.wait,
      release: () => {
        release.release();
      },
    };
  }

  it("preserves A's committed hook when both setup callers captured null", async () => {
    const f = await gitlabHookFixture();
    const remote = remoteHooks();
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
    try {
      await setupProjectWebhook(first.db, f.captured);
      const committed = await project(f.projectId);
      await setupProjectWebhook(second.db, f.captured);
      expect((await project(f.projectId)).webhookId).toBe(committed.webhookId);
      expect([...remote.hooks.keys()]).toEqual(["17"]);
      expect(remote.hooks.get("17")?.active).toBe(true);
      expect(remote.deleted).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("waits for A's publication commit before B reuses the winner", async () => {
    const f = await gitlabHookFixture();
    const remote = remoteHooks();
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
    // Only the publication transaction returns the project write.
    const gate = gateBeforeCommit(first, [], "written");
    const a = setupProjectWebhook(gate.db, f.captured);
    let b: typeof a | undefined;
    try {
      expect(
        await Promise.race([gate.entered.then(() => "parked"), a.then(() => "committed")]),
      ).toBe("parked");
      expect((await project(f.projectId)).webhookId).toBeNull();
      b = setupProjectWebhook(second.db, f.captured);
      expect(await env.waitUntilBlocked(second, { operation: b })).toContain(first.pid);
      gate.release();
      await Promise.all([a, b]);
      expect((await project(f.projectId)).webhookId).toBe("17");
      expect([...remote.hooks.keys()]).toEqual(["17"]);
      expect(remote.deleted).toEqual([]);
      expect(
        await seed.db
          .select()
          .from(projectWebhookRegistrations)
          .where(
            and(
              eq(projectWebhookRegistrations.projectId, f.projectId),
              ne(projectWebhookRegistrations.state, "retired"),
            ),
          ),
      ).toEqual([]);
    } finally {
      gate.release();
      await Promise.allSettled([a, b]);
      vi.unstubAllEnvs();
    }
  });

  it("deletes only B's owned candidate when A commits while B awaits its create ACK", async () => {
    const f = await gitlabHookFixture();
    const remote = remoteHooks(true);
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
    const b = setupProjectWebhook(first.db, f.captured);
    try {
      await Promise.race([remote.created, b]);
      await assertSessionConnectionFree(first);
      expect(
        await seed.db
          .select()
          .from(projectWebhookRegistrations)
          .where(
            and(
              eq(projectWebhookRegistrations.projectId, f.projectId),
              ne(projectWebhookRegistrations.state, "retired"),
            ),
          ),
      ).toEqual([expect.objectContaining({ state: "creating", webhookId: null })]);
      await setupProjectWebhook(second.db, f.captured);
      expect((await project(f.projectId)).webhookId).toBe("18");
      remote.release();
      await b;
      expect([...remote.hooks.keys()]).toEqual(["18"]);
      expect(remote.deleted).toEqual(["17"]);
      expect(remote.hooks.get("18")?.active).toBe(true);
      expect(
        await seed.db
          .select()
          .from(projectWebhookRegistrations)
          .where(
            and(
              eq(projectWebhookRegistrations.projectId, f.projectId),
              ne(projectWebhookRegistrations.state, "retired"),
            ),
          ),
      ).toEqual([]);
    } finally {
      remote.release();
      await b.catch(() => undefined);
      vi.unstubAllEnvs();
    }
  });

  it("preserves A after B loses the final registration CAS", async () => {
    const f = await gitlabHookFixture();
    const remote = remoteHooks(false, true);
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
    const b = setupProjectWebhook(first.db, f.captured);
    try {
      await Promise.race([remote.created, b]);
      await assertSessionConnectionFree(first);
      expect(
        await seed.db
          .select()
          .from(projectWebhookRegistrations)
          .where(
            and(
              eq(projectWebhookRegistrations.projectId, f.projectId),
              ne(projectWebhookRegistrations.state, "retired"),
            ),
          ),
      ).toEqual([expect.objectContaining({ state: "ready", webhookId: "17" })]);
      await setupProjectWebhook(second.db, f.captured);
      const a = await project(f.projectId);
      expect(a.webhookId).toBe("18");
      remote.release();
      await b;
      expect((await project(f.projectId)).webhookSecret).toBe(a.webhookSecret);
      expect((await project(f.projectId)).webhookId).toBe("18");
      expect(remote.deleted).toEqual(["17"]);
      expect([...remote.hooks.keys()]).toEqual(["18"]);
      expect(remote.hooks.get("18")?.active).toBe(true);
      expect(
        await seed.db
          .select()
          .from(projectWebhookRegistrations)
          .where(
            and(
              eq(projectWebhookRegistrations.projectId, f.projectId),
              ne(projectWebhookRegistrations.state, "retired"),
            ),
          ),
      ).toEqual([]);
    } finally {
      remote.release();
      await b.catch(() => undefined);
      vi.unstubAllEnvs();
    }
  });

  it("rechecks the stored hook under the exact-dispatch project lock", async () => {
    const f = await gitlabHookFixture();
    const remote = remoteHooks();
    const attempt = await claimWebhookRegistration(seed.db, f.captured);
    if (attempt.kind !== "create") throw new Error("Expected a new attempt");
    const git = await createGitProviderForProject(first.db, {
      projectId: f.projectId,
      actor: null,
      webhookFence: {
        projectId: f.projectId,
        attemptId: attempt.attemptId,
        expectedWebhookId: null,
      },
    });
    await projectHolder.query("BEGIN");
    await projectHolder.query(
      "UPDATE projects SET webhook_id = 'winner', webhook_secret_ciphertext = $2 WHERE id = $1",
      [
        f.projectId,
        encryptAppSecret(
          { table: "projects", column: "webhook_secret_ciphertext", rowId: f.projectId },
          "winner-secret",
        ),
      ],
    );
    const request = git.createWebhook({
      webhookUrl: "https://unc.test/hook",
      secret: "legacy",
      signingSecret: "whsec_candidate",
      deferActivation: true,
    });
    const rejected = expect(request).rejects.toBeInstanceOf(WebhookRegistrationChangedError);
    expect(await env.waitUntilBlocked(first)).toContain(projectHolder.pid);
    await projectHolder.query("COMMIT");
    await rejected;
    expect(remote.hooks.size).toBe(0);
  });

  it("admits one event upgrade for concurrent callers and does not deadlock a claim purge (audit F19)", async () => {
    const f = await gitlabHookFixture();
    await seed.db
      .update(projects)
      .set({ webhookId: "hook-1", webhookEventsVersion: 0 })
      .where(eq(projects.id, f.projectId));
    const captured = await project(f.projectId);
    await projectHolder.query("BEGIN");
    await projectHolder.query("SELECT 1 FROM projects WHERE id = $1 FOR NO KEY UPDATE", [
      f.projectId,
    ]);
    const a = beginWebhookUpdate(first.db, captured, 4);
    const b = beginWebhookUpdate(second.db, captured, 4);
    await env.waitUntilBlockedBy([first, second], projectHolder);
    // Queued behind both upgrades, so it cannot detach the hook before admission.
    const claim = claimWebhookRegistration(holder.db, captured).then(
      () => "settled",
      (error: Error) => (error instanceof WebhookRegistrationChangedError ? "settled" : error),
    );
    await env.waitUntilBlockedBy([holder], projectHolder);
    await projectHolder.query("COMMIT");
    const fences = await Promise.all([a, b]);
    expect(fences.filter(Boolean)).toHaveLength(1);
    expect(await claim).toBe("settled");
    const live = await seed.db
      .select({ id: projectWebhookRegistrations.id })
      .from(projectWebhookRegistrations)
      .where(
        and(
          eq(projectWebhookRegistrations.projectId, f.projectId),
          eq(projectWebhookRegistrations.purpose, "update"),
          ne(projectWebhookRegistrations.state, "retired"),
        ),
      );
    expect(live).toHaveLength(1);
  });

  it("admits no second upgrade while a confirmed upgrade's settlement waits", async () => {
    const f = await gitlabHookFixture();
    await seed.db
      .update(projects)
      .set({ webhookId: "hook-1", webhookEventsVersion: 0 })
      .where(eq(projects.id, f.projectId));
    const captured = await project(f.projectId);
    const fence = await beginWebhookUpdate(seed.db, captured, 4);
    if (!fence) throw new Error("expected an upgrade fence");
    // A's provider update is confirmed; its settlement waits behind the project lock.
    await projectHolder.query("BEGIN");
    await projectHolder.query("SELECT 1 FROM projects WHERE id = $1 FOR NO KEY UPDATE", [
      f.projectId,
    ]);
    const settled = settleWebhookUpdate(first.db, captured, fence);
    await env.waitUntilBlockedBy([first], projectHolder);
    // B's delivery captured the old version.
    const admissionB = beginWebhookUpdate(second.db, captured, 4);
    await env.waitUntilBlockedBy([first, second], projectHolder);
    await projectHolder.query("COMMIT");
    await settled;
    expect(await admissionB).toBeNull();
    const [after] = await seed.db
      .select({ version: projects.webhookEventsVersion })
      .from(projects)
      .where(eq(projects.id, f.projectId));
    expect(after?.version).toBe(4);
  });

  it("keeps a confirmed upgrade's version when a GitLab detach commits while settlement waits", async () => {
    const f = await gitlabHookFixture();
    await seed.db
      .update(projects)
      .set({ webhookId: "hook-1", webhookEventsVersion: 0 })
      .where(eq(projects.id, f.projectId));
    const captured = await project(f.projectId);
    const fence = await beginWebhookUpdate(seed.db, captured, 4);
    if (!fence) throw new Error("expected an upgrade fence");
    // A replacement claim's detach, still uncommitted.
    await projectHolder.query("BEGIN");
    await projectHolder.query(
      `INSERT INTO project_webhook_registrations
         (id, project_id, repo_url, provider, expected_webhook_id, webhook_id, state)
       VALUES ($2, $1, $3, 'gitlab', 'hook-1', 'hook-1', 'failed')`,
      [f.projectId, ulid(), captured.repoUrl],
    );
    await projectHolder.query(
      "UPDATE projects SET webhook_id = NULL, webhook_replacement_pending_at = now() WHERE id = $1",
      [f.projectId],
    );
    const settled = settleWebhookUpdate(first.db, captured, fence);
    expect(await env.waitUntilBlocked(first)).toContain(projectHolder.pid);
    await projectHolder.query("COMMIT");
    await settled;
    const [after] = await seed.db
      .select({ webhookId: projects.webhookId, version: projects.webhookEventsVersion })
      .from(projects)
      .where(eq(projects.id, f.projectId));
    expect(after).toEqual({ webhookId: null, version: 4 });
  });

  it("refuses to clean a pending id that the project currently points to", async () => {
    const f = await gitlabHookFixture();
    const remote = remoteHooks();
    const attemptId = ulid();
    await seed.db.insert(projectWebhookRegistrations).values({
      id: attemptId,
      projectId: f.projectId,
      repoUrl: f.captured.repoUrl ?? "",
      provider: "gitlab",
      state: "failed",
      webhookId: "17",
    });
    await seed.db.update(projects).set({ webhookId: "17" }).where(eq(projects.id, f.projectId));
    expect(await cleanupRegistrationFence(seed.db, f.projectId, attemptId, "17")).toBeNull();
    const git = await createGitProviderForProject(first.db, {
      projectId: f.projectId,
      actor: null,
      webhookFence: { projectId: f.projectId, attemptId, expectedWebhookId: "17", cleanup: true },
    });
    await expect(git.deleteWebhook("17")).rejects.toBeInstanceOf(WebhookRegistrationChangedError);
    expect(remote.deleted).toEqual([]);
  });

  /** Lock the integration the way coverage writers do, optionally revoking access. */
  async function holdIntegration(integrationId: string, revoke: boolean) {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [
      integrationId,
    ]);
    if (revoke)
      await holder.query(
        "UPDATE account_integrations SET access_revision = access_revision + 1 WHERE id = $1",
        [integrationId],
      );
  }

  async function pushState(pushId: string) {
    const [row] = await env.readCommitted<{ state: string; error: string | null }>(
      "SELECT state, error FROM git_push_requests WHERE id = $1",
      [pushId],
    );
    return row;
  }

  it("refuses a provider operation whose grant is revoked before it dispatches", async () => {
    const f = await fixture();
    const provider = await createGitProviderForProject(first.db, {
      projectId: f.projectId,
      actor: null,
    });
    await holdIntegration(f.integrationId, true);
    const operation = provider.checkBranch("main");
    const refused = expect(operation).rejects.toThrow(CONNECTION_CHANGED_MESSAGE);
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    await holder.query("COMMIT");
    await refused;
    expect(sent).toEqual([]);
  });

  it("fails a push whose grant is revoked before it dispatches", async () => {
    const f = await fixture();
    const pushId = await pushRow(f);
    await holdIntegration(f.integrationId, true);
    const drive = driveGitPush(first.db, pushId, { credential: { kind: "token" } });
    expect(
      await Promise.race([
        env.waitUntilBlocked(first),
        drive.then((row) => {
          throw new Error(`Push finished before its grant lock: ${row?.error}`);
        }),
      ]),
    ).toContain(holder.pid);
    await holder.query("COMMIT");
    await drive;
    expect(sent).toEqual([]);
    expect(await pushState(pushId)).toEqual({ state: "failed", error: CONNECTION_CHANGED_MESSAGE });
  });

  it("a coverage writer and a provider operation or push do not deadlock", async () => {
    const f = await fixture();
    const provider = await createGitProviderForProject(first.db, {
      projectId: f.projectId,
      actor: null,
    });
    await holdIntegration(f.integrationId, false);
    const operation = provider.checkBranch("main");
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    // The writer's second lock: the waiting dispatch holds no project lock yet.
    await holder.query("UPDATE projects SET nudge_on_merge_conflict = true WHERE id = $1", [
      f.projectId,
    ]);
    await holder.query("COMMIT");
    await expect(operation).resolves.toEqual({ exists: true });
    expect(sent).toEqual(["ProviderOp"]);

    const pushId = await pushRow(f);
    await holdIntegration(f.integrationId, false);
    const drive = driveGitPush(first.db, pushId, { credential: { kind: "token" } });
    expect(
      await Promise.race([
        env.waitUntilBlocked(first),
        drive.then((row) => {
          throw new Error(`Push finished before its grant lock: ${row?.error}`);
        }),
      ]),
    ).toContain(holder.pid);
    await holder.query("UPDATE projects SET nudge_on_merge_conflict = false WHERE id = $1", [
      f.projectId,
    ]);
    await holder.query("COMMIT");
    await drive;
    expect(sent).toEqual(["ProviderOp", "GitPush"]);
    expect((await pushState(pushId))?.state).toBe("running");
  });

  async function crossOriginTarget(accountId: string) {
    const integrationId = await seedFakeIntegration(seed.db, { accountId });
    const { forgeRepoId } = await coverRepository(seed.db, {
      integrationId,
      accountId,
      repoUrl: OTHER_ORIGIN_REPO,
      kind: "gitlab_bot",
    });
    return {
      integrationId,
      patch: { repoUrl: OTHER_ORIGIN_REPO, gitProvider: "gitlab" as const, forgeRepoId },
      fence: { integrationId, lifecycleRevision: 0, accessRevision: 0 },
    };
  }

  async function storedPat(projectId: string) {
    return env.readCommitted<{ id: string }>(
      "SELECT id FROM secrets WHERE scope = 'project' AND scope_id = $1",
      [projectId],
    );
  }

  it("a covered cross-origin repoint that loses the race refuses and keeps the PAT", async () => {
    const f = await fixture();
    const target = await crossOriginTarget(f.accountId);
    const snapshot = await project(f.projectId);
    await holdIntegration(target.integrationId, true);
    const repoint = repointProjectRepository(
      first.db,
      snapshot,
      target.patch,
      () => Promise.resolve(),
      undefined,
      null,
      target.fence,
    );
    const refused = expect(repoint).rejects.toThrow(CONNECTION_CHANGED_MESSAGE);
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    await holder.query("COMMIT");
    await refused;
    const [row] = await env.readCommitted<{ repo_url: string }>(
      "SELECT repo_url FROM projects WHERE id = $1",
      [f.projectId],
    );
    expect(row?.repo_url).toBe(REPO);
    expect(await storedPat(f.projectId)).toHaveLength(1);
  });

  it("a covered cross-origin repoint that wins the race commits before the revocation", async () => {
    const f = await fixture();
    const target = await crossOriginTarget(f.accountId);
    const snapshot = await project(f.projectId);
    // Park the repoint after its fence read, on the project row.
    await projectHolder.query("BEGIN");
    await projectHolder.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [f.projectId]);
    const repoint = repointProjectRepository(
      first.db,
      snapshot,
      target.patch,
      () => Promise.resolve(),
      undefined,
      null,
      target.fence,
    );
    expect(await env.waitUntilBlocked(first)).toContain(projectHolder.pid);
    const revocation = second.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT id FROM account_integrations WHERE id = ${target.integrationId} FOR UPDATE`,
      );
      await tx.execute(
        sql`UPDATE account_integrations SET access_revision = access_revision + 1 WHERE id = ${target.integrationId}`,
      );
    });
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    await projectHolder.query("ROLLBACK");
    await expect(repoint).resolves.toBe("ok");
    await revocation;
    const [row] = await env.readCommitted<{ repo_url: string; forge_repo_id: string | null }>(
      "SELECT repo_url, forge_repo_id FROM projects WHERE id = $1",
      [f.projectId],
    );
    expect(row).toEqual({ repo_url: OTHER_ORIGIN_REPO, forge_repo_id: target.patch.forgeRepoId });
    expect(await storedPat(f.projectId)).toEqual([]);
  });

  it("a coverage writer and a repoint do not deadlock", async () => {
    const f = await fixture();
    const target = await crossOriginTarget(f.accountId);
    const snapshot = await project(f.projectId);
    await holdIntegration(target.integrationId, false);
    const repoint = repointProjectRepository(
      first.db,
      snapshot,
      target.patch,
      () => Promise.resolve(),
      undefined,
      null,
      target.fence,
    );
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    await holder.query("UPDATE projects SET nudge_on_merge_conflict = true WHERE id = $1", [
      f.projectId,
    ]);
    await holder.query("COMMIT");
    await expect(repoint).resolves.toBe("ok");
    const [row] = await env.readCommitted<{ repo_url: string }>(
      "SELECT repo_url FROM projects WHERE id = $1",
      [f.projectId],
    );
    expect(row?.repo_url).toBe(OTHER_ORIGIN_REPO);
  });
});

describePostgres("GitHub App project hook ownership", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let holder: PostgresSession;
  let projectId: string;
  let integrationId: string;
  let secret: string;
  let backend: ReturnType<typeof createFakeGithubProvider>;
  const now = new Date("2035-01-01T00:00:00Z");

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "app_hook_cas", schema: { kind: "app" } });
    seed = await env.session("hook fixture");
    first = await env.session("hook worker");
    second = await env.session("hook producer or second worker");
    holder = await env.session("project lock holder");
    setTestDb(seed.db);
    stubFakeGithubAppEnv(vi.stubEnv);
    const f = await scaffoldTask(seed.db, { withWorker: false, coordinatorState: "idle" });
    projectId = f.projectId;
    const github = createFakeGithubApp();
    github.install(42, { login: "o", repos: [{ id: 7, fullName: "o/r" }] });
    const bound = await syncInstallation(seed.db, {
      installationId: 42,
      trigger: "bind",
      bind: { accountId: f.accountId, userId: f.userId },
      github: github.deps,
    });
    if (bound.kind !== "bound") throw new Error("installation bind failed");
    integrationId = bound.integrationId;
    secret = encryptAppSecret(
      {
        table: "projects",
        column: "webhook_secret_ciphertext",
        rowId: projectId,
      },
      "frozen-hook-secret",
    );
    await seed.db
      .update(projects)
      .set({
        webhookId: "legacy-hook",
        webhookSecret: secret,
        webhookEventsVersion: 1,
      })
      .where(eq(projects.id, projectId));
    await consumeGithubAppCutovers(seed.db);
    backend = createFakeGithubProvider({ github, db: seed.db, accountId: f.accountId });
    const repo = backend.seedRepository(7, "o/r");
    repo.hooks.set("legacy-hook", {
      url: "https://unc.test/hook",
      secret: "frozen-hook-secret",
      events: [],
    });
    backend.registerPat("t", [7]);
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: f.accountId,
    });
    await connectTestRuntime(seed.db, runtimeId);
    vi.mocked(sendRuntimeCommand).mockReset();
    vi.mocked(sendRuntimeCommand).mockImplementation(backend.send);
  }, 120_000);

  afterEach(async () => {
    await holder.query("ROLLBACK");
    setTestDb(null);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await env.destroy();
  });

  async function state() {
    const [row] = await env.readCommitted<{
      webhook_id: string | null;
      webhook_secret_ciphertext: string | null;
      webhook_events_version: number;
      webhook_cutover_integration_id: string | null;
    }>(
      "SELECT webhook_id, webhook_secret_ciphertext, webhook_events_version, webhook_cutover_integration_id FROM projects WHERE id = $1",
      [projectId],
    );
    return row;
  }
  async function demand() {
    const [row] = await env.readCommitted<{
      demand_generation: number;
      claim_token: string | null;
      due_at: Date | null;
      retry_attempts: number;
      retry_last_error: string | null;
    }>(
      "SELECT demand_generation::integer AS demand_generation, claim_token, due_at, retry_attempts, retry_last_error FROM project_hook_reconciles WHERE project_id = $1",
      [projectId],
    );
    return row;
  }
  async function holdProject() {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE", [projectId]);
  }
  async function cutover() {
    const job = createProjectHookReconcileJob(seed.db);
    const [item] = await job.claim(seed.db, { limit: 1, now });
    if (!item) throw new Error("missing hook reconcile");
    const outcome = await job.run(item);
    await job.complete(item, outcome);
    expect((await state())?.webhook_cutover_integration_id).toBe(integrationId);
  }
  async function cleanupClaim() {
    await cutover();
    const job = createProjectHookCleanupJob(first.db);
    const [item] = await job.claim(first.db, { limit: 1, now });
    if (!item) throw new Error("missing hook cleanup");
    return { job, item };
  }

  it("App cutover re-arms a completed ordinary target and preserves its dispatch high-water", async () => {
    await seed.query(
      `INSERT INTO project_hook_cleanups
      (id, account_id, project_id, provider, repo_url, hook_id, completed_at, outcome,
       retry_attempts, provider_dispatch_started_at, provider_dispatch_lease_until)
      SELECT 'cutover-restored', account_id, id, git_provider, repo_url, webhook_id,
        clock_timestamp(), 'cancelled', 8, clock_timestamp(), clock_timestamp() + interval '1 hour'
      FROM projects WHERE id = $1`,
      [projectId],
    );
    const [before] = await seed.db
      .select()
      .from(projectHookCleanups)
      .where(eq(projectHookCleanups.projectId, projectId));
    await cutover();
    const [armed] = await seed.db
      .select()
      .from(projectHookCleanups)
      .where(eq(projectHookCleanups.projectId, projectId));
    expect(armed).toMatchObject({
      completedAt: null,
      outcome: null,
      retryAttempts: 0,
      providerDispatchStartedAt: before?.providerDispatchStartedAt,
      providerDispatchLeaseUntil: before?.providerDispatchLeaseUntil,
    });
    expect((await state())?.webhook_id).toBe("legacy-hook");
    const job = createProjectHookCleanupJob(first.db);
    const [item] = await job.claim(first.db, { limit: 1, now });
    if (!item) throw new Error("Missing re-armed cleanup");
    const outcome = await job.run(item);
    expect(outcome).toEqual({ next: null, externalSuccesses: outcome.externalSuccesses });
    expect(outcome.externalSuccesses?.map(({ key }) => key.workKind)).toEqual([
      "forge_hook_cleanup:deleteWebhook",
    ]);
    await job.complete(item, outcome);
    expect((await state())?.webhook_id).toBeNull();
    expect(
      await env.readCommitted(
        "SELECT outcome, completed_at IS NOT NULL AS completed FROM project_hook_cleanups WHERE project_id = $1",
        [projectId],
      ),
    ).toEqual([{ outcome: "deleted", completed: true }]);
  });

  it("skips an uncommitted reconcile claim and exposes only one worker lease", async () => {
    const gate = gateBeforeCommit(first);
    const job = createProjectHookReconcileJob(first.db);
    const claim = job.claim(gate.db, { limit: 1, now });
    await gate.entered;
    try {
      expect((await demand())?.claim_token).toBeNull();
      expect(await job.claim(second.db, { limit: 1, now })).toEqual([]);
      await env.assertNotBlocked(second);
    } finally {
      gate.release();
    }
    const [item] = await claim;
    expect(item?.row.claimToken).toBeTruthy();
    expect((await demand())?.claim_token).toBe(item?.row.claimToken);
  });

  it.each(["claim", "generation", "lease"] as const)(
    "refuses a cutover whose %s changes while it waits for the project lock",
    async (change) => {
      const job = createProjectHookReconcileJob(first.db);
      const [item] = await job.claim(first.db, { limit: 1, now });
      if (!item) throw new Error("missing reconcile");
      await holdProject();
      const run = job.run(item);
      expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
      if (change === "claim")
        await second.query(
          "UPDATE project_hook_reconciles SET claim_token = 'successor-worker' WHERE project_id = $1",
          [projectId],
        );
      if (change === "generation")
        await second.query(
          "UPDATE project_hook_reconciles SET demand_generation = demand_generation + 1 WHERE project_id = $1",
          [projectId],
        );
      if (change === "lease")
        await second.query(
          "UPDATE project_hook_reconciles SET claim_until = $2 WHERE project_id = $1",
          [projectId, now],
        );
      await holder.query("COMMIT");
      const outcome = await run;
      await job.complete(item, outcome);
      expect(await state()).toMatchObject({
        webhook_id: "legacy-hook",
        webhook_secret_ciphertext: secret,
        webhook_cutover_integration_id: null,
      });
      expect(await seed.db.select().from(projectHookCleanups)).toEqual([]);
      expect((await demand())?.due_at === null).toBe(change !== "generation");
      if (change === "claim") expect((await demand())?.claim_token).toBe("successor-worker");
      if (change === "generation") {
        expect((await demand())?.demand_generation).toBe(item.row.demandGeneration + 1);
        expect((await demand())?.claim_token).toBeNull();
      }
    },
  );

  it("fresh producer demand survives a queued worker and its stale retry completion", async () => {
    const job = createProjectHookReconcileJob(first.db);
    const [item] = await job.claim(first.db, { limit: 1, now });
    if (!item) throw new Error("missing reconcile");
    await holdProject();
    const producer = second.db.transaction((tx) => armProjectHookReconcile(tx, [projectId]));
    expect(await env.waitUntilBlocked(second)).toContain(holder.pid);
    const run = job.run(item);
    expect(await env.waitUntilBlocked(first)).toContain(second.pid);
    await holder.query("COMMIT");
    await producer;
    await run;
    expect((await state())?.webhook_cutover_integration_id).toBeNull();
    await job.complete(item, { retryable: "stale provider failure" });
    expect(await demand()).toMatchObject({
      demand_generation: item.row.demandGeneration + 1,
      claim_token: null,
      retry_attempts: 0,
      retry_last_error: null,
    });
    expect((await demand())?.due_at).not.toBeNull();
    const [successor] = await job.claim(second.db, { limit: 1, now });
    if (!successor) throw new Error("fresh demand lost");
    const nextJob = createProjectHookReconcileJob(second.db);
    await nextJob.complete(successor, await nextJob.run(successor));
    expect((await state())?.webhook_cutover_integration_id).toBe(integrationId);
    expect(await seed.db.select().from(projectHookCleanups)).toHaveLength(1);
  });

  it("rejects a grant revoked before the cutover fence lock is acquired", async () => {
    const job = createProjectHookReconcileJob(first.db);
    const [item] = await job.claim(first.db, { limit: 1, now });
    if (!item) throw new Error("missing reconcile");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [
      integrationId,
    ]);
    const run = job.run(item);
    const refused = expect(run).rejects.toThrow(CONNECTION_CHANGED_MESSAGE);
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    await holder.query(
      "UPDATE account_integrations SET access_revision = access_revision + 1, coverage = '[]'::jsonb WHERE id = $1",
      [integrationId],
    );
    await holder.query("COMMIT");
    await refused;
    await job.complete(item, { retryable: CONNECTION_CHANGED_MESSAGE });
    expect(await state()).toMatchObject({
      webhook_id: "legacy-hook",
      webhook_cutover_integration_id: null,
    });
    expect(await seed.db.select().from(projectHookCleanups)).toEqual([]);
    expect(await demand()).toMatchObject({ claim_token: null, retry_attempts: 1 });
    expect((await demand())?.due_at).not.toBeNull();
  });

  it("preserves repoint state and demand committed while cutover waits for the project", async () => {
    const job = createProjectHookReconcileJob(first.db);
    const [item] = await job.claim(first.db, { limit: 1, now });
    if (!item) throw new Error("missing reconcile");
    await holdProject();
    const run = job.run(item);
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    await holder.query(
      "UPDATE projects SET repo_url = 'https://github.com/o/other', forge_repo_id = NULL, webhook_id = 'repoint-hook', webhook_events_version = 99 WHERE id = $1",
      [projectId],
    );
    await armProjectHookReconcile(holder.db, [projectId]);
    await holder.query("COMMIT");
    const outcome = await run;
    await job.complete(item, outcome);
    expect(await state()).toMatchObject({
      webhook_id: "repoint-hook",
      webhook_events_version: 99,
      webhook_cutover_integration_id: null,
    });
    expect(await seed.db.select().from(projectHookCleanups)).toEqual([]);
    expect(await demand()).toMatchObject({
      demand_generation: item.row.demandGeneration + 1,
      claim_token: null,
    });
    expect((await demand())?.due_at).not.toBeNull();
  });

  it("commits integration consumption with demand and skips another consumer's locked event", async () => {
    // Binding created the first demand. A fresh integration event exercises the consumer.
    await seed.query(
      "INSERT INTO integration_change_events (account_id, integration_id, provider, kind, lifecycle_revision, access_revision) SELECT account_id, id, provider, 'coverage_updated', lifecycle_revision, access_revision FROM account_integrations WHERE id = $1",
      [integrationId],
    );
    const before = await demand();
    const gate = gateBeforeCommit(first);
    const consume = consumeGithubAppCutovers(gate.db);
    await gate.entered;
    try {
      expect((await demand())?.demand_generation).toBe(before?.demand_generation);
      const [pending] = await env.readCommitted<{ count: string }>(
        "SELECT count(*)::text AS count FROM integration_change_events WHERE consumed_at IS NULL",
      );
      expect(pending?.count).toBe("1");
      expect(await consumeGithubAppCutovers(second.db)).toBe(0);
      await env.assertNotBlocked(second);
    } finally {
      gate.release();
    }
    expect(await consume).toBe(1);
    expect((await demand())?.demand_generation).toBe((before?.demand_generation ?? 0) + 1);
    const [pending] = await env.readCommitted<{ count: string }>(
      "SELECT count(*)::text AS count FROM integration_change_events WHERE consumed_at IS NULL",
    );
    expect(pending?.count).toBe("0");
  });

  it("skips a cleanup lease held by another claiming transaction", async () => {
    await cutover();
    const gate = gateBeforeCommit(first);
    const job = createProjectHookCleanupJob(first.db);
    const claim = job.claim(gate.db, { limit: 1, now });
    await gate.entered;
    try {
      expect(await job.claim(second.db, { limit: 1, now })).toEqual([]);
      await env.assertNotBlocked(second);
      expect((await state())?.webhook_id).toBe("legacy-hook");
    } finally {
      gate.release();
    }
    expect(await claim).toHaveLength(1);
  });

  it.each(["claim", "lease"] as const)(
    "rejects stale cleanup completion after its %s changes behind the project lock",
    async (change) => {
      const { job, item } = await cleanupClaim();
      const outcome = await job.run(item);
      expect(outcome).toEqual({ next: null, externalSuccesses: outcome.externalSuccesses });
      expect(outcome.externalSuccesses?.map(({ key }) => key.workKind)).toEqual([
        "forge_hook_cleanup:deleteWebhook",
      ]);
      expect(backend.calls.at(-1)).toMatchObject({
        operation: "deleteWebhook",
        principal: "pat",
        status: 200,
      });
      await holdProject();
      const complete = job.complete(item, outcome);
      expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
      if (change === "claim")
        await second.query(
          "UPDATE project_hook_cleanups SET claim_token = 'replacement-cleaner' WHERE id = $1",
          [item.row.id],
        );
      else
        await second.query("UPDATE project_hook_cleanups SET claim_until = $2 WHERE id = $1", [
          item.row.id,
          now,
        ]);
      await holder.query("COMMIT");
      await complete;
      expect(await state()).toMatchObject({
        webhook_id: "legacy-hook",
        webhook_secret_ciphertext: secret,
        webhook_events_version: 1,
      });
      const [row] = await env.readCommitted<{ completed_at: Date | null; claim_token: string }>(
        "SELECT completed_at, claim_token FROM project_hook_cleanups WHERE id = $1",
        [item.row.id],
      );
      expect(row?.completed_at).toBeNull();
      expect(row?.claim_token).toBe(
        change === "claim" ? "replacement-cleaner" : item.row.claimToken,
      );
    },
  );

  it.each(["hook", "repository", "provider"] as const)(
    "preserves a replacement %s when successful cleanup completion waits for a project update",
    async (change) => {
      const { job, item } = await cleanupClaim();
      const outcome = await job.run(item);
      expect(outcome).toEqual({ next: null, externalSuccesses: outcome.externalSuccesses });
      expect(outcome.externalSuccesses?.map(({ key }) => key.workKind)).toEqual([
        "forge_hook_cleanup:deleteWebhook",
      ]);
      await holdProject();
      const complete = job.complete(item, outcome);
      expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
      const replacement = encryptAppSecret(
        {
          table: "projects",
          column: "webhook_secret_ciphertext",
          rowId: projectId,
        },
        "replacement-secret",
      );
      const update =
        change === "hook"
          ? "webhook_id = 'replacement-hook'"
          : change === "repository"
            ? "repo_url = 'https://github.com/o/other'"
            : "git_provider = 'gitlab'";
      await holder.query(
        `UPDATE projects SET ${update}, webhook_secret_ciphertext = $2, webhook_events_version = 99 WHERE id = $1`,
        [projectId, replacement],
      );
      await holder.query("COMMIT");
      await complete;
      expect(await state()).toMatchObject({
        webhook_id: change === "hook" ? "replacement-hook" : "legacy-hook",
        webhook_secret_ciphertext: replacement,
        webhook_events_version: 99,
      });
      const [row] = await env.readCommitted<{
        completed_at: Date | null;
        claim_token: string | null;
      }>("SELECT completed_at, claim_token FROM project_hook_cleanups WHERE id = $1", [
        item.row.id,
      ]);
      expect(row?.completed_at).not.toBeNull();
      expect(row?.claim_token).toBeNull();
    },
  );
});

describePostgres("project webhook ingest ownership", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let holder: PostgresSession;
  let f: Awaited<ReturnType<typeof scaffoldTask>>;
  let backend: ReturnType<typeof createFakeGithubProvider>;
  let repo: ReturnType<typeof backend.seedRepository>;
  let artifactId: string;
  const now = new Date("2035-01-01T00:00:00Z");
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const C = "c".repeat(40);
  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "webhook_ingest", schema: { kind: "app" } });
    seed = await env.session("ingest fixture");
    first = await env.session("first webhook worker");
    second = await env.session("second webhook worker or producer");
    holder = await env.session("row holder");
    setTestDb(seed.db);
    stubFakeGithubAppEnv(vi.stubEnv);
    f = await scaffoldTask(seed.db, { withWorker: false, coordinatorState: "working" });
    const github = createFakeGithubApp();
    github.install(42, { login: "o", repos: [{ id: 7, fullName: "o/r" }] });
    await syncInstallation(seed.db, {
      installationId: 42,
      trigger: "bind",
      bind: { accountId: f.accountId, userId: f.userId },
      github: github.deps,
    });
    await seed.db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, f.projectId));
    backend = createFakeGithubProvider({ github, db: seed.db, accountId: f.accountId });
    repo = backend.seedRepository(7, "o/r");
    repo.collaboratorPermissions.set("alice", { permission: "write", userId: "1" });
    await seed.db.insert(credentialAccounts).values({
      id: ulid(),
      providerId: "github",
      accountId: "1",
      userId: f.userId,
    });
    const { runtimeId } = await createTestRuntime(seed.db, {
      id: "ingest-runtime",
      accountId: f.accountId,
    });
    await connectTestRuntime(seed.db, runtimeId);
    vi.mocked(sendRuntimeCommand).mockReset();
    vi.mocked(sendRuntimeCommand).mockImplementation(backend.send);
    vi.spyOn(getForgeTokenMinter(), "getInstallation").mockImplementation(
      github.minter.getInstallation.bind(github.minter),
    );
    vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockImplementation(
      github.minter.mintInstallationToken.bind(github.minter),
    );
    artifactId = ulid();
    await seed.db.insert(artifacts).values({
      seq: 1,
      id: artifactId,
      taskId: f.taskId,
      agentId: f.coordinator.id,
      type: "pr",
      prNumber: 1,
      prUrl: "https://github.com/o/r/pull/1",
      refData: {
        providerId: "101",
        headSha: A,
        headBranch: "feature/test",
        repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
      },
    });
    livePr(B);
  }, 120_000);
  afterEach(async () => {
    await holder.query("ROLLBACK");
    setTestDb(null);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await env.destroy();
  });
  function livePr(headSha: string) {
    repo.pullRequests.set(1, {
      id: "101",
      number: 1,
      title: "PR",
      body: "",
      author: "unc-test[bot]",
      state: "open",
      webUrl: "https://github.com/o/r/pull/1",
      headBranch: "feature/test",
      headSha,
      targetBranch: "main",
      mergeable: true,
      mergeCommitSha: null,
      mergedAt: null,
      closedAt: null,
    });
  }
  let stateRevision = 0;
  async function input(
    event: "issue_comment" | "pull_request" | "push" = "issue_comment",
    deliveryId = ulid(),
  ): Promise<ProjectWebhookIngestInput> {
    const [project] = await seed.db.select().from(projects).where(eq(projects.id, f.projectId));
    if (!project?.repoUrl) throw new Error("project missing");
    const payload = githubWebhookPayload(event, { fullName: "o/r" });
    if (event === "pull_request") {
      payload.pull_request = {
        ...(payload.pull_request as import("@/lib/json-value").JsonObject),
        updated_at: new Date(now.getTime() + ++stateRevision).toISOString(),
      };
    }
    if (event === "push") payload.after = (++stateRevision).toString(16).padStart(40, "0");
    if (event === "issue_comment") {
      payload.sender = { id: 1, login: "alice", type: "User" };
      payload.comment = {
        ...(payload.comment as import("@/lib/json-value").JsonObject),
        updated_at: "2026-10-20T10:00:00Z",
      };
    }
    return {
      project: {
        id: project.id,
        accountId: project.accountId,
        gitProvider: "github",
        repoUrl: project.repoUrl,
        forgeRepoId: project.forgeRepoId,
      },
      route: "project",
      event,
      payload,
      deliveryId,
      payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
      appSlug: "unc-test",
    };
  }
  async function artifact() {
    const [row] = await seed.db.select().from(artifacts).where(eq(artifacts.id, artifactId));
    return row;
  }
  async function prClaim() {
    await ingestAndDrainForgeFacts(seed.db, await input("pull_request"));
    const job = createPrReconcileJob(first.db);
    const [item] = await job.claim(first.db, { limit: 1, now });
    if (!item) throw new Error("PR claim missing");
    return { job, item };
  }

  it("keeps PR demand claimable when a claim-time owner-prefix lock is held", async () => {
    await ingestAndDrainForgeFacts(seed.db, await input("pull_request"));
    const [demand] = await seed.db.select().from(prReconciles);
    if (!demand?.dueAt) throw new Error("PR demand missing");
    const admission = await forgeDueAdmission(seed.db, "pr_reconciles", demand.id, now);
    if (!admission) throw new Error("PR admission missing");
    await recordExternalFailure(
      seed.db,
      externalFailureReport(
        admission,
        new GitProviderError("synthetic unavailable", 503, "transient"),
      ),
      { now },
    );
    const error = vi.spyOn(console, "error");
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [f.projectId]);
    const job = createPrReconcileJob(first.db);
    expect(await job.claim(first.db, { limit: 1, now })).toEqual([]);
    expect(error).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("[pr-reconcile] admission superseded", { reason: "owner" });
    const [row] = await env.readCommitted<{ due_at: Date | null; claim_token: string | null }>(
      "SELECT due_at, claim_token FROM pr_reconciles WHERE id = $1",
      [demand.id],
    );
    expect(row?.due_at).toEqual(demand.dueAt);
    expect(row?.claim_token).toBeNull();
    await holder.query("ROLLBACK");
    expect(await job.claim(first.db, { limit: 1, now })).toHaveLength(1);
  });

  it("retires a verified failed receipt with admission before a concurrent legacy takeover", async () => {
    const incoming = await input();
    const key = {
      scope: "project" as const,
      projectId: f.projectId,
      installationId: null,
      deliveryId: incoming.deliveryId,
      bodySha256: incoming.payloadHash,
      event: incoming.event,
      action: "created",
    };
    const old = await claimWebhookDelivery(seed.db, key);
    if (old.kind !== "claimed") throw new Error("receipt missing");
    await seed.db.transaction((tx) =>
      failWebhookDelivery(tx, old.receiptId, old.claimToken, { code: "verified_admission_failed" }),
    );
    await recordFailedProjectWebhook(seed.db, incoming);
    const gate = gateBeforeCommit(first, [], "outcome");
    const ingest = ingestProjectWebhook(gate.db, incoming);
    await Promise.race([gate.entered, ingest]);
    const takeover = claimWebhookDelivery(second.db, key);
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    expect(
      await env.readCommitted("SELECT id FROM pending_agent_inputs WHERE task_id=$1", [f.taskId]),
    ).toEqual([]);
    gate.release();
    expect((await ingest).outcome).toBe("done");
    expect(await takeover).toEqual({ kind: "duplicate" });
    expect(
      await second.db.transaction((tx) => finishWebhookDelivery(tx, old.receiptId, old.claimToken)),
    ).toBe(false);
    expect(
      await env.readCommitted("SELECT status,claim_token FROM webhook_deliveries WHERE id=$1", [
        old.receiptId,
      ]),
    ).toEqual([{ status: "done", claim_token: null }]);
    expect(await env.readCommitted("SELECT id FROM integration_inbox")).toHaveLength(1);
    expect(
      await env.readCommitted("SELECT id FROM pending_agent_inputs WHERE task_id=$1", [f.taskId]),
    ).toHaveLength(0);
  });

  it("commits one canonical inbox occurrence and input for concurrent App and project copies", async () => {
    const frozen = await freezeForgeConnection(seed.db, {
      accountId: f.accountId,
      projectId: f.projectId,
      provider: "github",
      repository: { host: "github.com", id: "7", fullPath: "o/r", url: "https://github.com/o/r" },
    });
    if (!frozen) throw new Error("missing frozen installation");
    await seedForgeTaskContinuation(seed.db, { ...f, number: 1, frozen });
    const old = await input();
    const [integration] = await seed.db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.accountId, f.accountId));
    if (!integration) throw new Error("installation missing");
    const app: ProjectWebhookIngestInput = {
      ...old,
      deliveryId: "app-copy",
      route: "app",
      project: { ...old.project, candidateRepoId: "7" },
      fence: {
        integrationId: integration.id,
        lifecycleRevision: integration.lifecycleRevision,
        accessRevision: integration.accessRevision,
      },
    };
    const gate = gateBeforeCommit(first, [], "outcome");
    const winner = ingestProjectWebhook(gate.db, old);
    await Promise.race([gate.entered, winner]);
    const copy = ingestProjectWebhook(second.db, app);
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    expect(
      await env.readCommitted(
        "SELECT * FROM integration_subjects WHERE connection_key LIKE 'project:%'",
      ),
    ).toEqual([]);
    gate.release();
    expect((await winner).outcome).toBe("done");
    expect((await copy).outcome).toBe("duplicate");
    expect(
      await env.readCommitted(
        "SELECT * FROM integration_subjects WHERE connection_key LIKE 'project:%'",
      ),
    ).toHaveLength(0);
    expect(await env.readCommitted("SELECT id FROM integration_inbox")).toHaveLength(1);
    expect(
      await env.readCommitted("SELECT id FROM pending_agent_inputs WHERE task_id=$1", [f.taskId]),
    ).toHaveLength(0);
    expect(
      await env.readCommitted(
        "SELECT * FROM events WHERE task_id=$1 AND event_type='WebhookComment'",
        [f.taskId],
      ),
    ).toHaveLength(0);
    expect(
      await env.readCommitted(
        "SELECT status FROM webhook_deliveries WHERE project_id=$1 ORDER BY delivery_id",
        [f.projectId],
      ),
    ).toEqual([]);
    const rows = await seed.db.select().from(integrationInboxDeliveries);
    expect(rows).toHaveLength(1);
    await processIntegrationDelivery(seed.db, rows[0]?.id ?? "missing");
    const [settled] = await seed.db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, rows[0]?.id ?? "missing"));
    expect(settled).toMatchObject({ status: "settled", decision: "followup", taskId: f.taskId });
    expect(
      await env.readCommitted(
        "SELECT id FROM pending_agent_inputs WHERE task_id=$1 AND integration_delivery_id=$2",
        [f.taskId, rows[0]?.id ?? "missing"],
      ),
    ).toHaveLength(1);
    expect(
      await env.readCommitted("SELECT id FROM task_input_mailbox WHERE task_id=$1", [f.taskId]),
    ).toHaveLength(0);
    expect(await env.readCommitted("SELECT id FROM tasks")).toHaveLength(1);
  });

  it("App fan-out and project copies admit one state fact and apply the PR core once", async () => {
    const { integrationInbox } = await import("@/server/db/schema");
    const incoming = await input("pull_request");
    const [integration] = await seed.db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.accountId, f.accountId));
    if (!integration) throw new Error("Installation missing");
    const app: ProjectWebhookIngestInput = {
      ...incoming,
      route: "app",
      deliveryId: "app-state-copy",
      project: { ...incoming.project, candidateRepoId: "7" },
      fence: {
        integrationId: integration.id,
        lifecycleRevision: integration.lifecycleRevision,
        accessRevision: integration.accessRevision,
      },
    };
    await Promise.all([
      ingestProjectWebhook(first.db, incoming),
      ingestProjectWebhook(second.db, app),
    ]);
    expect(await seed.db.select().from(prReconciles)).toEqual([]);
    expect(
      await env.readCommitted(
        "SELECT * FROM integration_subjects WHERE connection_key LIKE 'project:%'",
      ),
    ).toEqual([]);
    const facts = await seed.db
      .select({ delivery: integrationInboxDeliveries })
      .from(integrationInbox)
      .innerJoin(
        integrationInboxDeliveries,
        eq(integrationInboxDeliveries.inboxId, integrationInbox.id),
      )
      .where(eq(integrationInbox.eventClass, "provider_state_fact"));
    expect(facts).toHaveLength(1);
    const fact = facts[0];
    if (!fact) throw new Error("State copy missing");
    await Promise.all([
      processIntegrationDelivery(first.db, fact.delivery.id),
      processIntegrationDelivery(second.db, fact.delivery.id),
    ]);
    expect(await seed.db.select().from(prReconciles)).toEqual([
      expect.objectContaining({ generation: 1 }),
    ]);
    expect(
      await env.readCommitted(
        "SELECT * FROM integration_subjects WHERE connection_key LIKE 'project:%'",
      ),
    ).toHaveLength(0);
    expect(
      await seed.db
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.id, fact.delivery.inboxId)),
    ).toEqual([]);
    expect(
      await seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, fact.delivery.id)),
    ).toEqual([]);
  });

  it("keeps legacy receipt retirement authoritative against a concurrent failed-ingest recorder", async () => {
    const incoming = await input();
    await recordFailedProjectWebhook(seed.db, incoming);
    const gate = gateBeforeCommit(first, [], "outcome");
    const winner = ingestProjectWebhook(gate.db, incoming);
    await Promise.race([gate.entered, winner]);
    const failed = recordFailedProjectWebhook(second.db, incoming);
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    gate.release();
    await winner;
    await failed;
    expect(
      await env.readCommitted(
        "SELECT status,retry_payload,retry_fence FROM webhook_deliveries WHERE project_id=$1",
        [f.projectId],
      ),
    ).toEqual([{ status: "done", retry_payload: null, retry_fence: null }]);
  });

  it("PR reconciliation admits project FK checks while waiting for its task", async () => {
    const { job, item } = await prClaim();
    await second.query("BEGIN");
    await second.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [f.taskId]);
    const run = job.run(item);
    const settled = Promise.allSettled([run]);
    try {
      expect(await env.waitUntilBlocked(first, { operation: run })).toContain(second.pid);
      expect(
        await nowaitProbe(seed, "SELECT id FROM projects WHERE id=$1 FOR KEY SHARE NOWAIT", [
          f.projectId,
        ]),
      ).toBe("acquired");
      expect(
        await nowaitProbe(seed, "SELECT id FROM projects WHERE id=$1 FOR SHARE NOWAIT", [
          f.projectId,
        ]),
      ).toBe("locked");
    } finally {
      await second.query("ROLLBACK");
      expect((await settled)[0].status).toBe("fulfilled");
    }
    await job.complete(item, await run);
  });

  /** Make the PR task a same-project goal child whose live PR has reached `state` at head B. */
  async function terminalGoalChild(state: "merged" | "closed") {
    const goal = await scaffoldTask(seed.db, {
      accountId: f.accountId,
      userId: f.userId,
      withWorker: false,
      taskNumber: 9001,
      taskSlug: "pr-goal",
    });
    await updateTaskPolicy(seed.db, goal.taskId, { kind: "goal", projectId: f.projectId });
    await updateTaskPolicy(seed.db, f.taskId, {
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
    });
    const at = new Date(now.getTime() - 60_000).toISOString();
    const live = repo.pullRequests.get(1);
    if (!live) throw new Error("live PR missing");
    repo.pullRequests.set(1, {
      ...live,
      state,
      mergeCommitSha: state === "merged" ? C : null,
      mergedAt: state === "merged" ? at : null,
      closedAt: at,
    });
    return goal;
  }
  const childRowProbes = () => [
    `SELECT id FROM tasks WHERE id=$1 FOR UPDATE NOWAIT`,
    `SELECT task_id FROM task_states WHERE task_id=$1 FOR UPDATE NOWAIT`,
  ];

  it("closed goal-child PR apply takes the child Canvas lock before any task row", async () => {
    const goal = await terminalGoalChild("closed");
    const { job, item } = await prClaim();
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, $2::bigint))", [
      f.taskId,
      0x43414e56,
    ]);
    const run = job.run(item);
    const settled = Promise.allSettled([run]);
    try {
      expect(await env.waitUntilBlocked(first, { operation: run })).toEqual([holder.pid]);
      for (const [statement, id] of [
        [`SELECT id FROM tasks WHERE id=$1 FOR UPDATE NOWAIT`, goal.taskId],
        ...childRowProbes().map((probe) => [probe, f.taskId]),
      ] as const)
        expect(await nowaitProbe(seed, statement, [id]), statement).toBe("acquired");
    } finally {
      await holder.query("ROLLBACK");
      expect((await settled)[0].status).toBe("fulfilled");
    }
    await job.complete(item, await run);
    const demands = await seed.db
      .select()
      .from(prReconciles)
      .where(and(eq(prReconciles.projectId, f.projectId), eq(prReconciles.id, item.row.id)));
    expect(demands).toEqual([expect.objectContaining({ taskId: f.taskId })]);
    expect(demands[0]?.generation).toBeGreaterThan(0);
    expect(demands[0]?.reconciledGeneration).toBe(demands[0]?.generation);
    expect((await artifact())?.refData.headSha).toBe(B);
  });

  it("merged goal-child PR apply acquires the goal before the child task and state rows", async () => {
    const goal = await terminalGoalChild("merged");
    const { job, item } = await prClaim();
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [goal.taskId]);
    const run = job.run(item);
    const settled = Promise.allSettled([run]);
    try {
      expect(await env.waitUntilBlocked(first, { operation: run })).toEqual([holder.pid]);
      for (const statement of childRowProbes())
        expect(await nowaitProbe(seed, statement, [f.taskId]), statement).toBe("acquired");
    } finally {
      await holder.query("ROLLBACK");
      expect((await settled)[0].status).toBe("fulfilled");
    }
    await job.complete(item, await run);
    const demands = await seed.db
      .select()
      .from(prReconciles)
      .where(and(eq(prReconciles.projectId, f.projectId), eq(prReconciles.id, item.row.id)));
    expect(demands).toEqual([expect.objectContaining({ taskId: f.taskId })]);
    expect(demands[0]?.generation).toBeGreaterThan(0);
    expect(demands[0]?.reconciledGeneration).toBe(demands[0]?.generation);
    expect((await artifact())?.refData.headSha).toBe(B);
  });

  it("discards a provider read when admitted state application bumps PR demand during the read", async () => {
    const { job, item } = await prClaim();
    const read = barrier();
    const release = barrier();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await backend.send(...args);
      read.release();
      await release.wait;
      return ack;
    });
    const run = job.run(item);
    await Promise.race([
      read.wait,
      run.then(() => {
        throw new Error("PR worker completed before reaching its provider-read barrier");
      }),
    ]);
    livePr(C);
    await ingestAndDrainForgeFacts(second.db, await input("pull_request"));
    release.release();
    await job.complete(item, await run);
    expect((await artifact())?.refData.headSha).toBe(A);
    const [demand] = await seed.db.select().from(prReconciles);
    expect(demand).toMatchObject({ generation: 2, reconciledGeneration: 0, claimToken: null });
    expect(demand?.dueAt).not.toBeNull();
    vi.mocked(sendRuntimeCommand).mockImplementation(backend.send);
    const [next] = await job.claim(second.db, { limit: 1, now });
    if (!next) throw new Error("new PR demand lost");
    const nextJob = createPrReconcileJob(second.db);
    await nextJob.complete(next, await nextJob.run(next));
    expect(await artifact()).toMatchObject({ refData: { headSha: C }, ciReconcileHead: null });
    {
      const heads = await seed.db
        .select()
        .from(forgeCiHeadStates)
        .where(eq(forgeCiHeadStates.headSha, C));
      expect(heads).toHaveLength(1);
      expect(heads[0]?.dueAt).toBeInstanceOf(Date);
    }
  });

  it.each(["discovery", "url_repoint", "known_id_repoint"] as const)(
    "repairs missing PR identity before reading and fences %s repository changes",
    async (change) => {
      await seed.db
        .update(projects)
        .set({ forgeRepoId: change === "known_id_repoint" ? "7" : null })
        .where(eq(projects.id, f.projectId));
      livePr(A);
      const closedAt = new Date(Date.now() + 1000).toISOString();
      const pr = repo.pullRequests.get(1);
      if (!pr) throw new Error("PR missing");
      Object.assign(pr, { state: "closed", closedAt: null });
      const incoming = await input("pull_request");
      incoming.payload = githubWebhookPayload("pull_request", {
        fullName: "o/r",
        action: "closed",
        headSha: A,
      });
      const pullRequest = incoming.payload.pull_request;
      if (!pullRequest || typeof pullRequest !== "object" || Array.isArray(pullRequest))
        throw new Error("payload PR missing");
      pullRequest.closed_at = closedAt;
      incoming.payloadHash = createHash("sha256")
        .update(JSON.stringify(incoming.payload))
        .digest("hex");
      await ingestAndDrainForgeFacts(seed.db, incoming);
      const job = createPrReconcileJob(first.db);
      const [item] = await job.claim(first.db, { limit: 1, now });
      if (!item) throw new Error("close demand missing");
      const read = barrier();
      const release = barrier();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await backend.send(...args);
        if (args[1].type === "ProviderOp" && args[1].op.type === "probe") return ack;
        expect(args[1]).toMatchObject({
          type: "ProviderOp",
          repoUrl: REPO,
          op: { type: "getPullRequest", expectedRepositoryId: "7" },
        });
        read.release();
        await release.wait;
        return ack;
      });
      const run = job.run(item);
      await Promise.race([
        read.wait,
        run.then(() => {
          throw new Error("PR worker completed before reaching its provider-read barrier");
        }),
      ]);
      await second.db
        .update(projects)
        .set({
          forgeRepoId: change === "known_id_repoint" ? "8" : "7",
          ...(change === "url_repoint" ? { repoUrl: "https://github.com/o/other" } : {}),
        })
        .where(eq(projects.id, f.projectId));
      release.release();
      await job.complete(item, await run);
      if (change === "discovery") {
        // Identity discovery completes before the snapshot and needs no second PR read.
        expect(
          (await seed.db.select().from(projects).where(eq(projects.id, f.projectId)))[0]
            ?.forgeRepoId,
        ).toBe("7");
        expect(
          (await seed.db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0]
            ?.phase,
        ).toBe("closed");
        expect(
          (await seed.db.select().from(providerEventReceipts))[0]?.eventPayload.occurredAt,
        ).toBe(closedAt);
        expect((await seed.db.select().from(prReconciles))[0]).toMatchObject({
          reconciledGeneration: 1,
          dueAt: null,
        });
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.filter(
              ([, command]) =>
                command.type === "ProviderOp" && command.op.type === "getPullRequest",
            ),
        ).toHaveLength(1);
        return;
      }
      expect(
        await env.readCommitted("SELECT phase FROM task_states WHERE task_id=$1", [f.taskId]),
      ).not.toEqual([{ phase: "closed" }]);
      expect(await seed.db.select().from(providerEventReceipts)).toHaveLength(0);
      const [demand] = await seed.db.select().from(prReconciles);
      expect(demand).toMatchObject({
        generation: 1,
        reconciledGeneration: 0,
        hintClosedAt: new Date(closedAt),
        claimToken: null,
      });
      expect(demand?.dueAt).toBeNull();
    },
  );

  it("queues PR apply behind the state application's project lock and keeps the producer's generation", async () => {
    const { job, item } = await prClaim();
    const read = barrier();
    const release = barrier();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await backend.send(...args);
      read.release();
      await release.wait;
      return ack;
    });
    const run = job.run(item);
    await Promise.race([
      read.wait,
      run.then(() => {
        throw new Error("PR worker completed before reaching its provider-read barrier");
      }),
    ]);
    const { integrationInbox } = await import("@/server/db/schema");
    await ingestProjectWebhook(seed.db, await input("pull_request"));
    const [pending] = await seed.db
      .select({ id: integrationInboxDeliveries.id })
      .from(integrationInbox)
      .innerJoin(
        integrationInboxDeliveries,
        eq(integrationInboxDeliveries.inboxId, integrationInbox.id),
      )
      .where(
        sql`${integrationInbox.eventClass} = 'provider_state_fact' AND ${integrationInboxDeliveries.status} = 'pending'`,
      );
    if (!pending) throw new Error("State application missing");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [f.projectId]);
    const producer = processIntegrationDelivery(second.db, pending.id);
    expect(await env.waitUntilBlocked(second)).toContain(holder.pid);
    release.release();
    expect(await env.waitUntilBlocked(first)).toContain(second.pid);
    await holder.query("COMMIT");
    await producer;
    await job.complete(item, await run);
    expect((await artifact())?.refData.headSha).toBe(A);
    expect((await seed.db.select().from(prReconciles))[0]).toMatchObject({
      generation: 2,
      reconciledGeneration: 0,
      claimToken: null,
    });
  });

  it("lets a second PR worker take an expired lease and fences the first worker's late apply", async () => {
    const { job, item } = await prClaim();
    expect(await job.claim(second.db, { limit: 1, now })).toEqual([]);
    const read = barrier();
    const release = barrier();
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      const ack = await backend.send(...args);
      read.release();
      await release.wait;
      return ack;
    });
    const run = job.run(item);
    await Promise.race([
      read.wait,
      run.then(() => {
        throw new Error("PR worker completed before reaching its provider-read barrier");
      }),
    ]);
    const expired = new Date(now.getTime() + 181000);
    expect(await job.claim(second.db, { limit: 1, now: expired })).toEqual([]);
    const [retry] = await seed.db.select().from(prReconciles);
    if (!retry?.dueAt) throw new Error("expired claim retry missing");
    const [next] = await job.claim(second.db, { limit: 1, now: retry.dueAt });
    if (!next) throw new Error("replacement claim missing");
    expect(next.row.claimToken).not.toBe(item.row.claimToken);
    livePr(C);
    const nextJob = createPrReconcileJob(second.db);
    await nextJob.complete(next, await nextJob.run(next));
    release.release();
    await job.complete(item, await run);
    expect(await artifact()).toMatchObject({ refData: { headSha: C }, ciReconcileHead: null });
    {
      const heads = await seed.db
        .select()
        .from(forgeCiHeadStates)
        .where(eq(forgeCiHeadStates.headSha, C));
      expect(heads).toHaveLength(1);
      expect(heads[0]?.dueAt).toBeInstanceOf(Date);
    }
    expect((await seed.db.select().from(prReconciles))[0]).toMatchObject({
      generation: 1,
      reconciledGeneration: 1,
      claimToken: null,
    });
  });

  it.each(["token", "expiry"] as const)(
    "fences a webhook effect stage after lease %s changes while its owner waits",
    async (change) => {
      const [effect] = await seed.db
        .insert(taskEffects)
        .values({
          id: ulid(),
          taskId: f.taskId,
          effectKind: "webhook_ci_completion",
          target: artifactId,
          payload: {},
          originCycle: 1,
          state: "leased",
          attemptState: "claimed",
          leaseToken: "old-lease",
          leaseExpiresAt: new Date("2035-01-02"),
        })
        .returning();
      if (!effect) throw new Error("effect missing");
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM task_effects WHERE id=$1 FOR UPDATE", [effect.id]);
      const advance = first.db.transaction((tx) =>
        advanceWebhookEffectStage(tx, effect, "followup_queued", { marker: "old" }),
      );
      const refused = expect(advance).rejects.toThrow("Webhook effect lease lost");
      expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
      if (change === "token")
        await holder.query("UPDATE task_effects SET lease_token='new-lease' WHERE id=$1", [
          effect.id,
        ]);
      else
        await holder.query(
          "UPDATE task_effects SET lease_expires_at=now()-interval '1 second' WHERE id=$1",
          [effect.id],
        );
      await holder.query("COMMIT");
      await refused;
      expect(
        await env.readCommitted("SELECT * FROM webhook_effect_stages WHERE effect_id=$1", [
          effect.id,
        ]),
      ).toEqual([]);
      const [current] = await seed.db
        .update(taskEffects)
        .set({ leaseToken: "new-lease", leaseExpiresAt: new Date("2035-01-02") })
        .where(eq(taskEffects.id, effect.id))
        .returning();
      if (!current) throw new Error("effect missing");
      await second.db.transaction((tx) =>
        advanceWebhookEffectStage(tx, current, "followup_queued", { marker: "new" }),
      );
      expect(
        await env.readCommitted(
          "SELECT stage,result,lease_token FROM webhook_effect_stages WHERE effect_id=$1",
          [effect.id],
        ),
      ).toEqual([
        { stage: "followup_queued", result: { marker: "new" }, lease_token: "new-lease" },
      ]);
      await expect(
        first.db.transaction((tx) =>
          advanceWebhookEffectStage(tx, effect, "logs_collected", { marker: "stale" }),
        ),
      ).rejects.toThrow("Webhook effect lease lost");
    },
  );
});
