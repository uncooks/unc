import { randomUUID } from "node:crypto";
import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import type { JsonObject } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  accountIntegrationProjects,
  forgeCiHeadStates,
  gitPushRequests,
  integrationInbox,
  pendingAgentInputs,
  projectGitRemotes,
  runtimes,
  tasks,
} from "@/server/db/schema";
import { gitHubCheckRunSettlement } from "@/server/git/ci-settlement";
import {
  connectRemoteForgeAutomation,
  getRemoteForgeAutomationStatus,
} from "@/server/integrations/forge/automation";
import { createForgeMachine } from "@/server/integrations/forge/machine";
import { integrationAccessChanged } from "@/server/integrations/forge/machine-access";
import { CI_KEY } from "@/server/integrations/forge/machine-inbox";
import { createForgeMachineJobs } from "@/server/integrations/forge/machine-jobs";
import { createLoop, publishLoopRevision } from "@/server/integrations/routing/loop-publication";
import {
  prepareLoopCreation,
  prepareLoopRevision,
} from "@/server/integrations/routing/metadata-authority";
import { createStagedForgeDeliveryJob } from "@/server/integrations/routing/processor";
import { PINNED_GITLAB_CI, readCommitChecksValueSchema } from "@/server/runtime/protocol";
import { type DueWorkJob, executeDueWorkItem } from "@/server/scheduler/due-work";
import { runTasklessExpiry } from "@/server/scheduler/taskless-expiry";
import { scaffoldTask } from "./fixtures";
import { forgeAutomationChoices, ingestForgeFixture } from "./forge-routing";
import { seedTestGitPat } from "./secrets";

type Provider = "github" | "gitlab";
type Conclusion = "success" | "failure" | "cancelled";
interface CiHookInput {
  id?: number;
  sha?: string;
  /** Null for a hook that names no ref. */
  branch?: string | null;
  tag?: boolean;
  job?: boolean;
  /** A GitLab pipeline another pipeline of the project started. */
  child?: boolean;
  /** A GitLab merge request pipeline. */
  mr?: boolean;
  conclusion?: Conclusion;
}
type Hook = Parameters<typeof ingestForgeFixture>[1];

export const LOOP_CI_HEAD = "a".repeat(40);

function required<T>(rows: T[]): T {
  if (rows[0] === undefined) throw new Error("Missing required test row");
  return rows[0];
}

/** The registered jobs that carry CI from a stored hook to a loop's task. */
export function ciLanes(db: AppDb) {
  const { jobs } = createForgeMachineJobs(
    db,
    createForgeMachine(db, { upgrade: () => Promise.resolve() }),
  );
  async function work<T>(job: DueWorkJob<T>) {
    for (const claim of await job.claim(db, { limit: 10 })) {
      const outcome = await executeDueWorkItem(job, claim);
      if ("retryable" in outcome) throw outcome.error ?? new Error(outcome.retryable);
    }
  }
  return {
    drain: (lane: string) =>
      work(required(jobs.filter((job) => job.name === `forge-pinned-${lane}`))),
    route: () => work(createStagedForgeDeliveryJob(db)),
  };
}

