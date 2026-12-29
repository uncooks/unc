import { sql } from "drizzle-orm";
import { externalCauseKeyPredicate } from "@/server/external-failure/predicates";
import { prepareRemoteCredential } from "@/server/git/remote-credentials";
import { prepareEffectExternalOperation } from "@/server/task-state/effects/external";
import { onTestFinished } from "vitest";
import { REPOSITORY_BOUND_PROVISION_CAPABILITIES } from "@/server/runtime/protocol";
import { runtimes } from "@/server/db/schema";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import {
  currentPinnedPublisher,
  ensureExternalEffectsRegistered,
} from "@/server/task-state/effects/external";
import * as forgeChatFailureStages from "@/server/engine/chat-failure-stages/forge";
import { providerErrorCause } from "@/server/engine/chat-failure-copy";
import type { ChatFailureNotice } from "@/server/engine/chat-failure-events";
import * as gitPushRequests from "@/server/engine/git-push-requests";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { repositoryLineageProbeOrigin } from "@/server/engine/results/repository-lineage-probe";
import { observeRemoteAutomationAnchor } from "@/server/git/remote-connection";
import { readTaskRepositoryIdentity } from "@/server/git/task-repository";
import { readSelectedBaseProvisionIntent } from "@/server/task-state/goal-base-provision-intent";
import * as runtimePinning from "@/server/engine/runtime-pinning";
import {
  externalEffectRetryError,
  externalEffectRetryOperation,
} from "@/server/task-state/effects/external-retry";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { instrumentPgliteStatements } from "../helpers/db";
import { hasRuntimeDueWork } from "@/server/runtime/idle";
import { agents, events, tasks } from "@/server/db/schema";
import {
  prepareExternalEffectAdmission,
  recordExternalFailure,
  clearExternalFailureCauses,
} from "@/server/external-failure";
import {
  externalCauseGate,
  externalFailureReport,
  registerExternalWorkKind,
  registerExternalEffectAdmission,
  unblockExternalEffect,
} from "@/server/external-failure";
import {
  externalEffectHooks,
  effectExternalFailure,
  withExternalEffect,
  runEffectExternalOperation,
} from "@/server/task-state/effects/external";
import type { TaskEffectKind } from "@/lib/task-state/effects";
import {
  externalFailureCauses,
  externalFailureBlockedWork,
  projectGitRemotes,
} from "@/server/db/schema";
import { GitProviderError } from "@/server/git/errors";
import { must } from "../helpers/assert";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { sweepExpiredLeases } from "@/server/task-state/effects/recovery";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { claimEffects, EFFECT_LEASE_TTL_SECONDS } from "@/server/task-state/effects/claim";
import {
  completeEffect,
  deferEffectForContention,
  deferEffectForRuntime,
  deferEffectWithoutAttempt,
  failEffect,
  killEffect,
  markDispatched,
} from "@/server/task-state/effects/lease";
import { taskEffects, taskStates, schedulerWakeups } from "@/server/db/schema";
import { ulid } from "ulid";
import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi, describe } from "vitest";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";

