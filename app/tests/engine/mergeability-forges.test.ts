import { effectLeaseRemainingMs, shortenEffectLease } from "../helpers/effect-retry-clock";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent, fetch as trustedFetch } from "undici";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  artifacts,
  events,
  integrationInboxDeliveries,
  pendingAgentInputs,
  projectGitRemotes,
  projects,
  runtimes,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import { RuntimeGitProvider } from "@/server/git/provider";
import { admitEvidence } from "@/server/integrations/forge/ci-demand";
import { createForgeMachine } from "@/server/integrations/forge/machine";
import { createForgeMachineJobs } from "@/server/integrations/forge/machine-jobs";
import { canonicalVerifiedForgeOrigin } from "@/server/git/verified-repository-owner";
import {
  applyMergeabilityStatusInTransaction,
  applyMergeabilityStatus,
  updateWebhookArtifactInTransaction,
} from "../helpers/forge-state";
import {
  MERGEABILITY_PROBE_INTERVAL_MS,
  mergeabilityEpisode,
  withMergeabilityHead,
} from "@/server/engine/mergeability-state";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { ExternalAdmissionSupersededError } from "@/server/external-failure/types";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { stubRuntimeSocketForTests } from "@/server/runtime/connection";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { handleMergeabilityProbe } from "@/server/engine/mergeability-probe";
import { pullRequestStatusSchema } from "@/server/git/schemas";
import { gitTokenBinding } from "@/lib/sealed-secret";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { ingestAndDrainForgeFacts } from "../helpers/forge-routing";
import { sealTestSecret, seedProjectGitToken } from "../helpers/secrets";
import { createFakeGithubApp } from "../helpers/fake-github-app";
import { createFakeGithubProvider } from "../helpers/fake-github-provider";
import {
  startFakeGitLabProvider,
  createFakeGitLabCertificateAuthority,
  type FakeGitLabProvider,
} from "../../e2e/helpers/fake-gitlab";
import { fakeGitLabRuntimeResults } from "../../e2e/helpers/fake-gitlab-runtime";
import { buildFakeRuntimeResult } from "../../e2e/helpers/fake-runtime";
import { TEST_SEALED_ENVELOPE } from "../fixtures/sealed-envelope";
import {
  PINNED_GITLAB_CI,
  RUNTIME_PROTOCOL_VERSION,
  gitMergeabilityResultSchema,
  type CommandAckMessage,
  type RuntimeCommandBody,
} from "@/server/runtime/protocol";

const runtime = vi.hoisted(() => ({
  send: vi.fn<
    (
      command: Extract<RuntimeCommandBody, { type: "InspectGitMergeability" }>,
    ) => Promise<CommandAckMessage>
  >(),
  fetch: vi.fn<() => Promise<void>>(),
}));
vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});