/** A project with one create loop on CI, whose only live task owns no commit yet. */
export async function ciLoopFixture(
  db: AppDb,
  provider: Provider,
  options: { outcome?: string; product?: "code" | "other" } = {},
) {
  const repository = {
    repoUrl: provider === "github" ? "https://github.com/o/r" : "https://gitlab.com/o/r",
    forgeRepoId: "123",
    defaultBranch: "main",
  };
  const task = await scaffoldTask(db, { withWorker: false, repository });
  const remote = required(
    await db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.projectId, task.projectId)),
  );
  const integrationId = await seedTestGitPat(db, {
    accountId: task.accountId,
    gitProvider: provider,
    origin: remote.origin,
    projectIds: [task.projectId],
    repositories: [remote],
  });
  const choices = await forgeAutomationChoices(db, task);
  await db
    .update(runtimes)
    .set({ capabilities: [...PINNED_GITLAB_CI] })
    .where(eq(runtimes.id, choices.runtimeId));
  const ref = { accountId: task.accountId, projectId: task.projectId, remoteId: remote.id };
  async function connect() {
    const { status } = await getRemoteForgeAutomationStatus(db, ref, task.userId);
    if (!status.authorityVersion) throw new Error("Exact automation not placeable");
    await connectRemoteForgeAutomation(
      db,
      {
        ...ref,
        ...choices,
        expectedAuthorityVersion: status.authorityVersion,
        expectedEpoch: status.epoch,
      },
      task.userId,
    );
  }
  await connect();
  const definition = (connection: {
    via: "account_pat" | "installation";
    integrationId: string;
  }) => ({
    name: "Unowned CI",
    action: "create" as const,
    runAsUserId: task.userId,
    workflowId: task.workflowId,
    runtimeId: choices.runtimeId,
    trigger: {
      provider,
      eventTypes: [`${provider}.ci`],
      authorityConfig: {
        ...connection,
        repository: { host: new URL(remote.origin).host, id: remote.forgeRepoId ?? "" },
      },
      filter: { subject: { outcome: options.outcome ?? "failed" } },
    },
    config: {
      title: "Investigate CI",
      content: "{payload.failureSummary}",
      product: options.product ?? ("other" as const),
    },
  });
  const loop = await db.transaction(async (tx) => {
    const input = {
      ...definition({ via: "account_pat", integrationId }),
      projectId: task.projectId,
    };
    await prepareLoopCreation(tx, input);
    return createLoop(tx, input, task.userId);
  });
  const { drain, route } = ciLanes(db);
  const heads = () =>
    db.select().from(forgeCiHeadStates).where(eq(forgeCiHeadStates.accountId, task.accountId));
  return {
    ...task,
    ...ref,
    runtimeId: choices.runtimeId,
    loop,
    integrationId,
    drain,
    heads,
    head: async (sha = LOOP_CI_HEAD) =>
      required((await heads()).filter((row) => row.headSha === sha)),
    /** Connect the repository and its loop through another credential. */
    async moveTo(connection: Parameters<typeof definition>[0]) {
      await connect();
      await db.transaction(async (tx) => {
        const input = { ...definition(connection), loopId: loop.id };
        await prepareLoopRevision(tx, loop.id, input);
        await publishLoopRevision(tx, input, task.userId);
      });
    },
    /** A pushed branch makes the live scaffold task the owner of `sha`. */
    own: (sha = LOOP_CI_HEAD, on: AppDbOrTx = db) =>
      on.insert(gitPushRequests).values({
        id: randomUUID(),
        taskId: task.taskId,
        projectId: task.projectId,
        coordinatorAgentId: task.coordinator.id,
        runtimeId: choices.runtimeId,
        repoUrl: remote.repoUrl,
        gitProvider: provider,
        forgeRepoId: remote.forgeRepoId,
        defaultBranch: "main",
        branch: "b1",
        origin: "manual",
        timeoutSeconds: 10,
        state: "succeeded",
        headSha: sha,
        deadlineAt: new Date(),
        completedAt: new Date(),
        createdAt: new Date(),
      }),
    /** The task's CI follow-ups, delivered through their registered job. */
    async followUps() {
      await drain("delivery");
      return db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, task.taskId),
            isNotNull(pendingAgentInputs.integrationDeliveryId),
          ),
        );
    },
    revoke: () =>
      db
        .delete(accountIntegrationProjects)
        .where(eq(accountIntegrationProjects.accountIntegrationId, integrationId)),
    async restore() {
      await db.insert(accountIntegrationProjects).values({
        accountId: task.accountId,
        projectId: task.projectId,
        accountIntegrationId: integrationId,
      });
      await db.transaction((tx) => integrationAccessChanged(tx, task.accountId, [integrationId]));
    },
    /** Let time pass for the account's heads: schedule, demand and age move together. */
    age: (interval: string, { demand = true } = {}) =>
      db.execute(sql`UPDATE forge_ci_head_states SET
        created_at=created_at-${interval}::interval, due_at=due_at-${interval}::interval,
        updated_at=updated_at-${demand ? interval : "0"}::interval
        WHERE account_id=${task.accountId}`),
    expire: () => runTasklessExpiry(db),
    /** Sign and send one terminal hook, then hand its stored fact over unless told not to. */
    async hook(
      { queued = false, ...input }: CiHookInput & { queued?: boolean } = {},
      app?: string,
    ) {
      const { event, payload } = ciHook(provider, input);
      const hook: Pick<Hook, "event" | "payload" | "deliveryId" | "payloadHash"> = {
        event,
        payload,
        deliveryId: randomUUID(),
        payloadHash: "",
      };
      await ingestForgeFixture(db, {
        ...hook,
        project: { ...remote, id: task.projectId, accountId: task.accountId },
        route: app ? "app" : "project",
        fence: app ? { integrationId: app } : null,
      } as Hook);
      if (!queued) await drain("facts");
    },
    /** Make the scheduled read due now, then run it through its registered job. */
    async read() {
      await db
        .update(forgeCiHeadStates)
        .set({ dueAt: sql`clock_timestamp() - interval '1 second'`, retryNotBefore: null })
        .where(
          and(eq(forgeCiHeadStates.accountId, task.accountId), isNotNull(forgeCiHeadStates.dueAt)),
        );
      return drain("ci");
    },
    route,
    /** Events loops can see. The lane's own receipts use another connection key. */
    events: () =>
      db
        .select()
        .from(integrationInbox)
        .where(
          and(
            eq(integrationInbox.accountId, task.accountId),
            eq(integrationInbox.eventType, `${provider}.ci`),
            ne(integrationInbox.connectionKey, CI_KEY),
          ),
        ),
    receipts: () =>
      db
        .select()
        .from(integrationInbox)
        .where(
          and(
            eq(integrationInbox.accountId, task.accountId),
            eq(integrationInbox.connectionKey, CI_KEY),
          ),
        ),
    created: () =>
      db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, task.projectId), eq(tasks.title, "Investigate CI"))),
  };
}