describe("task-state-effect-retry-exhaustion", () => {
  const NOW = new Date("2030-01-02T10:00:00Z");
  const at = (ms: number) => new Date(NOW.getTime() + ms);
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await destroyTestDatabase(pglite);
  });

  async function seed(
    kind: "task_data_purge" | "runtime_input" | "commit_artifact_reconcile" = "task_data_purge",
  ) {
    const f = await scaffoldTask(db, { withWorker: false });
    const state = must(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0],
      "task state",
    );
    const id = ulid();
    const runtime =
      kind === "runtime_input"
        ? await createTestRuntime(db, {
            accountId: f.accountId,
            assigneeUserId: f.userId,
          })
        : null;
    await db.insert(taskEffects).values({
      id,
      taskId: f.taskId,
      effectKind: kind,
      target: String(f.coordinator.id),
      originCycle: state.cycle,
      availableAt: NOW,
      payload: {},
      ...(runtime
        ? {
            runtimeId: runtime.runtimeId,
            agentId: String(f.coordinator.id),
            executionGeneration: 1,
            spawnIncarnationId: "0f1e2d3c-4b5a-4978-8796-a5b4c3d2e1f0",
            turnEpoch: 1,
            state: "leased" as const,
            leaseToken: "input-lease",
            leaseExpiresAt: at(30000),
            attemptState: "claimed" as const,
          }
        : {}),
    });
    return id;
  }
  const claim = async (id: string, now = NOW) =>
    must((await claimEffects(db, { effectIds: [id], limit: 1, now }))[0], "claimed effect");
  const row = async (id: string) =>
    must((await db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0], "effect");

  it("refunds only the exact unsent claim and preserves genuine retry history", async () => {
    const id = await seed();
    const claimed = await claim(id);
    expect(claimed.attempts).toBe(1);
    await db
      .update(taskEffects)
      .set({
        retryAttempts: 3,
        retryFirstFailedAt: at(-1000),
        retryNotBefore: at(5000),
        retryLastError: "genuine failure",
      })
      .where(eq(taskEffects.id, id));
    const deferred = await deferEffectForContention(db, claimed, {
      site: "test owner",
      now: NOW,
      random: () => 0,
    });
    expect(deferred.outcome).toBe("applied");
    const pending = await row(id);
    expect(pending).toMatchObject({
      state: "pending",
      attempts: 0,
      retryAttempts: 3,
      retryFirstFailedAt: at(-1000),
      retryNotBefore: at(5000),
      retryLastError: "genuine failure",
      leaseToken: null,
      dispatchedAt: null,
      attemptState: "claimed",
    });
    expect(pending.availableAt).toEqual(at(5000));
    expect((await deferEffectForContention(db, claimed, { site: "stale", now: NOW })).outcome).toBe(
      "lost_lease",
    );
    expect((await row(id)).attempts).toBe(0);
    const next = await claim(id, at(5001));
    expect(next.attempts).toBe(1);
    expect(next.retryAttempts).toBe(3);
  });

  it("re-arms commit walk contention without task demand or a card publication", async () => {
    const id = await seed("commit_artifact_reconcile");
    const claimed = await claim(id);
    await db
      .update(tasks)
      .set({ reviewNotifyDueAt: null, conditionCheckDueAt: null })
      .where(eq(tasks.id, claimed.taskId));
    await db
      .update(agents)
      .set({ strandedRepairAt: null })
      .where(eq(agents.taskId, claimed.taskId));
    async function readOwner() {
      const [task] = await db
        .select({
          cardChangeSeq: tasks.cardChangeSeq,
          reviewNotifyDueAt: tasks.reviewNotifyDueAt,
          conditionCheckDueAt: tasks.conditionCheckDueAt,
        })
        .from(tasks)
        .where(eq(tasks.id, claimed.taskId));
      const [agent] = await db
        .select({
          strandedRepairAt: agents.strandedRepairAt,
        })
        .from(agents)
        .where(eq(agents.taskId, claimed.taskId));
      return { task, agent };
    }
    const before = await readOwner();
    expect(before).toMatchObject({
      task: { reviewNotifyDueAt: null, conditionCheckDueAt: null },
      agent: { strandedRepairAt: null },
    });
    expect(
      await deferEffectForContention(db, claimed, {
        now: NOW,
        site: "commit walk busy",
        random: () => 0,
      }),
    ).toMatchObject({
      outcome: "applied",
      effect: { state: "pending", attempts: 0, availableAt: at(1000), leaseToken: null },
    });
    expect(await readOwner()).toEqual(before);
  });

  it("keeps a failed restore CAS and expired lease from refunding or clearing evidence", async () => {
    const id = await seed();
    const claimed = await claim(id);
    if (!claimed.leaseToken) throw new Error("Missing effect lease");
    const before = await row(id);
    expect(
      await deferEffectForRuntime(db, {
        effect: claimed,
        leaseToken: claimed.leaseToken,
        now: NOW,
        parkUnsent: false,
        contention: {
          rearm: {
            availableAt: at(1000),
            predicate: eq(taskEffects.resultPublishStage, "create_dispatched"),
          },
        },
      }),
    ).toMatchObject({ outcome: "lost_lease" });
    expect(await row(id)).toEqual(before);
    await db
      .update(taskEffects)
      .set({ leaseExpiresAt: new Date(0) })
      .where(eq(taskEffects.id, id));
    expect(
      (await deferEffectForContention(db, claimed, { site: "expired", now: NOW })).outcome,
    ).toBe("lost_lease");
    expect((await row(id)).state).toBe("leased");
  });

  const providerEffects: TaskEffectKind[] = [
    "result_member_merge",
    "base_branch_provision",
    "result_publish",
    "repository_mergeability_probe",
    "repository_lineage_probe",
    "provider_merge_reconcile",
    "commit_artifact_reconcile",
  ];
  async function seedProviderEffect(kind: TaskEffectKind) {
    const fixture = await scaffoldTask(db, { withWorker: false });
    if (kind === "base_branch_provision") {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: fixture.accountId,
        assigneeUserId: fixture.userId,
      });
      await db
        .update(runtimes)
        .set({ capabilities: [...REPOSITORY_BOUND_PROVISION_CAPABILITIES] })
        .where(eq(runtimes.id, runtimeId));
      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, fixture.taskId));
      await connectTestRuntime(db, runtimeId, { now: NOW });
    }
    const provision =
      kind === "base_branch_provision" ? await fixtureBranchProvision(fixture) : null;
    const reconcile = kind === "commit_artifact_reconcile" ? await fixtureReconcile(fixture) : null;
    const state = must(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, fixture.taskId)))[0],
      "task state",
    );
    // These synthetic outbox rows exercise the generic admission contract.
    // Pin one explicit transport operation per fixture; only the local commit
    // walk records its own pre-claim key in production.
    let operation = new Map<TaskEffectKind, string>([
      ["base_branch_provision", "forge_branch_write:checkBranch"],
      ["result_publish", "forge_publish:findPullRequests"],
      ["result_member_merge", "forge_merge:mergePullRequest"],
      ["repository_mergeability_probe", "repository_mergeability_probe:VerifyMergeability"],
      ["repository_lineage_probe", "repository_lineage_probe:VerifyRepositoryLineage"],
      ["provider_merge_reconcile", "provider_merge_reconcile:getPullRequest"],
    ]).get(kind);
    ensureExternalEffectsRegistered();
    if (operation) {
      const task = must(
        (await db.select().from(tasks).where(eq(tasks.id, fixture.taskId)))[0],
        "task",
      );
      const selected = await readTaskRepositoryIdentity(db, task);
      const anchor = must(await observeRemoteAutomationAnchor(db, selected.ref), "credential");
      const publisher = await currentPinnedPublisher(db, { taskId: task.id, effectKind: kind });
      if (anchor.kind !== "pat" || !anchor.slot) throw new Error("expected fixture PAT");
      const coordinates = publisher ?? {
        accountId: fixture.accountId,
        system: kind.startsWith("repository_") ? ("git" as const) : anchor.provider,
        scopeKey: `repo:${anchor.provider}:${new URL(anchor.repoUrl).host}:${anchor.forgeRepoId}`,
        credentialKey: `pat:${anchor.slot.secretId}`,
      };
      const unregister = registerExternalEffectAdmission(kind, (tx, effect, now) => {
        if (effect.taskId !== task.id) throw new Error("Unexpected admission owner");
        const key = { ...coordinates, workKind: must(operation, "fixture operation") };
        return externalCauseGate(tx, key, {
          now,
          projectId: fixture.projectId,
          integrationId: anchor.integrationId,
          scopedOwnerLink: publisher !== null,
          firstFailedAt:
            externalEffectRetryOperation(effect.retryLastError) === operation &&
            effect.retryFirstFailedAt
              ? sql<Date | null>`CASE WHEN NOT EXISTS (SELECT 1 FROM external_failure_causes WHERE ${externalCauseKeyPredicate(key)}) THEN ${effect.retryFirstFailedAt}::timestamptz END`
              : null,
          owner: {
            workKind: "task_effects",
            workId: effect.id,
            taskId: task.id,
            projectId: fixture.projectId,
          },
        });
      });
      onTestFinished(unregister);
    }
    const add = async (leased = false) => {
      const [effect] = await db
        .insert(taskEffects)
        .values({
          id: ulid(),
          taskId: fixture.taskId,
          effectKind: kind,
          target: provision?.branch ?? ulid(),
          originCycle: state.cycle,
          availableAt: NOW,
          payload: provision ?? reconcile ?? {},
          state: leased ? "leased" : "pending",
          leaseToken: leased ? ulid() : null,
          leaseExpiresAt: leased ? at(60_000) : null,
          attemptState: leased ? "claimed" : null,
          ...(kind === "result_publish"
            ? { resultPublishStage: "push_reconciliation" as const, resultPublishCallAttempts: 0 }
            : {}),
        })
        .returning();
      return must(effect, "effect");
    };
    return {
      fixture,
      add,
      selectPush: () => {
        operation = "forge_branch_write:pushBranch";
      },
    };
  }

  // For transport-scoped effects, discover the exact blocked owner link
  // before the claim sweep. The recorded commit walk can discover it in SQL.
  async function discoverBlock(effect: typeof taskEffects.$inferSelect, now: Date) {
    if (effect.effectKind === "commit_artifact_reconcile") return;
    expect(
      await db.transaction((tx) => prepareExternalEffectAdmission(tx, effect, now)),
    ).toMatchObject({ blocked: true });
    expect(await claimEffects(db, { effectIds: [effect.id], limit: 1, now })).toEqual([]);
  }

  async function fixtureReconcile(fixture: Awaited<ReturnType<typeof scaffoldTask>>) {
    const [task] = await db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
    const selected = await readTaskRepositoryIdentity(db, must(task, "pinned task"));
    const anchor = must(await observeRemoteAutomationAnchor(db, selected.ref), "fetch credential");
    if (anchor.kind !== "pat" || !anchor.slot) throw new Error("Missing fixture PAT slot");
    return {
      agentId: fixture.coordinator.id,
      branch: "b1",
      baseBranch: selected.baseBranch,
      observedHead: "a".repeat(40),
      repository: { repoUrl: selected.repoUrl, verifiedOwner: selected.verifiedOwner },
      pinned: { executionGeneration: 0, credentialKey: `pat:${anchor.slot.secretId}` },
    };
  }

  async function fixtureBranchProvision(fixture: Awaited<ReturnType<typeof scaffoldTask>>) {
    await updateTaskPolicy(db, fixture.taskId, { kind: "goal", baseBranch: "feature" });
    const [task] = await db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
    const selected = await readTaskRepositoryIdentity(db, must(task, "pinned task"));
    await db.insert(events).values({
      id: ulid(),
      taskId: fixture.taskId,
      eventType: "GoalBaseProvisionIntent",
      source: "user",
      payload: {
        type: "GoalBaseProvisionIntent",
        actorId: fixture.userId,
        intent: {
          kind: "grant",
          remoteId: selected.ref.remoteId,
          repoUrl: selected.savedUrl,
          repositoryOwner: selected.verifiedOwner,
          branch: selected.baseBranch,
          sourceRef: selected.remoteDefaultBranch,
        },
      },
    });
    return must(
      await readSelectedBaseProvisionIntent(db, must(task, "goal"), selected),
      "branch recipe",
    );
  }

  describe("terminal effect chat notice", () => {
    const notice: ChatFailureNotice = {
      stage: "base_branch",
      cause: "provider_validation",
      pushId: null,
    };
    const validationText =
      "The forge rejected the request as invalid. Check the branch and pull request settings on the forge, then retry";
    const accessText =
      "Repository access is missing or was revoked. Reconnect the credential in Project settings › Repository & Git, then retry";

    const chatRows = (taskId: string) =>
      db
        .select({ payload: events.payload, dedupeKey: events.dedupeKey })
        .from(events)
        .where(eq(events.taskId, taskId))
        .then((rows) => rows.filter((row) => row.payload.type === "SystemExternalFailed"));

    function allowCurrentOwner() {
      vi.spyOn(forgeChatFailureStages, "forgeChatFailureOwner").mockImplementation((_tx, effect) =>
        Promise.resolve({ taskId: effect.taskId, agentId: null }),
      );
    }

    function record(effect: typeof taskEffects.$inferSelect, now: Date, opted?: ChatFailureNotice) {
      return failEffect(db, {
        effect,
        leaseToken: must(effect.leaseToken, "lease"),
        error: "private diagnostic",
        reconciliation: null,
        now,
        chatFailure: opted,
      });
    }

    it.each(["kill", "fail", "claim"] as const)("reports a terminal %s once", async (writer) => {
      allowCurrentOwner();
      const { add } = await seedProviderEffect("base_branch_provision");
      const effect = await add(true);
      if (writer === "kill") {
        const ref = { id: effect.id, leaseToken: must(effect.leaseToken, "lease") };
        await killEffect(db, ref, "private diagnostic", notice);
        expect(await killEffect(db, ref, "private diagnostic", notice)).toEqual({
          outcome: "lost_lease",
        });
      } else {
        expect(await record(effect, NOW, notice)).toMatchObject({ classification: "pending" });
        expect(await chatRows(effect.taskId)).toEqual([]);
        await rearmEffect(db, effect.id);
        expect((await row(effect.id)).failureNotice).toEqual(notice);
        if (writer === "fail") {
          await db.update(runtimes).set({ connectionLeaseAt: at(RETRY_GIVE_UP_MS - 1) });
          const retried = await claim(effect.id, at(RETRY_GIVE_UP_MS - 1));
          expect(await record(retried, at(RETRY_GIVE_UP_MS), notice)).toMatchObject({
            classification: "dead",
          });
          expect(await record(retried, at(RETRY_GIVE_UP_MS), notice)).toEqual({
            outcome: "lost_lease",
          });
        } else {
          expect(
            await claimEffects(db, {
              effectIds: [effect.id],
              limit: 1,
              now: at(RETRY_GIVE_UP_MS),
            }),
          ).toEqual([]);
        }
      }
      expect(await chatRows(effect.taskId)).toEqual([
        {
          dedupeKey: `effect-failure:${effect.id}:base_branch`,
          payload: {
            type: "SystemExternalFailed",
            operation: "base_branch",
            reason: validationText,
          },
        },
      ]);
    });

    it("stays silent for missing owners, non-opted kills and rolled-back deaths", async () => {
      const { add } = await seedProviderEffect("base_branch_provision");
      const absent = await add(true);
      vi.spyOn(forgeChatFailureStages, "forgeChatFailureOwner").mockResolvedValue(null);
      const absentRef = { id: absent.id, leaseToken: must(absent.leaseToken, "lease") };
      await killEffect(db, absentRef, "owner stale", notice);
      allowCurrentOwner();
      const silent = await add(true);
      await killEffect(
        db,
        { id: silent.id, leaseToken: must(silent.leaseToken, "lease") },
        "stale",
      );
      const rollback = await add(true);
      const leaseToken = must(rollback.leaseToken, "lease");
      await expect(
        db.transaction(async (tx) => {
          await killEffect(tx, { id: rollback.id, leaseToken }, "diagnostic", notice);
          throw new Error("rollback terminal settlement");
        }),
      ).rejects.toThrow("rollback terminal settlement");
      expect((await row(rollback.id)).state).toBe("leased");
      expect(await chatRows(absent.taskId)).toEqual([]);
    });

    it("reports one blocked notice per cause episode, never the regular notice for that death", async () => {
      allowCurrentOwner();
      const { add } = await seedProviderEffect("base_branch_provision");
      const effect = await add(true);
      const block = async (leased: typeof effect, now: Date) => {
        const admission = must(
          await db.transaction((tx) => prepareExternalEffectAdmission(tx, leased, now)),
          "admission",
        );
        registerExternalWorkKind(admission.key.workKind, externalEffectHooks);
        const input = {
          effect: leased,
          leaseToken: must(leased.leaseToken, "lease"),
          reconciliation: null,
          now,
          error: "private",
          external: externalFailureReport(
            admission,
            new GitProviderError("private", 403, "forbidden"),
          ),
          chatFailure: notice,
        };
        expect(await failEffect(db, input)).toMatchObject({ classification: "dead" });
        expect(await failEffect(db, input)).toEqual({ outcome: "lost_lease" });
        return must((await db.select().from(externalFailureCauses))[0], "cause");
      };
      const first = await block(effect, NOW);
      expect(await chatRows(effect.taskId)).toHaveLength(1);
      await clearExternalFailureCauses(
        db,
        { accountId: first.accountId, causeId: first.id },
        "test_retry",
      );
      const second = await block(await claim(effect.id, at(2)), at(2));
      expect(second.id).toBe(first.id);
      expect(second.episode).not.toBe(first.episode);
      expect(await chatRows(effect.taskId)).toEqual(
        expect.arrayContaining(
          [first, second].map(({ id, episode }) => ({
            dedupeKey: `effect-blocked:${effect.id}:${id}:${String(episode)}`,
            payload: { type: "SystemExternalFailed", operation: "base_branch", reason: accessText },
          })),
        ),
      );
      expect(await chatRows(effect.taskId)).toHaveLength(2);
    });

    it.each([
      {
        status: 403,
        errorClass: "forbidden",
        publicCode: "permission_denied",
        reason: accessText,
        diagnosis: "Token cannot create the base branch",
      },
      {
        status: 503,
        errorClass: "transient",
        publicCode: "provider_unavailable",
        reason:
          "The forge did not respond after repeated retries. Check the forge's status, then retry",
        diagnosis: "Forge is temporarily unavailable",
      },
    ] as const)(
      "uses the current HTTP $status diagnostic and matching copy when settlement blocks a forge effect",
      async ({ status, errorClass, publicCode, reason, diagnosis }) => {
        const { add } = await seedProviderEffect("base_branch_provision");
        const effect = await add(true);
        const admission = (now: Date) =>
          db.transaction((tx) => prepareExternalEffectAdmission(tx, effect, now));
        const error = new GitProviderError("unselected provider body", status, errorClass, {
          publicCode,
          wireProvider: "github",
          wireDetail: { providerClass: errorClass, httpStatus: status, message: diagnosis },
        });
        if (status === 503) {
          const firstAt = at(1 - RETRY_GIVE_UP_MS);
          const first = must(await admission(firstAt), "first admission");
          const cause = await recordExternalFailure(db, externalFailureReport(first, error), {
            now: firstAt,
          });
          expect(cause?.blockedAt).toBeNull();
        }
        const ready = must(await admission(NOW), "send admission");
        expect(ready.blocked).toBe(false);
        const external = externalFailureReport(ready, error);
        const result = await failEffect(db, {
          effect,
          leaseToken: must(effect.leaseToken, "lease"),
          reconciliation: null,
          now: at(1),
          error: "private",
          external,
          chatFailure: forgeChatFailureStages.forgeFailureNotice(
            "base_branch",
            error,
            external.failure.disposition,
          ),
        });
        expect(result).toMatchObject({ outcome: "applied", classification: "dead" });
        const cause = must((await db.select().from(externalFailureCauses))[0], "cause");
        expect(cause.blockedAt).toEqual(at(1));
        expect(await chatRows(effect.taskId)).toEqual([
          {
            dedupeKey: `effect-blocked:${effect.id}:${cause.id}:${String(cause.episode)}`,
            payload: {
              type: "SystemExternalFailed",
              operation: "base_branch",
              reason: `${reason}. GitHub said (HTTP ${status}): ${diagnosis}`,
            },
          },
        ]);
      },
    );

    it.each([false, true])(
      "uses access-only copy on a blocked claim (saved notice: %s)",
      async (saved) => {
        const { add } = await seedProviderEffect("base_branch_provision");
        const source = await add(true);
        const admission = must(
          await db.transaction((tx) => prepareExternalEffectAdmission(tx, source, NOW)),
          "admission",
        );
        const cause = await recordExternalFailure(
          db,
          externalFailureReport(admission, new GitProviderError("private", 403, "forbidden")),
          { now: NOW },
        );
        if (!cause?.blockedAt) throw new Error("missing access block");
        const candidate = await add();
        expect(candidate.failureNotice).toBeNull();
        await db
          .update(taskEffects)
          .set({
            target: "feature",
            ...(saved
              ? {
                  failureNotice: {
                    ...notice,
                    forgeDetail: {
                      provider: "github" as const,
                      httpStatus: 503,
                      providerMessage: "Previous attempt failed",
                    },
                  },
                }
              : {}),
          })
          .where(eq(taskEffects.id, candidate.id));
        await discoverBlock(candidate, NOW);
        expect(await claimEffects(db, { limit: 1, effectIds: [candidate.id], now: NOW })).toEqual(
          [],
        );
        expect((await row(candidate.id)).state).toBe("dead");
        expect(await chatRows(candidate.taskId)).toEqual([
          {
            dedupeKey: `effect-blocked:${candidate.id}:${cause.id}:${String(cause.episode)}`,
            payload: { type: "SystemExternalFailed", operation: "base_branch", reason: accessText },
          },
        ]);
      },
    );

    it("maps only a known structured ProviderOp code to public copy", () => {
      expect(providerErrorCause({ publicCode: "pr_no_commits" })).toBe("pr_no_commits");
      expect(providerErrorCause(new Error("No commits"))).toBe("unknown");
      expect(providerErrorCause({ publicCode: "private" })).toBe("unknown");
    });
  });

  it.each([
    "repository_mergeability_probe",
    "repository_lineage_probe",
    "result_member_merge",
  ] as const)(
    "preserves %s unsent proof through its reporting wrapper and dispatcher accounting",
    async (kind) => {
      const { add } = await seedProviderEffect(kind);
      const created = await add();
      const payload =
        kind === "repository_mergeability_probe"
          ? {
              projectId: "project",
              artifactId: "artifact",
              generation: "generation",
              observation: "observation",
              repoUrl: "https://github.com/o/r",
              provider: "github",
              repoId: "7",
              providerId: "pr",
              headSha: "a".repeat(40),
              branch: "feature",
              targetBranch: "main",
              agentId: 1,
            }
          : kind === "repository_lineage_probe"
            ? {
                parentEffectId: "parent",
                receiptId: "receipt",
                candidateSha: "a".repeat(40),
                targetSha: "b".repeat(40),
                mergeSha: "c".repeat(40),
                attemptId: "attempt",
              }
            : { commandRowId: "command" };
      await db
        .update(taskEffects)
        .set({
          payload,
          ...(kind === "repository_lineage_probe"
            ? { originKey: repositoryLineageProbeOrigin("receipt", "a".repeat(40), "b".repeat(40)) }
            : {}),
          attempts: 2,
          retryAttempts: 1,
          retryFirstFailedAt: at(-1000),
        })
        .where(eq(taskEffects.id, created.id));
      const before = await row(created.id);
      const claimed = must(
        (await claimEffects(db, { limit: 1, effectIds: [created.id], now: NOW }))[0],
        "claim",
      );
      const proof = new UnsentDispatchContentionError("test repository gate", "55P03");
      const select = vi.spyOn(db, "select").mockImplementationOnce(() => {
        throw proof;
      });
      const outcome = await EFFECT_HANDLERS[kind](claimed, { db });
      select.mockRestore();
      expect(outcome).toEqual({ outcome: "contention_waiting", site: proof.site });
      const counts = await runEffectSweep(db, {
        claimedEffects: [claimed],
        now: NOW,
        handlers: { ...EFFECT_HANDLERS, [kind]: () => Promise.resolve(outcome) },
      });
      expect(counts.failed).toBe(0);
      expect(await row(created.id)).toMatchObject({
        state: "pending",
        attempts: before.attempts,
        retryAttempts: before.retryAttempts,
        retryFirstFailedAt: before.retryFirstFailedAt,
      });
    },
  );

  it("preserves goal push unsent proof and retry accounting", async () => {
    const { add, fixture } = await seedProviderEffect("goal_reached_publish");
    const created = await add();
    await db
      .update(tasks)
      .set({ kind: "goal", progressPct: 100 })
      .where(eq(tasks.id, fixture.taskId));
    await db
      .update(taskStates)
      .set({ phase: "assess", assessMode: "deliverable" })
      .where(eq(taskStates.taskId, fixture.taskId));
    await db
      .update(taskEffects)
      .set({
        payload: { goalTaskId: fixture.taskId },
        attempts: 2,
        retryAttempts: 1,
        retryFirstFailedAt: at(-1000),
      })
      .where(eq(taskEffects.id, created.id));
    const before = await row(created.id);
    const claimed = must(
      (await claimEffects(db, { limit: 1, effectIds: [created.id], now: NOW }))[0],
      "claim",
    );
    const proof = new UnsentDispatchContentionError("goal push owner", "55P03");
    vi.spyOn(gitPushRequests, "runGoalPush").mockRejectedValueOnce(proof);
    const outcome = await EFFECT_HANDLERS.goal_reached_publish(claimed, { db });
    expect(outcome).toEqual({ outcome: "contention_waiting", site: proof.site });
    const counts = await runEffectSweep(db, {
      claimedEffects: [claimed],
      now: NOW,
      handlers: { ...EFFECT_HANDLERS, goal_reached_publish: () => Promise.resolve(outcome) },
    });
    expect(counts.failed).toBe(0);
    expect(await row(created.id)).toMatchObject({
      state: "pending",
      attempts: before.attempts,
      retryAttempts: before.retryAttempts,
      retryFirstFailedAt: before.retryFirstFailedAt,
    });
  });

  it("keeps base-branch provider fence contention pending without an external failure", async () => {
    const { add } = await seedProviderEffect("base_branch_provision");
    const created = await add(true);
    await db
      .update(taskEffects)
      .set({
        attempts: 2,
        retryAttempts: 1,
        retryFirstFailedAt: at(-1000),
      })
      .where(eq(taskEffects.id, created.id));
    const before = await row(created.id);
    expect(before.state).toBe("leased");
    expect(before.attemptState).toBe("claimed");
    const claimed = {
      ...before,
      state: "leased" as const,
      attemptState: "claimed" as const,
      leaseToken: must(before.leaseToken, "effect lease"),
      leaseExpiresAt: must(before.leaseExpiresAt, "effect lease expiration"),
    };
    const proof = new UnsentDispatchContentionError("base branch owner", "55P03");
    vi.spyOn(runtimePinning, "ensureSelectedBaseBranchAvailable").mockRejectedValueOnce(proof);
    const outcome = await EFFECT_HANDLERS.base_branch_provision(claimed, { db });
    expect(outcome).toEqual({ outcome: "contention_waiting", site: proof.site });
    const counts = await runEffectSweep(db, {
      claimedEffects: [claimed],
      now: NOW,
      handlers: { ...EFFECT_HANDLERS, base_branch_provision: () => Promise.resolve(outcome) },
    });
    expect(counts.failed).toBe(0);
    expect(await row(created.id)).toMatchObject({
      state: "pending",
      attempts: before.attempts - 1,
      retryAttempts: before.retryAttempts,
      retryFirstFailedAt: before.retryFirstFailedAt,
    });
    expect(await db.select().from(externalFailureCauses)).toEqual([]);
  });

  it.each([
    ["result_publish", "ambiguous"],
    ["result_publish", "unknown"],
    ["result_publish", "wait"],
    ["result_member_merge", "ambiguous"],
    ["result_member_merge", "unknown"],
    ["result_member_merge", "wait"],
  ] as const)("keeps %s %s reconciliation on its domain retry clock", async (kind, disposition) => {
    const { add } = await seedProviderEffect(kind);
    const created = await add(true);
    await db
      .update(taskEffects)
      .set({ retryAttempts: 2, retryFirstFailedAt: at(-1000) })
      .where(eq(taskEffects.id, created.id));
    const effect = await row(created.id);
    const admission = must(
      await db.transaction((tx) => prepareExternalEffectAdmission(tx, effect, NOW)),
      "reconciliation admission",
    );
    const report = externalFailureReport(admission, new GitProviderError("", null, "ambiguous"));
    await failEffect(db, {
      effect,
      leaseToken: must(effect.leaseToken, "lease"),
      error: "outcome unresolved",
      reconciliation: null,
      now: NOW,
      external: { ...report, failure: { ...report.failure, disposition } },
    });
    expect(await row(effect.id)).toMatchObject({
      state: "pending",
      retryAttempts: 3,
      retryFirstFailedAt: at(-1000),
      retryNotBefore: at(4000),
      retryGaveUpAt: null,
      retryLastError: "outcome unresolved",
      ambiguousAt: null,
    });
    expect(await db.select().from(externalFailureCauses)).toEqual([]);
  });

  it.each(providerEffects)(
    "dead-settles an expired blocked %s claimant without another claim",
    async (kind) => {
      const { add } = await seedProviderEffect(kind);
      const effect = await add(true);
      const admission = must(
        await db.transaction((tx) => prepareExternalEffectAdmission(tx, effect, NOW)),
        "admission",
      );
      await recordExternalFailure(
        db,
        externalFailureReport(admission, new GitProviderError("private", 403, "forbidden")),
        { now: NOW },
      );
      expect((await row(effect.id)).state).toBe("leased");
      await db
        .update(taskEffects)
        .set({ leaseExpiresAt: at(-1) })
        .where(eq(taskEffects.id, effect.id));
      const result = await sweepExpiredLeases(db, { now: NOW });
      expect(result.rearmed).toBe(0);
      expect(await row(effect.id)).toMatchObject({
        state: "dead",
        retryLastError: "external_cause_blocked",
        lastError: "external_cause_blocked",
        leaseToken: null,
        leaseExpiresAt: null,
      });
      expect(await claimEffects(db, { effectIds: [effect.id], limit: 1, now: at(1) })).toEqual([]);
    },
  );

  it("retains a blocked expired owner's link when repository selection changes", async () => {
    const { fixture, add } = await seedProviderEffect("commit_artifact_reconcile");
    const effect = await add(true);
    const admission = must(
      await db.transaction((tx) => prepareExternalEffectAdmission(tx, effect, NOW)),
      "admission",
    );
    await recordExternalFailure(
      db,
      externalFailureReport(admission, new GitProviderError("private", 403, "forbidden")),
      { now: NOW },
    );
    await db
      .update(projectGitRemotes)
      .set({ forgeRepoId: "456" })
      .where(eq(projectGitRemotes.projectId, fixture.projectId));
    await db
      .update(taskEffects)
      .set({ leaseExpiresAt: at(-1) })
      .where(eq(taskEffects.id, effect.id));
    await sweepExpiredLeases(db, { now: NOW });
    expect(await row(effect.id)).toMatchObject({
      state: "dead",
      retryLastError: "external_cause_blocked",
    });
  });

  it("materializes a shared cause deadline while recovering an expired claimant", async () => {
    const { add } = await seedProviderEffect("provider_merge_reconcile");
    const effect = await add(true);
    const admission = must(
      await db.transaction((tx) => prepareExternalEffectAdmission(tx, effect, NOW)),
      "admission",
    );
    await recordExternalFailure(
      db,
      externalFailureReport(admission, new GitProviderError("private", 503, "transient")),
      { now: NOW },
    );
    await sweepExpiredLeases(db, { now: at(RETRY_GIVE_UP_MS) });
    expect(await row(effect.id)).toMatchObject({
      state: "dead",
      retryLastError: "external_cause_blocked",
    });
    expect(
      must((await db.select().from(externalFailureCauses))[0], "cause").blockedAt,
    ).not.toBeNull();
  });

  it.each(providerEffects)(
    "blocks %s on first access failure, settles siblings and gates new origins",
    async (kind) => {
      const { add } = await seedProviderEffect(kind);
      const effect = await add(true);
      const sibling = await add();
      const admission = must(
        await db.transaction((tx) => prepareExternalEffectAdmission(tx, effect, NOW)),
        "admission",
      );
      registerExternalWorkKind(admission.key.workKind, externalEffectHooks);
      await failEffect(db, {
        effect,
        leaseToken: must(effect.leaseToken, "lease"),
        reconciliation: null,
        now: NOW,
        error: "safe access failure",
        external: externalFailureReport(
          admission,
          new GitProviderError("private", 403, "forbidden"),
        ),
      });
      expect(await row(effect.id)).toMatchObject({
        state: "dead",
        retryLastError: "external_cause_blocked",
      });
      await discoverBlock(sibling, NOW);
      expect(await row(sibling.id)).toMatchObject({
        state: "dead",
        retryLastError: "external_cause_blocked",
      });
      const fresh = await add();
      await discoverBlock(fresh, NOW);
      expect(await claimEffects(db, { effectIds: [fresh.id], limit: 1, now: NOW })).toEqual([]);
      expect((await row(fresh.id)).state).toBe("dead");
      const links = await db.select().from(externalFailureBlockedWork);
      expect(links.map((link) => link.workId)).toEqual(
        expect.arrayContaining([effect.id, sibling.id, fresh.id]),
      );
      expect(links.every((link) => link.taskId === effect.taskId)).toBe(true);
      expect(
        (await db.select().from(externalFailureCauses)).filter((cause) => cause.blockedAt !== null),
      ).toHaveLength(1);
    },
  );

  it.each(providerEffects)("settles %s unit errors without blocking sibling work", async (kind) => {
    const { add } = await seedProviderEffect(kind);
    const effect = await add(true);
    const sibling = await add();
    const admission = must(
      await db.transaction((tx) => prepareExternalEffectAdmission(tx, effect, NOW)),
      "admission",
    );
    registerExternalWorkKind(admission.key.workKind, externalEffectHooks);
    await failEffect(db, {
      effect,
      leaseToken: must(effect.leaseToken, "lease"),
      reconciliation: null,
      now: NOW,
      error: "unit missing",
      external: externalFailureReport(admission, new GitProviderError("private", 404, "not_found")),
    });
    expect((await row(effect.id)).state).toBe("dead");
    expect((await row(sibling.id)).state).toBe("pending");
    expect(
      (await db.select().from(externalFailureCauses)).every(
        (cause) => cause.blockedAt === null && cause.firstFailedAt === null,
      ),
    ).toBe(true);
  });

  it.each(providerEffects)("caps %s from the cause clock across new origins", async (kind) => {
    const { add } = await seedProviderEffect(kind);
    const effect = await add(true);
    const admission = must(
      await db.transaction((tx) => prepareExternalEffectAdmission(tx, effect, NOW)),
      "admission",
    );
    registerExternalWorkKind(admission.key.workKind, externalEffectHooks);
    await failEffect(db, {
      effect,
      leaseToken: must(effect.leaseToken, "lease"),
      reconciliation: null,
      now: NOW,
      error: "temporary",
      external: externalFailureReport(admission, new GitProviderError("private", 503, "transient")),
    });
    const later = await add();
    await db.transaction((tx) => prepareExternalEffectAdmission(tx, later, at(60_000)));
    expect((await row(later.id)).retryFirstFailedAt).toEqual(NOW);
    expect(
      await db.transaction((tx) => prepareExternalEffectAdmission(tx, later, at(RETRY_GIVE_UP_MS))),
    ).toMatchObject({ blocked: true });
    await discoverBlock(later, at(RETRY_GIVE_UP_MS));
    await discoverBlock(await row(effect.id), at(RETRY_GIVE_UP_MS));
    expect((await row(later.id)).state).toBe("dead");
    expect((await row(effect.id)).state).toBe("dead");
  });

  it.each(["base_branch_provision", "result_member_merge"] as const)(
    "removes %s repository runtime demand after external settlement",
    async (kind) => {
      const { fixture, add } = await seedProviderEffect(kind);
      const runtime = await createTestRuntime(db, {
        accountId: fixture.accountId,
        assigneeUserId: fixture.userId,
      });
      await db
        .update(tasks)
        .set({ runtimeId: runtime.runtimeId })
        .where(eq(tasks.id, fixture.taskId));
      const effect = await add(true);
      const admission = must(
        await db.transaction((tx) => prepareExternalEffectAdmission(tx, effect, NOW)),
        "admission",
      );
      await failEffect(db, {
        effect,
        leaseToken: must(effect.leaseToken, "lease"),
        error: "access",
        reconciliation: null,
        now: NOW,
        external: externalFailureReport(
          admission,
          new GitProviderError("private", 403, "forbidden"),
        ),
      });
      expect(await hasRuntimeDueWork(db, runtime.runtimeId, NOW)).toBe(false);
    },
  );

  it("resets a cleared external operation's clock without resetting internal retry episodes", async () => {
    expect(
      externalEffectRetryOperation(externalEffectRetryError("forge_branch_write:checkBranch")),
    ).toBe("forge_branch_write:checkBranch");
    expect(externalEffectRetryOperation("internal bookkeeping failure")).toBeNull();
    expect(externalEffectRetryOperation("external_operation:invalid")).toBeNull();
    const { add } = await seedProviderEffect("base_branch_provision");
    const effect = await add(true);
    const admission = must(
      await db.transaction((tx) => prepareExternalEffectAdmission(tx, effect, NOW)),
      "admission",
    );
    await failEffect(db, {
      effect,
      leaseToken: must(effect.leaseToken, "lease"),
      error: "temporary",
      reconciliation: null,
      now: NOW,
      external: externalFailureReport(admission, new GitProviderError("private", 503, "transient")),
    });
    await clearExternalFailureCauses(
      db,
      {
        accountId: admission.key.accountId,
        causeId: must(
          (await externalCauseGate(db, admission.key, { now: NOW })).causeId,
          "recorded cause id",
        ),
      },
      "test_success",
    );
    const reset = await row(effect.id);
    await db.transaction((tx) => prepareExternalEffectAdmission(tx, reset, NOW));
    expect((await row(effect.id)).retryFirstFailedAt).toBeNull();
    await db
      .update(taskEffects)
      .set({ retryFirstFailedAt: NOW, retryLastError: "internal bookkeeping failure" })
      .where(eq(taskEffects.id, effect.id));
    const internal = await row(effect.id);
    await db.transaction((tx) => prepareExternalEffectAdmission(tx, internal, NOW));
    expect((await row(effect.id)).retryFirstFailedAt).toEqual(NOW);
  });

  it.each([null, "provider_merge_unresolved", "internal bookkeeping failure"])(
    "does not externalize an unattributed retry clock (%s) or add claim statements",
    async (retryLastError) => {
      const { add } = await seedProviderEffect("provider_merge_reconcile");
      const effect = await add();
      // A non-external owner with the same domain retry clock is the claim baseline.
      await db
        .update(taskEffects)
        .set({ effectKind: "task_data_purge", retryFirstFailedAt: at(-1000), retryLastError })
        .where(eq(taskEffects.id, effect.id));
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(pglite, counter);
      try {
        await claimEffects(db, { now: NOW, limit: 1 });
        const healthy = counter.counts();
        await db
          .update(taskEffects)
          .set({
            state: "pending",
            effectKind: "provider_merge_reconcile",
            leaseToken: null,
            leaseExpiresAt: null,
            retryFirstFailedAt: at(-1000),
            retryLastError,
            availableAt: NOW,
          })
          .where(eq(taskEffects.id, effect.id));
        counter.reset();
        expect(await claimEffects(db, { now: NOW, limit: 1 })).toHaveLength(1);
        expect(counter.counts()).toEqual(healthy);
        expect(await db.select().from(externalFailureCauses)).toEqual([]);
        expect((await row(effect.id)).retryFirstFailedAt).toEqual(at(-1000));
      } finally {
        restore();
      }
    },
  );

  it("seeds attributable history only for its failed operation", async () => {
    const { add } = await seedProviderEffect("result_member_merge");
    const effect = await add(true);
    await db
      .update(taskEffects)
      .set({
        retryFirstFailedAt: NOW,
        retryLastError: externalEffectRetryError("forge_merge:mergePullRequest"),
      })
      .where(eq(taskEffects.id, effect.id));
    const rowEffect = await row(effect.id);
    await db.transaction((tx) => prepareExternalEffectAdmission(tx, rowEffect, NOW));
    const causes = await db.select().from(externalFailureCauses);
    expect(causes).toHaveLength(1);
    expect(causes[0]).toMatchObject({
      workKind: "forge_merge:mergePullRequest",
      firstFailedAt: NOW,
    });
  });

  it("starts an external episode at its own failure after domain retry history", async () => {
    const { add } = await seedProviderEffect("provider_merge_reconcile");
    const effect = await add(true);
    await db
      .update(taskEffects)
      .set({
        retryFirstFailedAt: at(-RETRY_GIVE_UP_MS),
        retryLastError: "domain_retry",
      })
      .where(eq(taskEffects.id, effect.id));
    const current = await row(effect.id);
    const admission = must(await prepareExternalEffectAdmission(db, current, NOW), "admission");
    expect(admission.firstFailedAt).toBeNull();
    await failEffect(db, {
      effect: current,
      leaseToken: must(current.leaseToken, "lease"),
      error: "temporary",
      reconciliation: null,
      now: NOW,
      external: externalFailureReport(admission, new GitProviderError("private", 503, "transient")),
    });
    expect((await row(effect.id)).retryFirstFailedAt).toEqual(NOW);
    const causes = await db.select().from(externalFailureCauses);
    expect(causes).toHaveLength(1);
    expect(causes[0]).toMatchObject({
      workKind: "provider_merge_reconcile:getPullRequest",
      firstFailedAt: NOW,
      blockedAt: null,
    });
  });

  it("retains the innermost failure operation only within its effect attempt", async () => {
    const { add } = await seedProviderEffect("base_branch_provision");
    const effect = await add(true);
    const key = must(await prepareExternalEffectAdmission(db, effect, NOW), "operation key").key;
    const error = new GitProviderError("private", 403, "forbidden");
    await withExternalEffect(db, effect, async () => {
      await prepareEffectExternalOperation("pushBranch", key.credentialKey, undefined, {
        recordedKey: true,
      });
      const merge = must(await effectExternalFailure(error, "pushBranch"), "merge report");
      const outer = await effectExternalFailure(error, "checkBranch");
      expect(merge.admission.key.workKind).toBe("forge_branch_write:pushBranch");
      expect(outer).toBe(merge);
    });
    await withExternalEffect(db, effect, async () => {
      await prepareEffectExternalOperation("checkBranch", key.credentialKey, undefined, {
        recordedKey: true,
      });
      const next = must(await effectExternalFailure(error, "checkBranch"), "next report");
      expect(next.admission.key.workKind).toBe("forge_branch_write:checkBranch");
    });
  });

  it("keeps exact-operation success isolated and revives only same-cycle linked effects", async () => {
    const { add, selectPush } = await seedProviderEffect("base_branch_provision");
    const effect = await add(true);
    const admission = must(
      await db.transaction((tx) => prepareExternalEffectAdmission(tx, effect, NOW)),
      "admission",
    );
    const checkKey = { ...admission.key, workKind: "forge_branch_write:checkBranch" };
    const pushKey = { ...admission.key, workKind: "forge_branch_write:pushBranch" };
    const check = await externalCauseGate(db, checkKey, { now: NOW });
    const push = await externalCauseGate(db, pushKey, { now: NOW });
    await recordExternalFailure(
      db,
      externalFailureReport(check, new GitProviderError("private", 503, "transient")),
      { now: NOW },
    );
    await recordExternalFailure(
      db,
      externalFailureReport(push, new GitProviderError("private", 503, "transient")),
      { now: NOW },
    );
    const task = must(
      (await db.select().from(tasks).where(eq(tasks.id, effect.taskId)))[0],
      "goal",
    );
    const selected = await readTaskRepositoryIdentity(db, task);
    const { credential } = await prepareRemoteCredential(db, selected.ref, "push");
    await withExternalEffect(db, effect, () =>
      runEffectExternalOperation("checkBranch", credential, () =>
        Promise.resolve({ exists: true }),
      ),
    );
    const causes = await db.select().from(externalFailureCauses);
    expect(causes.find((cause) => cause.workKind === checkKey.workKind)?.firstFailedAt).toBeNull();
    expect(causes.find((cause) => cause.workKind === pushKey.workKind)?.firstFailedAt).toEqual(NOW);
    selectPush();
    const valid = await add();
    const stale = await add();
    await db
      .update(taskEffects)
      .set({ originCycle: stale.originCycle + 1 })
      .where(eq(taskEffects.id, stale.id));
    const blocked = await externalCauseGate(db, pushKey, { now: at(RETRY_GIVE_UP_MS) });
    expect(blocked.blocked).toBe(true);
    await discoverBlock(valid, at(RETRY_GIVE_UP_MS));
    await discoverBlock(stale, at(RETRY_GIVE_UP_MS));
    expect((await row(valid.id)).state).toBe("dead");
    await clearExternalFailureCauses(
      db,
      { accountId: pushKey.accountId, causeId: must(blocked.causeId, "blocked cause id") },
      "test_retry",
    );
    expect((await row(valid.id)).state).toBe("pending");
    expect((await row(stale.id)).state).toBe("dead");
  });

  it("consumes typed access failures without retrying an external effect", async () => {
    const id = await seed();
    const effect = await claim(id);
    registerExternalWorkKind("storage_delete", {
      settleOutstanding: () => Promise.resolve(),
      unblock: () => Promise.resolve(),
    });
    const admission = await externalCauseGate(
      db,
      {
        accountId: null,
        system: "storage",
        scopeKey: "storage:fixture",
        workKind: "storage_delete:DeleteObject",
        credentialKey: "storagecfg:fixture",
      },
      { now: NOW },
    );
    await failEffect(db, {
      effect,
      leaseToken: effect.leaseToken,
      error: "fixed",
      reconciliation: null,
      now: NOW,
      external: externalFailureReport(admission, new GitProviderError("", 403, "forbidden")),
    });
    expect(await row(id)).toMatchObject({
      state: "dead",
      retryGaveUpAt: NOW,
      retryLastError: "external_cause_blocked",
    });
    expect(await claimEffects(db, { limit: 1, now: at(1000), effectIds: [id] })).toEqual([]);
  });
  it("gates new effects on an already blocked cause and refuses stale-owner unblock", async () => {
    registerExternalWorkKind("storage_delete", {
      settleOutstanding: () => Promise.resolve(),
      unblock: () => Promise.resolve(),
    });
    const key = {
      accountId: null,
      system: "storage" as const,
      scopeKey: "storage:fixture",
      workKind: "storage_delete:DeleteObject",
      credentialKey: "storagecfg:fixture",
    };
    const admission = await externalCauseGate(db, key, { now: NOW });
    const { recordExternalFailure } = await import("@/server/external-failure");
    await recordExternalFailure(
      db,
      externalFailureReport(admission, new GitProviderError("", 403, "forbidden")),
      { now: NOW },
    );
    const id = await seed();
    const unregister = registerExternalEffectAdmission("task_data_purge", (tx, row, now) =>
      externalCauseGate(tx, key, { now, firstFailedAt: row.retryFirstFailedAt }),
    );
    try {
      expect(await claimEffects(db, { limit: 1, now: NOW, effectIds: [id] })).toEqual([]);
      expect(await row(id)).toMatchObject({
        state: "dead",
        retryLastError: "external_cause_blocked",
      });
      expect(await db.transaction((tx) => unblockExternalEffect(tx, id, NOW))).toBe(false);
      expect((await row(id)).state).toBe("dead");
    } finally {
      unregister();
    }
  });
  it("backs off from 1s to 300s with a separate persisted counter and resets on success", async () => {
    const id = await seed();
    await db.update(taskEffects).set({ attempts: 4096 }).where(eq(taskEffects.id, id));
    let now = NOW;
    for (const [index, delay] of [
      1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 300000, 300000,
    ].entries()) {
      const effect = await claim(id, now);
      await failEffect(db, {
        effect,
        leaseToken: effect.leaseToken,
        error: "transient",
        reconciliation: null,
        now,
      });
      const next = new Date(now.getTime() + delay);
      expect(await row(id)).toMatchObject({
        state: "pending",
        retryAttempts: index + 1,
        retryFirstFailedAt: NOW,
        retryNotBefore: next,
        availableAt: next,
      });
      await rearmEffect(db, id, { availableAt: NOW, reset: true, now });
      expect((await row(id)).availableAt).toEqual(next);
      expect(
        await claimEffects(db, { effectIds: [id], limit: 1, now: new Date(next.getTime() - 1) }),
      ).toEqual([]);
      now = next;
    }
    const effect = await claim(id, now);
    await completeEffect(db, effect);
    expect(await row(id)).toMatchObject({
      state: "succeeded",
      retryAttempts: 0,
      retryFirstFailedAt: null,
      retryNotBefore: null,
      retryGaveUpAt: null,
      retryLastError: null,
    });
  });

  it("counts repeated unavailable-runtime deferral and gives up at 24h under its token", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const id = await seed();
    for (const [time, delay] of [
      [0, 1000],
      [1000, 2000],
      [3000, 4000],
    ] as const) {
      const effect = await claim(id, at(time));
      await deferEffectWithoutAttempt(db, {
        effect,
        leaseToken: effect.leaseToken,
        reason: "runtime unavailable",
        now: at(time),
      });
      expect((await row(id)).availableAt).toEqual(at(time + delay));
    }
    const effect = await claim(id, at(RETRY_GIVE_UP_MS - 1));
    const result = await deferEffectWithoutAttempt(db, {
      effect,
      leaseToken: effect.leaseToken,
      reason: "runtime unavailable",
      now: at(RETRY_GIVE_UP_MS),
    });
    expect(result).toMatchObject({
      outcome: "applied",
      classification: "dead",
      effect: {
        leaseToken: null,
        leaseExpiresAt: null,
        retryGaveUpAt: at(RETRY_GIVE_UP_MS),
        retryLastError: "runtime unavailable",
      },
    });
    expect(await rearmEffect(db, id, { availableAt: NOW, reset: true })).toEqual([]);
    expect(
      await deferEffectWithoutAttempt(db, {
        effect,
        leaseToken: effect.leaseToken,
        reason: "again",
        now: at(RETRY_GIVE_UP_MS),
      }),
    ).toEqual({ outcome: "lost_lease" });
    expect(warn).toHaveBeenCalledOnce();
  });

  it("settles exhaustion at claim without another business attempt", async () => {
    const id = await seed();
    const effect = await claim(id);
    await failEffect(db, {
      effect,
      leaseToken: effect.leaseToken,
      error: "diagnostic",
      reconciliation: null,
      now: NOW,
    });
    expect(
      await claimEffects(db, { effectIds: [id], limit: 1, now: at(RETRY_GIVE_UP_MS) }),
    ).toEqual([]);
    expect(await row(id)).toMatchObject({
      state: "dead",
      attempts: 1,
      retryGaveUpAt: at(RETRY_GIVE_UP_MS),
      retryLastError: "diagnostic",
    });
  });

  it("never leases exhausted effects beyond the settlement batch limit", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const id = await seed();
      ids.push(id);
      await db
        .update(taskEffects)
        .set({ retryAttempts: 1, retryFirstFailedAt: NOW, retryNotBefore: at(1000) })
        .where(eq(taskEffects.id, id));
    }
    expect(
      await claimEffects(db, { effectIds: ids, lane: "db", limit: 4, now: at(RETRY_GIVE_UP_MS) }),
    ).toEqual([]);
    const effects = await Promise.all(ids.map(row));
    expect(effects.every((effect) => effect.state !== "leased" && effect.attempts === 0)).toBe(
      true,
    );
    await claimEffects(db, { effectIds: ids, lane: "db", limit: 4, now: at(RETRY_GIVE_UP_MS) });
    for (const effect of await Promise.all(ids.map(row))) {
      expect(effect).toMatchObject({ state: "dead", attempts: 0 });
    }
  });

  it("charges an expired lease once and gives up at recovery", async () => {
    const id = await seed();
    await claim(id);
    await sweepExpiredLeases(db, { now: at(30001) });
    expect(await row(id)).toMatchObject({
      state: "pending",
      retryAttempts: 1,
      retryFirstFailedAt: at(30001),
      availableAt: at(31001),
    });
    await sweepExpiredLeases(db, { now: at(30001) });
    expect((await row(id)).retryAttempts).toBe(1);
    await claim(id, at(31001));
    await sweepExpiredLeases(db, { now: at(30001 + RETRY_GIVE_UP_MS) });
    expect(await row(id)).toMatchObject({
      state: "dead",
      retryGaveUpAt: at(30001 + RETRY_GIVE_UP_MS),
      leaseToken: null,
    });
  });

  it("keeps dispatched manual-only effects ambiguous beyond the retry deadline", async () => {
    const id = await seed("runtime_input");
    const effect = await row(id);
    const leaseToken = must(effect.leaseToken, "lease token");
    const dispatched = await markDispatched(db, { id, leaseToken });
    if (dispatched.outcome !== "applied") throw new Error("missing dispatch marker");
    await failEffect(db, {
      effect: dispatched.effect,
      leaseToken,
      error: "unknown delivery",
      reconciliation: null,
      now: at(RETRY_GIVE_UP_MS),
    });
    expect(await row(id)).toMatchObject({
      state: "ambiguous",
      retryGaveUpAt: null,
      retryAttempts: 0,
    });
  });

  it("schedules foreign explicit-id demand at the effective retry gate", async () => {
    const id = await seed("runtime_input");
    const effect = await row(id);
    await db
      .update(taskEffects)
      .set({
        state: "pending",
        leaseToken: null,
        leaseExpiresAt: null,
        availableAt: NOW,
        retryNotBefore: at(5000),
      })
      .where(eq(taskEffects.id, id));
    expect(
      await claimEffects(db, { effectIds: [id], localSessions: [], limit: 1, now: NOW }),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(schedulerWakeups)
        .where(eq(schedulerWakeups.runtimeId, must(effect.runtimeId, "runtime"))),
    ).toMatchObject([{ dueAt: at(5000) }]);
    await db
      .delete(schedulerWakeups)
      .where(eq(schedulerWakeups.runtimeId, must(effect.runtimeId, "runtime")));
    await db
      .update(taskEffects)
      .set({ state: "dead", retryGaveUpAt: NOW })
      .where(eq(taskEffects.id, id));
    expect(
      await claimEffects(db, { effectIds: [id], localSessions: [], limit: 1, now: NOW }),
    ).toEqual([]);
    expect(await db.select().from(schedulerWakeups)).toEqual([]);
  });
});

