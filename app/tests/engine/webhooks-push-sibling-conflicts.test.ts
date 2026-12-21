import {
  artifacts,
  events,
  integrationInbox,
  integrationInboxDeliveries,
  pendingAgentInputs,
  tasks,
} from "@/server/db/schema";
import { RuntimeGitProvider } from "@/server/git/provider";
import type { PullRequestStatus } from "@/server/git/provider-types";
import { createForgeMachine } from "@/server/integrations/forge/machine";
import { createForgeMachineJobs } from "@/server/integrations/forge/machine-jobs";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { and, eq, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import { describe, expect, it, vi } from "vitest";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { forgeGithubComment, ingestAndDrainForgeFacts } from "../helpers/forge-routing";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { seedProjectGitToken } from "../helpers/secrets";

const repoUrl = "https://github.com/o/r";
const forgeRepoId = "7";
const headSha = "a".repeat(40);
const branch = "feature";
const prUrl = `${repoUrl}/pull/173`;

function status(mergeable: boolean | null, base = "main"): PullRequestStatus {
  return {
    id: "173",
    number: 173,
    state: "open",
    webUrl: prUrl,
    mergeable,
    mergeabilityState: mergeable === null ? "checking" : "settled",
    headBranch: branch,
    headSha,
    mergeCommitSha: null,
    targetBranch: base,
    mergedAt: null,
    sourceRepositoryId: forgeRepoId,
    targetRepositoryId: forgeRepoId,
  };
}

async function seedPr(
  db: TestDb,
  opts: { terminal?: boolean; conflicted?: boolean; base?: string } = {},
) {
  const base = opts.base ?? "main";
  const s = await scaffoldTask(db, {
    withWorker: false,
    taskStatus: opts.terminal ? "completed" : "running",
    repository: { repoUrl, forgeRepoId },
  });
  await db.update(tasks).set({ baseBranch: base }).where(eq(tasks.id, s.taskId));
  await seedProjectGitToken(db, s);
  const { runtimeId } = await createTestRuntime(db, s);
  await connectTestRuntime(db, runtimeId);
  const artifactId = ulid();
  await db.insert(artifacts).values({
    seq: 1,
    id: artifactId,
    taskId: s.taskId,
    projectId: s.projectId,
    agentId: s.coordinator.id,
    type: "pr",
    title: "PR 173",
    refData: {
      providerId: "173",
      repository: { provider: "github", host: "github.com", forgeRepoId },
      headSha,
      headBranch: branch,
      providerTargetBranch: base,
      ...(opts.conflicted
        ? { merge_conflict: "true", merge_conflict_err: `Conflict with '${base}'` }
        : {}),
    },
    prNumber: 173,
    prUrl,
  });
  const machine = createForgeMachine(db, {
    upgrade: () => Promise.reject(new Error("No CI hooks")),
  });
  const { jobs } = createForgeMachineJobs(db, machine);
  const job = must(
    jobs.find((x) => x.name === "forge-pinned-delivery"),
    "registered request poll",
  );
  const read = vi
    .spyOn(RuntimeGitProvider.prototype, "getPullRequestStatus")
    .mockResolvedValue(status(null, base));
  const requests = () =>
    db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.machineKind, "request"));
  const project = {
    id: s.projectId,
    accountId: s.accountId,
    gitProvider: "github" as const,
    repoUrl,
    forgeRepoId,
    defaultBranch: "main",
  };
  return {
    read,
    requests,
    async send(event: string, payload: import("@/lib/json-value").JsonObject) {
      expect(
        await ingestAndDrainForgeFacts(db, {
          project,
          route: "project",
          event,
          payload,
          deliveryId: ulid(),
          payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
        }),
      ).toMatchObject({ outcome: "done" });
      expect(read).not.toHaveBeenCalled();
    },
    async push(ref: string, after = headSha) {
      await this.send("push", { ref: `refs/heads/${ref}`, before: "b".repeat(40), after });
    },
    claim: () => job.claim(db, { limit: 1 }),
    async run() {
      const row = must((await requests())[0], "exact request");
      expect(row).toMatchObject({ taskId: s.taskId, status: "pending" });
      await db
        .update(integrationInboxDeliveries)
        .set({ dueAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(integrationInboxDeliveries.id, row.id));
      await this.runDue();
    },
    async runDue() {
      const [claim] = await this.claim();
      await executeDueWorkItem(job, must(claim, "request claim"));
    },
    projection: async () =>
      (await db.select().from(artifacts).where(eq(artifacts.id, artifactId)))[0]?.refData,
    conflicts: () =>
      db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "WebhookMergeConflict"))),
  };
}

async function inDb(run: (db: TestDb) => Promise<void>) {
  const { db, pglite } = await createTestDatabase();
  try {
    await run(db);
  } finally {
    vi.restoreAllMocks();
    await destroyTestDatabase(pglite);
  }
}