function must<T>(value: T | undefined | null): T {
  if (value == null) throw new Error("missing fixture");
  return value;
}
const gitEnv = { ...process.env, GIT_SSL_NO_VERIFY: "1", GIT_TERMINAL_PROMPT: "0" };
function git(...args: string[]) {
  return execFileSync("git", args, {
    env: gitEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe.each(["github", "gitlab"] as const)(
  "%s mergeability episodes against a stateful forge",
  (forge) => {
    let live: FakeGitLabProvider;
    let dispatcher: Agent;
    let root: string;
    let ca: ReturnType<typeof createFakeGitLabCertificateAuthority>;
    let previousCa: string | undefined;
    let database: Awaited<ReturnType<typeof createTestDatabase>>;
    beforeEach(async () => {
      database = await createTestDatabase();
      root = mkdtempSync(path.join(tmpdir(), "unc-mergeability-"));
      ca = createFakeGitLabCertificateAuthority();
      previousCa = process.env.UNC_E2E_GITLAB_CA_DIR;
      process.env.UNC_E2E_GITLAB_CA_DIR = ca.directory;
      live = await startFakeGitLabProvider();
      dispatcher = new Agent({ connect: { ca: readFileSync(ca.certificatePath, "utf8") } });
      vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
        trustedFetch(input, { ...init, dispatcher } as Parameters<typeof trustedFetch>[1]),
      );
      vi.mocked(sendRuntimeCommand).mockReset().mockImplementation(acceptRuntimeCommand);
      runtime.send.mockReset();
      runtime.fetch.mockReset();
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      await live.close();
      await dispatcher.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(ca.directory, { recursive: true, force: true });
      if (previousCa === undefined) delete process.env.UNC_E2E_GITLAB_CA_DIR;
      else process.env.UNC_E2E_GITLAB_CA_DIR = previousCa;
      await destroyTestDatabase(database.pglite);
    });

    async function fixture(conflicting = false) {
      const { db } = database;
      const repoUrl = forge === "gitlab" ? live.repoUrl : "https://github.com/acme/api";
      const seeded = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        repository: { repoUrl, forgeRepoId: "1", defaultBranch: "main" },
      });
      const { runtimeId } = await createTestRuntime(db, seeded);
      await db
        .update(runtimes)
        .set({ capabilities: [...PINNED_GITLAB_CI] })
        .where(eq(runtimes.id, runtimeId));
      const session = await connectTestRuntime(db, runtimeId);
      const [task] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskId));
      const remoteId = must(task?.remoteId);
      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, seeded.taskId));
      await seedProjectGitToken(db, seeded);

      const clone = path.join(root, "clone");
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const asyncGit = promisify(execFile);
      await asyncGit("git", ["clone", "--quiet", live.repoUrl, clone], { env: gitEnv });
      git("-C", clone, "config", "user.name", "Mergeability Test");
      git("-C", clone, "config", "user.email", "test@unc.invalid");
      git("-C", clone, "switch", "-c", "feature");
      writeFileSync(path.join(clone, "README.md"), "source change\n");
      git("-C", clone, "add", ".");
      git("-C", clone, "commit", "-qm", "source");
      const head = git("-C", clone, "rev-parse", "HEAD");
      const url = new URL(live.repoUrl);
      url.username = "x-access-token";
      url.password = "loopback-fixture-token";
      await asyncGit("git", ["-C", clone, "push", url.toString(), "feature"], { env: gitEnv });
      await trustedFetch(
        new URL("/api/v4/projects/fixture%2Frepository/merge_requests", live.repoUrl),
        {
          dispatcher,
          method: "POST",
          headers: {
            "PRIVATE-TOKEN": "loopback-fixture-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            source_branch: "feature",
            target_branch: "main",
            title: "Freshness",
          }),
        },
      );
      if (conflicting)
        await live.advanceMain({
          path: "README.md",
          content: "base change\n",
          message: "base drift",
        });
      await db
        .update(projects)
        .set({ nudgeOnMergeConflict: true })
        .where(eq(projects.id, seeded.projectId));
      await db
        .update(agents)
        .set({
          runtimeId,
          executionRepo: {
            kind: "git",
            projectId: seeded.projectId,
            repoUrl,
            effectiveRepoUrl: repoUrl,
            verifiedOwner: {
              provider: forge,
              forgeOrigin: must(canonicalVerifiedForgeOrigin(repoUrl, forge)),
              repositoryId: "1",
            },
            gitProvider: forge,
            defaultBranch: "main",
            readOnly: false,
          },
        })
        .where(eq(agents.id, seeded.coordinator.id));
      const project = {
        id: seeded.projectId,
        accountId: seeded.accountId,
        repoUrl,
        gitProvider: forge,
        forgeRepoId: "1",
        nudgeOnMergeConflict: true,
      };
      const github = createFakeGithubProvider({
        github: createFakeGithubApp(),
        db,
        accountId: seeded.accountId,
      });
      const repo = github.seedRepository(1, "acme/api");
      github.registerPat("test-pat", [1]);
      const { envelope } = await sealTestSecret(
        db,
        seeded.accountId,
        "test-pat",
        gitTokenBinding(repoUrl),
      );
      const status = {
        id: "1",
        number: 1,
        state: "open" as const,
        webUrl: repoUrl + "/pull/1",
        headSha: head,
        headBranch: "feature",
        targetBranch: "main",
        mergeCommitSha: null,
        mergedAt: null,
        mergeable: false as boolean | null,
        mergeabilityState: "settled" as "checking" | "settled" | "unknown",
      };
      const set = (
        mergeable: boolean | null,
        state: "checking" | "settled" | "unknown" = "settled",
      ) => {
        status.mergeable = mergeable;
        status.mergeabilityState = state;
        repo.pullRequests.set(1, { ...status, title: "Freshness", body: "", author: "test" });
        live.setMergeability(1, {
          mergeable: mergeable === true,
          mergeStatus: mergeable ? "can_be_merged" : "cannot_be_merged",
          detailedMergeStatus:
            state === "checking"
              ? "checking"
              : state === "unknown"
                ? "unchecked"
                : mergeable
                  ? "mergeable"
                  : "conflict",
        });
      };
      set(false);
      const read = async () => {
        const response =
          forge === "github"
            ? await github.execute({
                type: "ProviderOp",
                provider: "github",
                repoUrl,
                authScheme: "github_token",
                token: envelope,
                deadlineMs: 20000,
                op: { type: "getPullRequest", number: 1, expectedRepositoryId: "1" },
              })
            : await buildFakeRuntimeResult(
                {
                  type: "ProviderOp",
                  provider: "gitlab",
                  repoUrl,
                  authScheme: "gitlab_private_token",
                  token: TEST_SEALED_ENVELOPE,
                  deadlineMs: 20000,
                  op: { type: "getPullRequest", number: 1, expectedRepositoryId: "1" },
                },
                { ProviderOp: fakeGitLabRuntimeResults(live) },
              );
        if (!response || typeof response !== "object" || !("value" in response))
          throw new Error("provider read failed");
        const current = pullRequestStatusSchema.parse(response.value);
        return {
          ...current,
          sourceRepositoryId: current.sourceRepositoryId ?? "1",
          targetRepositoryId: current.targetRepositoryId ?? "1",
        };
      };
      const readStatus = vi
        .spyOn(RuntimeGitProvider.prototype, "getPullRequestStatus")
        .mockImplementation(read);
      const refuse = async () => {
        if (forge === "github") {
          const response = await github.execute({
            type: "ProviderOp",
            provider: "github",
            repoUrl,
            authScheme: "github_token",
            token: envelope,
            deadlineMs: 20000,
            op: {
              type: "mergePullRequest",
              number: 1,
              expectedHeadSha: head,
              expectedBaseBranch: "main",
            },
          });
          expect(response).toMatchObject({
            ok: false,
            error: { class: "merge_refused", httpStatus: 405 },
          });
        } else {
          live.refuseNextMerge({ status: 405, message: "Branch cannot be merged" });
          const response = await trustedFetch(
            new URL("/api/v4/projects/fixture%2Frepository/merge_requests/1/merge", live.repoUrl),
            {
              dispatcher,
              method: "PUT",
              headers: {
                "PRIVATE-TOKEN": "loopback-fixture-token",
                "content-type": "application/json",
              },
              body: JSON.stringify({ sha: head }),
            },
          );
          expect(response.status).toBe(405);
          await response.text();
        }
      };
      const firstStatus = await read();
      const artifact = must(
        (
          await db
            .insert(artifacts)
            .values({
              seq: 1,
              id: ulid(),
              projectId: seeded.projectId,
              taskId: seeded.taskId,
              agentId: seeded.coordinator.id,
              type: "pr",
              title: "PR",
              prNumber: 1,
              prUrl: firstStatus.webUrl,
              refData: withMergeabilityHead(
                {},
                {
                  providerId: firstStatus.id,
                  headSha: head,
                  headBranch: "feature",
                  providerTargetBranch: "main",
                  repository: { provider: forge, host: new URL(repoUrl).host, forgeRepoId: "1" },
                },
                "main",
              ),
            })
            .returning()
        )[0],
      );
      const current = async () =>
        must((await db.select().from(artifacts).where(eq(artifacts.id, artifact.id)))[0]);
      const observe = async () => {
        const snapshot = await current();
        const status = await read();
        return db.transaction((tx) =>
          applyMergeabilityStatusInTransaction(
            tx,
            project,
            snapshot,
            status.mergeable === true
              ? "mergeable"
              : status.mergeable === false
                ? "conflict"
                : "checking",
            {
              prNumber: 1,
              targetBranch: "main",
              headSha: head,
              evidence: "provider",
              mergeabilityState: status.mergeabilityState,
            },
          ),
        );
      };
      runtime.fetch.mockImplementation(async () => {
        await asyncGit("git", ["-C", clone, "fetch", "origin"], { env: gitEnv });
      });
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const command = args[1];
        if (command.type === "FetchRepo") {
          await runSendBoundary(args);
          await runtime.fetch();
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: ulid(),
            accepted: true,
          };
        }
        if (command.type === "InspectGitMergeability") {
          await runSendBoundary(args);
          return runtime.send(command);
        }
        return acceptRuntimeCommand(...args);
      });
      runtime.send.mockImplementation((command) => {
        const source = git("-C", clone, "rev-parse", "origin/feature");
        const base = git("-C", clone, "rev-parse", "origin/main");
        if (source !== command.expectedHeadSha) throw new Error("moved head");
        const merge = spawnSync("git", ["-C", clone, "merge-tree", "--write-tree", source, base]);
        if (merge.status !== 0 && merge.status !== 1) throw new Error("invalid merge");
        return Promise.resolve({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: ulid(),
          accepted: true,
          result: gitMergeabilityResultSchema.parse({
            headSha: source,
            baseSha: base,
            mergeable: merge.status === 0,
          }),
        });
      });
      const probe = async () => {
        const id = must(mergeabilityEpisode((await current()).refData)?.probeId);
        return must(
          (
            await db
              .update(taskEffects)
              .set({
                state: "leased",
                leaseToken: "probe",
                leaseExpiresAt: new Date(Date.now() + 60000),
              })
              .where(eq(taskEffects.id, id))
              .returning()
          )[0],
        );
      };
      const job = must(
        createForgeMachineJobs(
          db,
          createForgeMachine(db, {
            upgrade: () => Promise.reject(new Error("No hooks in this poll")),
          }),
        ).jobs.find((lane) => lane.name === "forge-pinned-delivery"),
      );
      const work = async () =>
        must(
          (
            await db
              .select()
              .from(integrationInboxDeliveries)
              .where(eq(integrationInboxDeliveries.machineKind, "request"))
          )[0],
        );
      const arm = async (checkingWitness = true) => {
        if (checkingWitness)
          await db.transaction((tx) =>
            applyMergeabilityStatusInTransaction(tx, project, artifact, "checking", {
              prNumber: 1,
              targetBranch: "main",
            }),
          );
        expect(
          await db.transaction((tx) =>
            admitEvidence(tx, {
              taskId: seeded.taskId,
              artifactId: artifact.id,
              sha: head,
            }),
          ),
        ).toBe(true);
      };
      const poll = async () => {
        await db
          .update(integrationInboxDeliveries)
          .set({ dueAt: sql`clock_timestamp() - interval '1 second'` })
          .where(eq(integrationInboxDeliveries.id, (await work()).id));
        const [claim] = await job.claim(db, { limit: 1 });
        await executeDueWorkItem(job, must(claim));
        expect((await work()).retryAttempts).toBe(0);
      };
      const probes = () =>
        db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "repository_mergeability_probe"));
      const endProbeInterval = async () => {
        const { refData } = await current();
        const episode = must(mergeabilityEpisode(refData));
        const probedAt = new Date(
          Date.parse(must(episode.probedAt)) - MERGEABILITY_PROBE_INTERVAL_MS,
        ).toISOString();
        await db
          .update(artifacts)
          .set({ refData: { ...refData, mergeabilityEpisode: { ...episode, probedAt } } })
          .where(eq(artifacts.id, artifact.id));
      };
      const pushTarget = async () => {
        const payload = {
          object_kind: "push",
          ref: "refs/heads/main",
          before: "b".repeat(40),
          after: must(live.branchHead("main")),
        };
        expect(
          await ingestAndDrainForgeFacts(db, {
            project,
            route: "project",
            event: forge === "github" ? "push" : "Push Hook",
            payload,
            deliveryId: ulid(),
            payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
          }),
        ).toMatchObject({ outcome: "done" });
      };
      return {
        db,
        seeded,
        project,
        artifact,
        remoteId,
        session,
        current,
        observe,
        probe,
        set,
        head,
        refuse,
        arm,
        poll,
        work,
        readStatus,
        probes,
        endProbeInterval,
        pushTarget,
      };
    }

    it.each([
      { conflicting: false, release: "interval" },
      { conflicting: false, release: "target push" },
      { conflicting: true, release: "interval" },
      { conflicting: true, release: "target push" },
    ] as const)(
      "asks Git once while the forge repeats itself, then again after $release (conflicting=$conflicting)",
      async ({ conflicting, release }) => {
        const f = await fixture(conflicting);
        await f.arm(false);
        await f.poll();
        const settled = (await f.current()).refData;
        expect(settled.merge_conflict).toBe(conflicting ? "true" : "false");
        const recorded = await f.db.select().from(events);

        await f.poll();
        f.set(null, "unknown");
        await f.poll();
        f.set(false);
        await f.poll();
        await f.poll();
        expect((await f.current()).refData).toEqual(settled);
        expect(await f.db.select().from(events)).toEqual(recorded);
        expect(await f.probes()).toHaveLength(1);

        if (release === "interval") await f.endProbeInterval();
        else await f.pushTarget();
        await f.poll();
        expect(await f.probes()).toHaveLength(2);
        expect((await f.current()).refData.merge_conflict).toBe(conflicting ? "true" : "false");
        await f.poll();
        expect(await f.probes()).toHaveLength(2);
        expect(
          await f.db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
        ).toHaveLength(conflicting ? 1 : 0);
      },
    );

    it("asks Git again when the target moved during an inspection", async () => {
      const f = await fixture();
      await f.arm(false);
      const inspect = must(runtime.send.getMockImplementation());
      runtime.send.mockImplementationOnce(async (...args) => {
        const ack = await inspect(...args);
        await live.advanceMain({
          path: "README.md",
          content: "base change\n",
          message: "base drift",
        });
        await f.pushTarget();
        await f.observe();
        expect(await f.probes()).toHaveLength(1);
        return ack;
      });
      await f.poll();
      expect(await f.probes()).toEqual([
        expect.objectContaining({
          state: "succeeded",
          result: expect.objectContaining({ mergeable: true }) as object,
        }),
      ]);
      await f.poll();
      expect(await f.probes()).toHaveLength(2);
      expect((await f.current()).refData.merge_conflict).toBe("true");
      expect(
        await f.db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
      ).toHaveLength(1);
    });

    it("keeps polling an exact checking request and can confirm the same-head conflict", async () => {
      const f = await fixture(true);
      await f.arm();
      f.set(null, "checking");
      for (let i = 0; i < 5; i++) await f.poll();
      expect(f.readStatus).toHaveBeenCalledTimes(5);
      expect((await f.work()).dueAt).not.toBeNull();
      expect((await f.current()).refData.merge_conflict).toBe("checking");
      f.set(false);
      await f.poll();
      expect((await f.current()).refData.merge_conflict).toBe("true");
      expect(
        await f.db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
      ).toHaveLength(1);
    });

    it("retains verification through repeated false polls and recovers after runtime and fetch failure", async () => {
      const f = await fixture(true);
      const fetch = must(runtime.fetch.getMockImplementation());
      runtime.fetch.mockRejectedValue(new Error("fetch temporarily unavailable"));
      await f.arm(false);
      for (let i = 0; i < 6; i++) await f.poll();
      expect(f.readStatus).toHaveBeenCalledTimes(6);
      expect((await f.work()).dueAt).not.toBeNull();
      expect(
        await f.db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
      ).toHaveLength(0);
      const probe = await f.probe();
      runtime.fetch.mockImplementation(fetch);
      runtime.send.mockClear();
      const socket = must(stubRuntimeSocketForTests(f.session.runtimeId));
      Reflect.set(socket, "readyState", WebSocket.CLOSED);
      try {
        expect(await handleMergeabilityProbe(f.db, probe)).toMatchObject({
          outcome: "retryable",
          error: "Repository runtime is disconnected",
        });
        expect(runtime.send).not.toHaveBeenCalled();
      } finally {
        Reflect.set(socket, "readyState", WebSocket.OPEN);
      }
      runtime.fetch.mockRejectedValueOnce(new Error("fetch temporarily unavailable"));
      expect(await handleMergeabilityProbe(f.db, probe)).toMatchObject({
        outcome: "retryable",
        error: "Internal server error",
        chatFailure: { stage: "mergeability_check", cause: "provider_unavailable", pushId: null },
      });
      expect(runtime.send).not.toHaveBeenCalled();
      expect((await f.current()).refData.merge_conflict).toBe("checking");
      await f.poll();
      await f.endProbeInterval();
      await f.poll();
      expect(await f.probes()).toHaveLength(1);
      expect(
        await f.db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, f.seeded.taskId), eq(events.eventType, "SystemExternalFailed")),
          ),
      ).toEqual([]);
      expect(await handleMergeabilityProbe(f.db, probe)).toMatchObject({ outcome: "settled" });
      expect((await f.current()).refData.merge_conflict).toBe("true");
      expect(
        await f.db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
      ).toHaveLength(1);
    });

    it("a forge conflict refusal admits one notice that survives its own publication push", async () => {
      const f = await fixture(true);
      await f.refuse();
      await applyMergeabilityStatus(f.db, f.project, await f.current(), "conflict", {
        prNumber: 1,
        targetBranch: "main",
        headSha: f.head,
        evidence: "refusal",
      });
      const event = must(
        (await f.db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")))[0],
      );
      await f.db.insert(artifacts).values({
        seq: 2,
        id: ulid(),
        taskId: f.seeded.taskId,
        agentId: f.seeded.coordinator.id,
        type: "branch-pushed",
        title: "publication",
        refData: { sha: f.head, branch: "feature" },
        createdAt: new Date(event.createdAt.getTime() + 1000),
      });
      await applyMergeabilityStatus(f.db, f.project, await f.current(), "conflict", {
        prNumber: 1,
        targetBranch: "main",
        headSha: f.head,
        evidence: "refusal",
      });
      expect(
        await f.db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
      ).toHaveLength(1);
      expect(
        await f.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, `merge-conflict:${event.id}`)),
      ).toEqual([expect.objectContaining({ kind: "merge_conflict_notice" })]);
    });

    it("quarantines repeated false reads after publication pre-records a repaired head; newer clean evidence fences the probe", async () => {
      const f = await fixture();
      const old = "c".repeat(40);
      await f.db
        .update(artifacts)
        .set({
          refData: withMergeabilityHead(
            {},
            {
              ...f.artifact.refData,
              headSha: old,
              merge_conflict: "true",
              merge_conflict_err: "old conflict",
            },
            "main",
          ),
        })
        .where(eq(artifacts.id, f.artifact.id));
      await f.db.transaction((tx) =>
        updateWebhookArtifactInTransaction(tx, f.artifact, "publication", (data) => ({
          ...data,
          headSha: f.head,
        })),
      );
      expect((await f.current()).refData).not.toHaveProperty("merge_conflict_err");
      for (let i = 0; i < 3; i++) await f.observe();
      expect((await f.current()).refData.merge_conflict).toBe("checking");
      expect(
        await f.db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
      ).toHaveLength(0);
      const probe = await f.probe();
      f.set(true);
      await f.observe();
      expect(await handleMergeabilityProbe(f.db, probe)).toEqual({ outcome: "succeeded" });
      expect(runtime.send).not.toHaveBeenCalled();
      expect((await f.current()).refData.merge_conflict).toBe("false");
    });

    it.each(["head", "base", "mergeable", "repository"] as const)(
      "discards a probe completing after %s invalidation",
      async (invalidation) => {
        const f = await fixture(true);
        await f.observe();
        const probe = await f.probe();
        const inspect = runtime.send.getMockImplementation();
        if (!inspect) throw new Error("missing inspection");
        runtime.send.mockImplementationOnce(async (...args) => {
          const ack = await inspect(...args);
          if (invalidation === "head")
            await f.db.transaction((tx) =>
              updateWebhookArtifactInTransaction(tx, f.artifact, "new-publication", (data) => ({
                ...data,
                headSha: "e".repeat(40),
              })),
            );
          else if (invalidation === "base")
            await f.db.transaction((tx) =>
              applyMergeabilityStatusInTransaction(tx, f.project, f.artifact, "checking", {
                prNumber: 1,
                targetBranch: "main",
              }),
            );
          else if (invalidation === "repository")
            await f.db
              .update(projectGitRemotes)
              .set({ forgeRepoId: "2" })
              .where(eq(projectGitRemotes.id, f.remoteId));
          else {
            f.set(true);
            await f.observe();
          }
          return ack;
        });
        const completion = handleMergeabilityProbe(f.db, probe);
        if (invalidation === "repository")
          await expect(completion).rejects.toBeInstanceOf(ExternalAdmissionSupersededError);
        else await expect(completion).resolves.toMatchObject({ outcome: "settled" });
        expect(
          await f.db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
        ).toHaveLength(0);
        expect((await f.current()).refData.merge_conflict).toBe(
          invalidation === "mergeable" ? "false" : "checking",
        );
      },
    );

    it.each([false, true])(
      "verifies real Git refs without a checking witness (conflicting=%s)",
      async (conflicting) => {
        const f = await fixture(conflicting);
        await f.observe();
        await f.observe();
        await f.observe();
        const probe = await f.probe();
        runtime.fetch.mockClear();
        runtime.send.mockClear();
        const mock = vi.mocked(sendRuntimeCommand);
        const send = mock.getMockImplementation();
        if (!send) throw new Error("Missing Git command mock");
        const margins: number[] = [];
        const fetchLeaseMs: number[] = [];
        mock.mockImplementation(async (...args) => {
          if (args[1].type === "FetchRepo" && margins.length === 0) {
            const ack = await send(...args);
            fetchLeaseMs.push(await effectLeaseRemainingMs(f.db, probe.id));
            return ack;
          }
          if (args[1].type !== "InspectGitMergeability") return send(...args);
          await shortenEffectLease(f.db, probe.id);
          const ack = await send(...args);
          margins.push((await effectLeaseRemainingMs(f.db, probe.id)) - (args[2] ?? 10_000));
          return ack;
        });
        expect(await handleMergeabilityProbe(f.db, probe)).toEqual({ outcome: "settled" });
        expect(fetchLeaseMs).toHaveLength(1);
        expect(fetchLeaseMs[0]).toBeGreaterThan(50_000);
        expect(margins).toHaveLength(1);
        expect(margins[0]).toBeGreaterThan(2_000);
        // The probe fetch preceded inspection. Confirming a conflict also fetches
        // before queueing its coordinator notice.
        expect(runtime.fetch).toHaveBeenCalledTimes(conflicting ? 2 : 1);
        expect(runtime.send).toHaveBeenCalledOnce();
        expect(runtime.send.mock.calls[0]?.[0]).toMatchObject({
          type: "InspectGitMergeability",
          expectedHeadSha: f.head,
          branch: "feature",
          baseBranch: "main",
        });
        expect((await f.current()).refData.merge_conflict).toBe(conflicting ? "true" : "false");
        expect(
          await f.db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
        ).toHaveLength(conflicting ? 1 : 0);
      },
    );
  },
);