describe("task-state-effect-sweep-lease", () => {
  /** A sweep leases each effect right before its handler runs. */

  const NOW = new Date("2030-01-02T10:00:00Z");
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterEach(async () => {
    await destroyTestDatabase(pglite);
  });

  async function seedEffects(count: number): Promise<string[]> {
    const f = await scaffoldTask(db, { withWorker: false });
    const state = must(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0],
      "task state",
    );
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const id = ulid();
      await db.insert(taskEffects).values({
        id,
        taskId: f.taskId,
        effectKind: "repository_lineage_probe",
        target: `probe-${String(index)}`,
        originCycle: state.cycle,
        // Distinct availability fixes the claim order.
        availableAt: new Date(NOW.getTime() - (count - index) * 1000),
        payload: {},
      });
      ids.push(id);
    }
    return ids;
  }

  const rows = async (ids: string[]) => {
    const found = await db.select().from(taskEffects).where(inArray(taskEffects.id, ids));
    return ids.map((id) =>
      must(
        found.find((row) => row.id === id),
        "effect",
      ),
    );
  };

  it("settles an effect queued behind a handler slower than the claim lease", async () => {
    const [slowId, fastId] = await seedEffects(2);
    if (!slowId || !fastId) throw new Error("effects not seeded");
    let clock = NOW;
    const ran: string[] = [];
    const recovery: Awaited<ReturnType<typeof sweepExpiredLeases>>[] = [];

    const result = await runEffectSweep(db, {
      effectIds: [slowId, fastId],
      kinds: ["repository_lineage_probe"],
      now: () => Promise.resolve(clock),
      handlers: {
        ...EFFECT_HANDLERS,
        repository_lineage_probe: async (effect) => {
          ran.push(effect.id);
          if (effect.id === slowId) {
            // The slow handler outlives the claim lease while the recovery job
            // keeps polling at the advanced clock.
            clock = new Date(NOW.getTime() + (EFFECT_LEASE_TTL_SECONDS + 10) * 1000);
            recovery.push(await sweepExpiredLeases(db, { now: clock }));
          }
          return { outcome: "succeeded" as const };
        },
      },
    });

    expect(ran).toEqual([slowId, fastId]);
    // Only the slow handler's own lease expired; the queued effect held none.
    expect(recovery).toEqual([expect.objectContaining({ inspected: 1, rearmed: 1 })]);
    expect(result).toMatchObject({ claimed: 2, completed: 1, lostLease: 1 });
    const [slow, fast] = await rows([slowId, fastId]);
    expect(slow).toMatchObject({
      state: "pending",
      lastError: "effect lease expired before completion",
    });
    expect(fast).toMatchObject({
      state: "succeeded",
      attempts: 1,
      retryAttempts: 0,
      lastError: null,
    });
  });

  it("leaves effects beyond the sweep limit pending and unattempted", async () => {
    const ids = await seedEffects(3);
    const result = await runEffectSweep(db, {
      effectIds: ids,
      kinds: ["repository_lineage_probe"],
      limit: 2,
      now: NOW,
      handlers: {
        ...EFFECT_HANDLERS,
        repository_lineage_probe: () => Promise.resolve({ outcome: "succeeded" as const }),
      },
    });

    expect(result).toMatchObject({ claimed: 2, completed: 2 });
    expect((await rows(ids)).map((row) => [row.state, row.attempts])).toEqual([
      ["succeeded", 1],
      ["succeeded", 1],
      ["pending", 0],
    ]);
  });

  it("runs an effect its own handler re-arms at most once per sweep", async () => {
    const [id] = await seedEffects(1);
    if (!id) throw new Error("effect not seeded");
    let calls = 0;
    const result = await runEffectSweep(db, {
      effectIds: [id],
      kinds: ["repository_lineage_probe"],
      now: NOW,
      handlers: {
        ...EFFECT_HANDLERS,
        repository_lineage_probe: async (effect) => {
          calls += 1;
          await db
            .update(taskEffects)
            .set({ state: "pending", leaseToken: null, leaseExpiresAt: null, attemptState: null })
            .where(eq(taskEffects.id, effect.id));
          return { outcome: "retry_scheduled" as const };
        },
      },
    });

    expect(calls).toBe(1);
    expect(result.claimed).toBe(1);
  });
});