function ciHook(
  provider: Provider,
  {
    id = 301,
    sha = LOOP_CI_HEAD,
    branch = "main",
    tag = false,
    job = false,
    child = false,
    mr = false,
    conclusion = "failure",
  }: CiHookInput,
): { event: string; payload: JsonObject } {
  if (provider === "github") {
    const run = {
      id,
      name: "tests",
      head_sha: sha,
      ...(branch !== null && { head_branch: branch }),
      status: "completed",
      conclusion,
      pull_requests: [],
    };
    return job
      ? { event: "workflow_job", payload: { action: "completed", workflow_job: run } }
      : { event: "workflow_run", payload: { action: "completed", workflow_run: run } };
  }
  const status = { success: "success", failure: "failed", cancelled: "canceled" }[conclusion];
  const ref: JsonObject = branch === null ? {} : { ref: branch };
  return job
    ? {
        event: "Job Hook",
        payload: {
          object_kind: "build",
          build_id: id + 100,
          build_name: "tests",
          build_status: status,
          pipeline_id: id,
          sha,
          tag,
          ...ref,
        },
      }
    : {
        event: "Pipeline Hook",
        payload: {
          object_kind: "pipeline",
          object_attributes: {
            id,
            status,
            sha,
            tag,
            source: mr ? "merge_request_event" : child ? "parent_pipeline" : "push",
            ...ref,
          },
          ...(mr && { merge_request: { id: 9001, iid: 7, target_project_id: 123 } }),
          builds: [],
        },
      };
}

/** The provider's complete inventory of a commit: one run or pipeline per entry. */
export function ciInventory(provider: Provider, runs: { id: number; conclusion: Conclusion }[]) {
  const failed = runs.filter((run) => run.conclusion === "failure");
  if (provider === "github") {
    const items = runs.map((run) => ({ ...run, name: `tests-${run.id}`, status: "completed" }));
    return readCommitChecksValueSchema.parse({
      status: "ok",
      items: items.map((item) => ({ ...item, id: String(item.id), kind: "run", attempt: 1 })),
      settlements: items.map((item) =>
        gitHubCheckRunSettlement({ ...item, status: "completed" as const }),
      ),
      failedJobs: failed.map(({ id }) => ({
        checkName: `tests-${id}`,
        jobId: String(id),
        name: `tests-${id}`,
      })),
    });
  }
  return readCommitChecksValueSchema.parse({
    status: "ok",
    commonPipelineIds: runs.map(({ id }) => String(id)),
    excludedTagPipelineIds: [],
    items: runs.flatMap(({ id, conclusion }) => [
      {
        kind: "pipeline",
        id: String(id),
        pipelineId: String(id),
        attempt: null,
        name: "pipeline",
        status: "completed",
        conclusion,
      },
      {
        kind: "job",
        id: String(id + 100),
        pipelineId: String(id),
        attempt: null,
        name: `tests-${id}`,
        status: "completed",
        conclusion,
      },
    ]),
    settlements: [],
    failedJobs: failed.map(({ id }) => ({
      checkName: `tests-${id}`,
      jobId: String(id + 100),
      name: `tests-${id}`,
    })),
  });
}