describe("signed push ingress and pinned PR rechecks", () => {
  it("reports a conflict only after the durable request poll confirms it", () =>
    inDb(async (db) => {
      const f = await seedPr(db);
      f.read
        .mockResolvedValueOnce(status(null))
        .mockResolvedValueOnce(status(null))
        .mockResolvedValue(status(false));
      await f.push(branch);
      await f.run();
      expect(await f.conflicts()).toHaveLength(0);
      expect(await f.projection()).toMatchObject({ merge_conflict: "checking" });
      await f.run();
      expect(await f.conflicts()).toHaveLength(0);
      await f.run();
      expect(await f.conflicts()).toHaveLength(1);
      expect(f.read).toHaveBeenLastCalledWith({ number: 173 });
    }));

  it("clears the conflict marker once the exact provider request is mergeable", () =>
    inDb(async (db) => {
      const f = await seedPr(db, { conflicted: true });
      f.read.mockResolvedValue(status(true));
      await f.push(branch);
      await f.run();
      expect(await f.projection()).toMatchObject({ merge_conflict: "false" });
      expect(await f.projection()).not.toHaveProperty("merge_conflict_err");
    }));

  it("keeps a durable request due while the provider is undecided", () =>
    inDb(async (db) => {
      const f = await seedPr(db);
      await f.push(branch);
      await f.run();
      expect(await f.conflicts()).toHaveLength(0);
      expect(await f.projection()).toMatchObject({ merge_conflict: "checking" });
      expect(await f.requests()).toMatchObject([
        { status: "pending", dueAt: expect.any(Date) as Date },
      ]);
    }));

  it("commits ingress independently of a provider failure and keeps retry demand", () =>
    inDb(async (db) => {
      const f = await seedPr(db);
      f.read.mockRejectedValue(new Error("provider unavailable"));
      await f.push(branch);
      const beforeAttempt = Date.now();
      await f.run();
      expect(f.read).toHaveBeenCalledOnce();
      expect(await f.conflicts()).toHaveLength(0);
      const [retry] = await f.requests();
      expect(retry).toMatchObject({ status: "pending", claimToken: null });
      expect(retry?.dueAt?.getTime()).toBeGreaterThan(beforeAttempt);
    }));

  it("does not arm a request for a push to an unrelated branch", () =>
    inDb(async (db) => {
      const f = await seedPr(db);
      await f.push("unrelated");
      expect(await f.requests()).toEqual([]);
    }));

  it("reads a live request whose base differs from the remote default", () =>
    inDb(async (db) => {
      const f = await seedPr(db, { base: "custom-base" });
      f.read.mockResolvedValue(status(true, "custom-base"));
      await f.push(branch);
      await f.run();
      expect(f.read).toHaveBeenCalledWith({ number: 173 });
      expect(await f.projection()).toMatchObject({ merge_conflict: "false" });
    }));

  it("does not arm a request for a terminal task", () =>
    inDb(async (db) => {
      const f = await seedPr(db, { terminal: true, base: "custom-base" });
      await f.push(branch);
      expect(await f.requests()).toEqual([]);
    }));

  it("does not treat a base-branch push as evidence of a matching source branch", () =>
    inDb(async (db) => {
      const f = await seedPr(db, { base: "custom-base" });
      await f.push("custom-base", "c".repeat(40));
      await f.runDue();
      expect(f.read).toHaveBeenCalledExactlyOnceWith({ number: 173 });
      const delayed = must((await f.requests())[0], "recurring review poll");
      expect(delayed.dueAt?.getTime()).toBeGreaterThan(Date.now());
      expect(await f.claim()).toEqual([]);

      f.read.mockClear();
      f.read.mockResolvedValue(status(true, "custom-base"));
      await f.push("unrelated");
      expect(await f.requests()).toEqual([delayed]);
      await f.push("custom-base", "d".repeat(40));
      expect(await f.requests()).toMatchObject([{ id: delayed.id, status: "pending" }]);
      expect(await f.projection()).toMatchObject({ headBranch: branch, headSha });
      await f.runDue();
      expect(f.read).toHaveBeenCalledExactlyOnceWith({ number: 173 });
      expect(await f.projection()).toMatchObject({
        headBranch: branch,
        headSha,
        providerTargetBranch: "custom-base",
        merge_conflict: "false",
      });
      expect(await f.conflicts()).toEqual([]);
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
    }));
});

it("arms an exact request while recording a review comment separately for loop routing", () =>
  inDb(async (db) => {
    const f = await seedPr(db);
    const payload = forgeGithubComment();
    payload.repository = { id: 7, full_name: "o/r", html_url: repoUrl };
    payload.pull_request = {
      id: 173,
      number: 173,
      html_url: prUrl,
      head: { ref: branch, sha: headSha },
      base: { ref: "main" },
    };
    await f.send("pull_request_review_comment", payload);
    expect(await f.requests()).toMatchObject([{ status: "pending" }]);
    const inbox = await db.select().from(integrationInbox);
    expect(inbox.filter((row) => row.eventClass === "fresh")).toMatchObject([
      { provider: "github", eventType: "github.comment.created" },
    ]);
    expect(await db.select().from(pendingAgentInputs)).toEqual([]);
  }));
