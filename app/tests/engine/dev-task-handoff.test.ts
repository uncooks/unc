import { createRemoteDeletion } from "@/server/engine/remote-deletion";
import { fixtureCodePin } from "../helpers/fixtures";
import { repositoryDeletionOwner } from "@/server/engine/repository-deletion";
import { mcpAskChild } from "@/server/engine/ask-child";
import {
  expectCollabCitedGrantSurvives,
  seedCollabCitedChildGrant,
} from "../helpers/document-grant-fixtures";
import { flushBackgroundWork } from "@/server/engine/background";
import { settleTaskHandoffDeletion } from "@/server/engine/handoff-return";
import { LINKED_CHILD_UNAVAILABLE } from "@/server/engine/linked-child-content";
import { prelockHandoffReadAuthority } from "@/server/mcp/tools/read";
import { taskChildAdmissions, todos } from "@/server/db/schema";
import {
  insertChildAdmission,
  loadChildAdmission,
  loadChildAdmissionsForParent,
  mayHoldLinkedChildInput,
  resolveAdmissionAncestry,
} from "@/server/engine/child-admissions";
import { lockLinkedChildInputsForTask } from "@/server/engine/linked-child-input-authority";
import { authorizeLinkedChild, HandoffRefusal } from "@/server/engine/handoff-authority";
import {
  childAdmissionMarker,
  childAdmissionIdFromDedupeKey,
  handoffJournalReferences,
  isHandoffTranscriptEvent,
} from "@/server/engine/handoff-event";
import { loadParentContext } from "@/server/engine/task-parent";
import { resolveDirectChild, lockParentCommandAuthority } from "@/server/engine/parent-authority";
import { formatTaskRef } from "@/lib/unc-ref";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";

import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";

import { handleMcpRequest } from "@/server/mcp/handler";

import { admitHandoffReturn } from "@/server/engine/handoff-result";

import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

import { withHandoffProjectLabelWrite } from "@/server/engine/handoff-reference-history";

import { defaultProjectRemote } from "@/server/git/project-remotes";

import { ulid } from "ulid";

import { claimTaskCloseTransition } from "@/server/engine/close-transition";

import { insertTaskEventRowIfAbsent } from "@/server/engine/events";
import type { WebSocket } from "ws";
import { publishUiTaskEventLocal, registerUiTaskSubscriber } from "@/server/ui/hub";
import { withTaskPublicationTurn } from "@/server/engine/task-telemetry-publication";
import { readUiCatchUpEventsByIds } from "@/server/ui/catch-up";

import { projectRouter } from "@/server/trpc/routers/project";

import { memberRouter } from "@/server/trpc/routers/member";

import type { TRPCContext } from "@/server/trpc/init";

import { taskHeavySlicesRouter } from "@/server/trpc/routers/task-heavy-slices";

import { ensureRoutingProviders } from "@/server/integrations/routing/providers";

import { getIntegrationProvider } from "@/server/integrations/routing/registry";

import { createHandoffReturnJob, materializeHandoffNotices } from "@/server/engine/handoff-notices";

import { executeDueWorkItem } from "@/server/scheduler/due-work";

import { integrationOutbox } from "@/server/db/schema";

import { createHash, randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { and, eq, isNull, sql } from "drizzle-orm";
import { seedDevTaskHandoff } from "@/server/e2e/dev-task-handoff-seed";

import { listLinkedDevTargets } from "@/server/engine/linked-dev-targets";

import {
  captureMcpTaskReferences,
  projectHandoffArtifact,
  projectHandoffEvents,
} from "@/server/engine/handoff-authority";

import {
  artifacts,
  agents,
  runtimes,
  pendingAgentInputs,
  pendingInputCancellations,
  taskFollowupCycleOwners,
  events,
  members,
  users,
  projectLinks,
  projects,
  taskChannels,
  taskHandoffs,
  tasks,
} from "@/server/db/schema";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";

import {
  prelockPendingHandoffReturn,
  authorizePendingHandoffReturn,
} from "@/server/engine/handoff-return-delivery";

import { dispatchHandoffReturn } from "@/server/engine/handoff-return";

import {
  consumeDeliveredInput,
  terminallyRemovePendingInput,
} from "@/server/engine/pending-input-outbox";

import { confirmTestAgentDataRemoval } from "../helpers/runtime-fixtures";
import { scaffoldHandoffReturn, closeHandoffFixtureTask } from "../helpers/handoff-return";

import { resolveTaskState } from "@/server/task-state/resolve";

import { buildCoordinatorInitialPrompt } from "@/server/engine/lifecycle";

import { createTestDatabase, destroyTestDatabase, observeTestDatabase } from "../helpers/db";

import {
  buildMcpSession,
  scaffoldCollabChildAdmission,
  hostExecutionTarget,
  updateTaskPolicy,
  scaffoldTask,
} from "../helpers/fixtures";

import { insertCreatedDraft, makeNativeSource, scaffoldDevTaskHandoff } from "../helpers/dev-task";
import { nodes, planRoot, type ExplainRow } from "../helpers/postgres-plan";

beforeEach(() => {
  process.env.VITEST = "true";
});
afterEach(() => {
  vi.restoreAllMocks();
});

function browserContext(db: TRPCContext["db"], userId: string): TRPCContext {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: "handoff-test",
        userId,
        expiresAt: new Date(Date.now() + 60000),
        token: "handoff-test",
        createdAt: now,
        updatedAt: now,
      },
      user: {
        id: userId,
        name: "Reader",
        email: `${userId}@example.test`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

type Fixture = Awaited<ReturnType<typeof scaffoldDevTaskHandoff>>;
function input(f: Fixture, key = "brief-1") {
  return {
    target_project_id: f.target.projectId,
    workflow_id: f.target.workflowId,
    idempotency_key: key,
    title: "Implement the slice",
    brief: "Self-contained implementation brief",
  };
}

describe("existing development handoff records and discovery", () => {
  it.each(["thread", "dm", "native", "webhook", "forge"])(
    "projects a handoff record from a %s source without legacy refs",
    async (surface) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldDevTaskHandoff(db);
        await db.delete(taskChannels).where(eq(taskChannels.taskId, f.source.taskId));
        const logicalKey = `source:${surface}`;
        // A native task has no channel: the web UI shows every task.
        if (surface !== "native")
          await db.insert(taskChannels).values({
            id: randomUUID(),
            taskId: f.source.taskId,
            provider: surface === "webhook" ? "http" : surface === "forge" ? "github" : "slack",
            kind: surface,
            logicalKey,
            coordinates: {},
            ...(surface === "dm" ? { privacy: "private", ownerUserId: f.source.userId } : {}),
          });
        if (surface === "dm")
          await db
            .update(tasks)
            .set({
              integrationOriginChannelKey: logicalKey,
              automaticResultChannelKey: logicalKey,
            })
            .where(eq(tasks.id, f.source.taskId));
        expect(await listLinkedDevTargets(db, f.session)).toMatchObject([
          { projectId: f.source.projectId, current: true },
          { projectId: f.target.projectId, current: false },
        ]);
        const result = await seedDevTaskHandoff(db, f.session, input(f));
        expect(result).toMatchObject({
          created: true,
          started: false,
          runtime: "dev-runtime",
          projectId: f.target.projectId,
        });
        const [target] = await db.select().from(tasks).where(eq(tasks.id, result.taskId));
        expect(target).toMatchObject({
          createdBy: f.source.userId,
          baseBranch: "main",
          runtimeId: f.runtimeId,
          brief: input(f).brief,
          deliveryCode: "required",
          resultRequirement: "required",
          executionPolicy: { retention: "standard", startMode: "plan" },
        });
        expect(target?.metadata ?? {}).not.toHaveProperty("conversation_dev_task");
        const [handoff] = await db.select().from(taskHandoffs);
        expect(handoff).toMatchObject({
          sourceTaskId: f.source.taskId,
          targetTaskId: result.taskId,
          principalUserId: f.source.userId,
          principalAdmission: { sourceTaskId: f.source.taskId, loopRevisionId: null },
        });
        const [artifact] = await db
          .select()
          .from(artifacts)
          .where(eq(artifacts.taskId, f.source.taskId));
        expect(artifact?.refData).toEqual({ handoff_id: handoff?.id });
        if (!artifact) throw new Error("handoff artifact missing");
        expect(await projectHandoffArtifact(db, artifact, f.source.userId)).toMatchObject({
          refData: { target_task_id: result.taskId },
        });
        if (surface === "dm") {
          expect(await projectHandoffArtifact(db, artifact, "another-member")).toMatchObject({
            refData: { target_task_id: result.taskId },
          });
          expect(await projectHandoffArtifact(db, artifact)).toMatchObject({
            refData: { target_task_id: result.taskId },
          });
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["collab", "regular", "goal"] as const)(
    "a %s runtime coordinator lists linked-target discovery and no handoff creation tool",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldDevTaskHandoff(db);
        await makeNativeSource(db, f.source.taskId);
        await updateTaskPolicy(db, f.source.taskId, { kind });
        const token = await signMcpJwt(
          {
            sub: f.source.coordinator.wireName,
            task: formatTaskSessionClaimForTest(f.source.taskNumber),
            projectId: f.source.projectId,
            role: "coordinator",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );
        const response = await handleMcpRequest(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              Authorization: `Bearer ${token}`,
              "mcp-protocol-version": "2024-11-05",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
          }),
        );
        const text = await response.text();
        expect(text).toContain('"list_linked_dev_targets"');
        expect(text).not.toContain('"create_dev_task"');
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("withholds an existing handoff's sidebar content and source event after unlink", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldDevTaskHandoff(db);
      const result = await seedDevTaskHandoff(db, f.session, input(f));
      const [artifact] = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, f.source.taskId));
      if (!artifact) throw new Error("artifact missing");
      expect((await projectHandoffArtifact(db, artifact)).refData).toMatchObject({
        target_task_id: result.taskId,
        target_project_id: result.projectId,
      });
      const transcript = await db.select().from(events).where(eq(events.taskId, f.source.taskId));
      const sourceEvent = transcript.find((row) => row.dedupeKey === `${artifact.id}:source-event`);
      if (!sourceEvent) throw new Error("handoff source event missing");
      expect(sourceEvent.payload).toMatchObject({ title: "Development task" });
      expect(sourceEvent.payload).not.toHaveProperty("taskDbId");
      expect(
        (await projectHandoffEvents(db, [sourceEvent], f.source.userId))[0]?.payload,
      ).toMatchObject({
        type: "ArtifactCreated",
        title: input(f).title,
        taskDbId: result.taskId,
        targetProjectId: result.projectId,
      });
      expect(sourceEvent.payload).not.toHaveProperty("taskDbId");
      const caller = taskHeavySlicesRouter.createCaller(browserContext(db, f.source.userId));
      const before = await caller.artifactSlice({
        projectId: f.target.projectId,
        taskId: result.taskId,
      });
      expect(before.artifacts.some((row) => row.refData.handoff_direction === "source")).toBe(true);
      await db
        .update(members)
        .set({ role: "owner" })
        .where(
          and(eq(members.organizationId, f.source.accountId), eq(members.userId, f.source.userId)),
        );
      await projectRouter.createCaller(browserContext(db, f.source.userId)).removeLink({
        projectId: f.source.projectId,
        targetProjectId: f.target.projectId,
      });
      const after = await caller.artifactSlice({
        projectId: f.target.projectId,
        taskId: result.taskId,
      });
      expect(after.viewVersion).toBeGreaterThan(before.viewVersion);
      expect(after.artifacts).toHaveLength(0);
      const revokedEvent = (await projectHandoffEvents(db, [sourceEvent], f.source.userId))[0];
      expect(revokedEvent?.payload).toEqual({
        type: "SystemInput",
        kind: "task_notice",
        text: "Result withheld: project link removed",
      });
      expect(JSON.stringify(revokedEvent)).not.toContain(result.taskId);
      expect(JSON.stringify(revokedEvent)).not.toContain(input(f).title);
      expect(await db.select().from(taskHandoffs)).toHaveLength(1);
      expect(await projectHandoffArtifact(db, artifact)).toMatchObject({
        title: "Development task unavailable",
        refData: { handoff_id: artifact.id },
      });
      expect((await projectHandoffArtifact(db, artifact)).refData).not.toHaveProperty(
        "target_task_id",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("drains a handoff event held during a socket replay only in its post-revocation projection", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldDevTaskHandoff(db);
      const result = await seedDevTaskHandoff(db, f.session, input(f));
      const [artifact] = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, f.source.taskId));
      if (!artifact) throw new Error("artifact missing");
      const transcript = await db.select().from(events).where(eq(events.taskId, f.source.taskId));
      const sourceEvent = transcript.find((row) => row.dedupeKey === `${artifact.id}:source-event`);
      if (!sourceEvent) throw new Error("handoff source event missing");
      const sent: string[] = [];
      const socket = {
        readyState: 1,
        send: (data: string) => sent.push(data),
        close: () => undefined,
      };
      const held = registerUiTaskSubscriber(
        f.source.taskId,
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- the hub only reads `readyState` and calls `send`/`close`
        socket as unknown as WebSocket,
        "verbose",
        {
          membershipId: "member-1",
          accountId: f.source.accountId,
          userId: f.source.userId,
          projectId: f.source.projectId,
        },
        { held: true },
      );
      try {
        // Published while the socket's replay is held: recorded, never sent.
        await publishUiTaskEventLocal(db, sourceEvent);
        expect(sent).toEqual([]);
        const ids = held.takeHeld();
        expect(ids).toEqual([sourceEvent.id]);
        // The link is revoked before the drain re-reads the row.
        await db
          .update(members)
          .set({ role: "owner" })
          .where(
            and(
              eq(members.organizationId, f.source.accountId),
              eq(members.userId, f.source.userId),
            ),
          );
        await projectRouter.createCaller(browserContext(db, f.source.userId)).removeLink({
          projectId: f.source.projectId,
          targetProjectId: f.target.projectId,
        });
        const drained: (typeof events.$inferSelect)[] = [];
        await readUiCatchUpEventsByIds(
          db,
          { taskId: f.source.taskId, ids, verbosity: "verbose", viewerUserId: f.source.userId },
          (_tx, rows) => {
            drained.push(...rows);
            return Promise.resolve();
          },
        );
        expect(drained.map((row) => row.payload)).toEqual([
          {
            type: "SystemInput",
            kind: "task_notice",
            text: "Result withheld: project link removed",
          },
        ]);
        expect(JSON.stringify(drained)).not.toContain(result.taskId);
        expect(JSON.stringify(drained)).not.toContain(input(f).title);
        expect(sent).toEqual([]);
      } finally {
        held.off();
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("projects a handoff event that waits behind a final drain's publication turn at its send, after unlink", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldDevTaskHandoff(db);
      const result = await seedDevTaskHandoff(db, f.session, input(f));
      const [artifact] = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, f.source.taskId));
      if (!artifact) throw new Error("artifact missing");
      const transcript = await db.select().from(events).where(eq(events.taskId, f.source.taskId));
      const sourceEvent = transcript.find((row) => row.dedupeKey === `${artifact.id}:source-event`);
      if (!sourceEvent) throw new Error("handoff source event missing");
      const sent: string[] = [];
      const socket = {
        readyState: 1,
        send: (data: string) => sent.push(data),
        close: () => undefined,
      };
      const [member] = await db
        .select({ id: members.id })
        .from(members)
        .where(
          and(eq(members.organizationId, f.source.accountId), eq(members.userId, f.source.userId)),
        );
      if (!member) throw new Error("membership missing");
      const held = registerUiTaskSubscriber(
        f.source.taskId,
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- the hub only reads `readyState` and calls `send`/`close`
        socket as unknown as WebSocket,
        "verbose",
        {
          membershipId: member.id,
          accountId: f.source.accountId,
          userId: f.source.userId,
          projectId: f.source.projectId,
        },
        { held: true },
      );
      try {
        // The connection's final drain round: holds the turn until it releases.
        const entered = Promise.withResolvers<null>();
        const gate = Promise.withResolvers<null>();
        const finalRound = withTaskPublicationTurn(f.source.taskId, async () => {
          entered.resolve(null);
          await gate.promise;
          expect(held.releaseIfEmpty(() => undefined)).toBe(true);
        });
        await entered.promise;
        // Published from outside the turn, while the link is still valid.
        const published = publishUiTaskEventLocal(db, sourceEvent);
        await db
          .update(members)
          .set({ role: "owner" })
          .where(
            and(
              eq(members.organizationId, f.source.accountId),
              eq(members.userId, f.source.userId),
            ),
          );
        await projectRouter.createCaller(browserContext(db, f.source.userId)).removeLink({
          projectId: f.source.projectId,
          targetProjectId: f.target.projectId,
        });
        expect(sent).toEqual([]);
        gate.resolve(null);
        await finalRound;
        await published;
        expect(sent.map((frame) => JSON.parse(frame) as object)).toEqual([
          expect.objectContaining({
            payload: {
              type: "SystemInput",
              kind: "task_notice",
              text: "Result withheld: project link removed",
            },
          }),
        ]);
        expect(sent.join("")).not.toContain(result.taskId);
        expect(sent.join("")).not.toContain(input(f).title);
      } finally {
        held.off();
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("only exposes attached defaults through a live direct handoff grant", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldDevTaskHandoff(db, { linked: false });
      const accountId = f.source.accountId,
        projectId = f.target.projectId;
      const { insertProjectRemote, retireProjectRemote } =
        await import("@/server/git/project-remotes");
      const original = await defaultProjectRemote(db, { accountId, projectId });
      if (original) {
        await db.transaction((tx) => retireProjectRemote(tx, original, "retiring"));
        await db.transaction((tx) => retireProjectRemote(tx, original, "retired"));
      }
      const remote = await db.transaction((tx) =>
        insertProjectRemote(tx, {
          projectId,
          accountId,
          gitProvider: "github",
          origin: "https://github.com",
          repoUrl: "https://github.com/team/target",
          forgeRepoId: "22",
          state: "attached",
          defaultBranch: "stable",
        }),
      );
      const target = async () =>
        (await listLinkedDevTargets(db, f.session)).find((t) => t.projectId === projectId);
      expect(await target()).toBeUndefined();
      await db.insert(projectLinks).values({
        id: ulid(),
        accountId,
        sourceProjectId: f.source.projectId,
        targetProjectId: projectId,
      });
      expect(await target()).toMatchObject({ hasRepo: true, defaultBranch: "stable" });
      await db.transaction((tx) => retireProjectRemote(tx, remote, "retiring"));
      expect(await target()).toMatchObject({ hasRepo: false, defaultBranch: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("discovers the own project and directly linked targets and records no origin without a source channel", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldDevTaskHandoff(db, { linked: false });
      const own = await defaultProjectRemote(db, f.source);
      expect(await listLinkedDevTargets(db, f.session)).toEqual([
        expect.objectContaining({
          projectId: f.source.projectId,
          current: true,
          hasRepo: own != null,
        }),
      ]);
      await db.insert(projectLinks).values({
        id: ulid(),
        accountId: f.source.accountId,
        sourceProjectId: f.source.projectId,
        targetProjectId: f.target.projectId,
      });
      // Every task is shown in the web UI; handoff does not depend on a channel.
      await db.delete(taskChannels).where(eq(taskChannels.taskId, f.source.taskId));
      await db
        .update(tasks)
        .set({ integrationOriginChannelKey: null, automaticResultChannelKey: null })
        .where(eq(tasks.id, f.source.taskId));
      expect(await listLinkedDevTargets(db, f.session)).toMatchObject([
        { projectId: f.source.projectId, current: true },
        { projectId: f.target.projectId, current: false },
      ]);
      await seedDevTaskHandoff(db, f.session, input(f));
      const [handoff] = await db.select().from(taskHandoffs);
      expect(handoff?.originLogicalKey).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("tells a native UI collab to delegate implementation through child tasks", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldDevTaskHandoff(db);
      await updateTaskPolicy(db, f.source.taskId, { origin: "ui", kind: "collab" });
      await db.delete(taskChannels).where(eq(taskChannels.taskId, f.source.taskId));
      const prompt = await buildCoordinatorInitialPrompt(db, {
        taskId: f.source.taskId,
        projectId: f.source.projectId,
        executionTarget: await hostExecutionTarget(db, f.source.projectId),
        roleId: f.source.coordinatorRoleId,
        adapterType: "claude",
      });
      expect(await listLinkedDevTargets(db, f.session)).toHaveLength(2);
      expect(prompt).toContain(
        "Use child tasks for implementation and other delegated deliverables",
      );
      expect(prompt).toContain(
        "`list_linked_dev_targets` shows this project and directly linked projects",
      );
      expect(prompt).not.toContain("create_dev_task");
      expect(prompt).not.toContain("For a UI-created collab task");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("preserves ordinary canonical task_id journals for their owner without any handoff", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const f = await scaffoldTask(db, { withWorker: false });
    const ref = `unc://${f.projectSlug}/task/${f.taskNumber}`;
    const rows = [];
    for (const tool of ["fill_task_details", "update_task", "cancel_task"]) {
      const entry = await db.transaction((tx) =>
        insertTaskEventRowIfAbsent(tx, {
          taskId: f.taskId,
          agentId: null,
          eventType: "McpToolCall",
          dedupeKey: `canonical-task-id:${tool}`,
          source: "system",
          payload: { type: "McpToolCall", tool, args: JSON.stringify({ task_id: ref }) },
        }),
      );
      if (!entry.row) throw new Error("journal missing");
      rows.push(entry.row);
    }
    expect(await projectHandoffEvents(db, rows, f.userId)).toEqual(rows);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("binds reused project references to live identities without reviving historical target journals", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const f = await scaffoldHandoffReturn(db);
    const ref = `unc://${f.handoff.targetProjectSlug}/task/${f.devTask.number}`;
    const record = async (id: string, projectId: string, phase: string, bind = true) => {
      const rows = [];
      for (const typed of [false, true]) {
        const args = JSON.stringify({ ref });
        const taskRefBindings =
          bind && !typed
            ? await captureMcpTaskReferences(db, f.source.accountId, { args })
            : undefined;
        const entry = await db.transaction((tx) =>
          insertTaskEventRowIfAbsent(tx, {
            taskId: f.source.taskId,
            agentId: null,
            eventType: "McpToolCall",
            dedupeKey: `${phase}:${String(typed)}`,
            source: "system",
            payload: {
              type: "McpToolCall",
              tool: "read",
              args,
              ...(taskRefBindings ? { taskRefBindings } : {}),
              ...(typed ? { entityRef: { kind: "task" as const, taskDbId: id, projectId } } : {}),
            },
          }),
        );
        if (!entry.row) throw new Error("journal missing");
        rows.push(entry.row);
      }
      return rows;
    };
    const historical = await record(f.devTask.taskId, f.target.projectId, "historical");
    await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
      target: { kind: "project", accountId: f.source.accountId, projectId: f.target.projectId },
      actorUserId: f.source.userId,
      forceAbandonSlackCanvases: false,
      forceAbandonSlackTokens: false,
    });
    const replacement = await scaffoldTask(db, {
      accountId: f.source.accountId,
      userId: f.source.userId,
      taskNumber: f.devTask.number,
      withWorker: false,
    });
    await projectRouter
      .createCaller(browserContext(db, f.source.userId))
      .update({ id: replacement.projectId, slug: f.handoff.targetProjectSlug });
    const current = await record(replacement.taskId, replacement.projectId, "replacement");
    expect(await projectHandoffEvents(db, current, f.source.userId)).toEqual(current);
    const unbound = await record(replacement.taskId, replacement.projectId, "unbound", false);
    const unboundProjection = await projectHandoffEvents(db, unbound, f.source.userId);
    expect(unboundProjection).toEqual(unbound);
    const projected = await projectHandoffEvents(db, historical, f.source.userId);
    expect(projected.every((row) => row.payload.type === "SystemInput")).toBe(true);
    expect(JSON.stringify(projected)).toContain("Result withheld: target deleted");
    expect(JSON.stringify(projected)).not.toContain(ref);
    const bound = current[0];
    if (bound?.payload.type !== "McpToolCall") throw new Error("bound journal missing");
    const unresolved = {
      ...bound,
      payload: {
        ...bound.payload,
        taskRefBindings: [
          {
            projectSlug: f.handoff.targetProjectSlug,
            taskNumber: f.devTask.number,
            taskDbId: null,
          },
        ],
      },
    };
    expect((await projectHandoffEvents(db, [unresolved], f.source.userId))[0]?.payload.type).toBe(
      "SystemInput",
    );
    await projectRouter
      .createCaller(browserContext(db, f.source.userId))
      .update({ id: replacement.projectId, slug: `another-${ulid().toLowerCase()}` });
    expect(await projectHandoffEvents(db, [bound], f.source.userId)).toEqual([bound]);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("authorizes generic journal argument/result references, multiple targets and retained labels per viewer", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const f = await scaffoldHandoffReturn(db);
    const [origin] = await db
      .update(taskChannels)
      .set({
        provider: "slack",
        kind: "dm",
        coordinates: {},
        privacy: "private",
        ownerUserId: f.source.userId,
      })
      .where(eq(taskChannels.taskId, f.source.taskId))
      .returning();
    if (!origin) throw new Error("origin missing");
    await db
      .update(tasks)
      .set({
        integrationOriginChannelKey: origin.logicalKey,
        automaticResultChannelKey: origin.logicalKey,
      })
      .where(eq(tasks.id, f.source.taskId));
    const second = await seedDevTaskHandoff(db, f.session, {
      ...input(f, "generic-second"),
      title: "Second private target",
    });
    const otherSource = await scaffoldTask(db, {
      accountId: f.source.accountId,
      userId: f.source.userId,
      withWorker: false,
    });
    const viewerId = ulid();
    await db
      .insert(users)
      .values({ id: viewerId, name: "Viewer", email: `${viewerId}@handoff.test` });
    await db.insert(members).values({
      id: ulid(),
      organizationId: f.source.accountId,
      userId: viewerId,
      role: "member",
      createdAt: new Date(),
    });
    const oldRef = `unc://${f.handoff.targetProjectSlug}/task/${f.devTask.number}`;
    const secondOldRef = `unc://${f.handoff.targetProjectSlug}/task/${second.number}`;
    const rows = [];
    for (const taskId of [f.source.taskId, otherSource.taskId]) {
      const retained = await db.transaction((tx) =>
        insertTaskEventRowIfAbsent(tx, {
          taskId,
          agentId: null,
          eventType: "McpToolCall",
          dedupeKey: "generic-retained-label",
          source: "system",
          payload: {
            type: "McpToolCall",
            tool: "retained_label",
            args: JSON.stringify({ refs: [oldRef, secondOldRef] }),
          },
        }),
      );
      if (!retained.row) throw new Error("retained journal missing");
      rows.push(retained.row);
    }
    const newSlug = `renamed-${ulid().toLowerCase()}`;
    await projectRouter
      .createCaller(browserContext(db, f.source.userId))
      .update({ id: f.target.projectId, slug: newSlug });
    const newRef = `unc://${newSlug}/task/${f.devTask.number}`;
    const secondRef = `unc://${newSlug}/task/${second.number}`;
    for (const taskId of [f.source.taskId, otherSource.taskId]) {
      for (const payload of [
        { type: "McpToolCall", tool: "read", args: JSON.stringify({ ref: newRef }) },
        {
          type: "McpToolCall",
          tool: "any_tool",
          args: JSON.stringify({ nested: { text: `Targets: ${newRef} and ${secondRef}` } }),
        },
        {
          type: "McpToolCall",
          tool: "escaped_refs",
          args: JSON.stringify({ ref: newRef }).replaceAll("/", "\\/"),
        },
        {
          type: "McpToolCall",
          tool: "arbitrary_identity_tool",
          args: JSON.stringify({ arbitrary: { message: `Follow ${f.devTask.taskId}` } }),
        },
        {
          type: "McpToolCall",
          tool: "task_id_tool",
          args: JSON.stringify({ nested: { task_id: f.devTask.taskId } }),
        },
        {
          type: "McpToolCall",
          tool: "update_task",
          args: JSON.stringify({ task_id: newRef }),
        },
        {
          type: "McpToolCall",
          tool: "result_metadata_tool",
          args: "{}",
          entityRef: { kind: "task", taskDbId: f.devTask.taskId, projectId: f.target.projectId },
        },
      ] as const) {
        const entry = await db.transaction((tx) =>
          insertTaskEventRowIfAbsent(tx, {
            taskId,
            agentId: null,
            eventType: "McpToolCall",
            dedupeKey: `${taskId}:generic:${payload.tool}`,
            source: "system",
            payload,
          }),
        );
        if (!entry.row) throw new Error("journal missing");
        rows.push(entry.row);
      }
    }
    // Each projection page belongs to one task, matching all transcript transports.
    for (const taskId of [f.source.taskId, otherSource.taskId]) {
      const page = rows.filter((row) => row.taskId === taskId);
      expect(await projectHandoffEvents(db, page, f.source.userId)).toEqual(page);
      const denied = await projectHandoffEvents(db, page, viewerId);
      expect(denied.map((row) => row.id)).toEqual(page.map((row) => row.id));
      expect(denied).toEqual(page);
      expect(JSON.stringify(denied)).toContain(newRef);
      expect(JSON.stringify(denied)).toContain(f.devTask.taskId);
    }
    const unrelated = await db.transaction((tx) =>
      insertTaskEventRowIfAbsent(tx, {
        taskId: f.source.taskId,
        agentId: null,
        eventType: "McpToolCall",
        dedupeKey: "generic-unrelated",
        source: "system",
        payload: {
          type: "McpToolCall",
          tool: "ordinary_tool",
          args: JSON.stringify({
            ref: `unc://${f.source.projectSlug}/task/${f.source.taskNumber}`,
            note: "ordinary",
          }),
        },
      }),
    );
    if (!unrelated.row) throw new Error("journal missing");
    expect(await projectHandoffEvents(db, [unrelated.row], viewerId)).toEqual([unrelated.row]);
    await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
      target: { kind: "project", accountId: f.source.accountId, projectId: f.target.projectId },
      actorUserId: f.source.userId,
      forceAbandonSlackCanvases: false,
      forceAbandonSlackTokens: false,
    });
    const retained = rows.filter((row) => row.taskId === f.source.taskId);
    const deleted = await projectHandoffEvents(db, retained, f.source.userId);
    // Raw ids in arguments are never references: those journals stay ordinary.
    const rawIdTools = new Set(["arbitrary_identity_tool", "task_id_tool"]);
    const pairs = retained.map((row, index) => ({ row, projected: deleted[index] }));
    const isRawId = ({ row }: (typeof pairs)[number]) =>
      row.payload.type === "McpToolCall" && rawIdTools.has(row.payload.tool);
    expect(pairs.filter(isRawId)).toHaveLength(2);
    for (const pair of pairs.filter(isRawId)) expect(pair.projected).toEqual(pair.row);
    for (const pair of pairs.filter((pair) => !isRawId(pair)))
      expect(pair.projected?.payload.type).toBe("SystemInput");
    expect(JSON.stringify(deleted)).toContain("Result withheld: target deleted");
    expect(JSON.stringify(deleted)).not.toContain(oldRef);
    expect(JSON.stringify(deleted)).not.toContain(newRef);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

describe("provider-neutral coordinator handoff return", () => {
  it.each(["member removal", "target deletion"] as const)(
    "%s atomically settles only unconsumed returns and preserves consumed evidence",
    async (winner) => {
      const { db, pglite } = await createTestDatabase();
      try {
        for (const state of ["admitted", "enqueued", "consumed"] as const) {
          const f = await scaffoldHandoffReturn(db);
          if (state !== "admitted") await dispatchHandoffReturn(db, f.handoff.id);
          if (state === "consumed") {
            const identity = {
              agentId: f.source.coordinator.id,
              executionGeneration: 0,
              spawnIncarnationId: randomUUID(),
              deliveryAttemptId: randomUUID(),
            };
            await db
              .update(agents)
              .set({ turnIncarnationId: identity.spawnIncarnationId })
              .where(eq(agents.id, identity.agentId));
            await db
              .update(pendingAgentInputs)
              .set({
                dispatchClaimedAt: new Date(),
                deliveryAttemptId: identity.deliveryAttemptId,
                sentSpawnIncarnationId: identity.spawnIncarnationId,
              })
              .where(eq(pendingAgentInputs.refId, f.handoff.id));
            expect(await consumeDeliveredInput(db, identity)).toBe(true);
          }
          if (winner === "member removal") {
            const adminId = ulid();
            await db
              .insert(users)
              .values({ id: adminId, name: "Admin", email: `${adminId}@handoff.test` });
            await db.insert(members).values({
              id: ulid(),
              organizationId: f.source.accountId,
              userId: adminId,
              role: "owner",
              createdAt: new Date(),
            });
            const [membership] = await db
              .select()
              .from(members)
              .where(
                and(
                  eq(members.organizationId, f.source.accountId),
                  eq(members.userId, f.source.userId),
                ),
              );
            if (!membership) throw new Error("membership missing");
            await memberRouter
              .createCaller(browserContext(db, adminId))
              .remove({ accountId: f.source.accountId, memberId: membership.id });
          } else
            await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
              target: {
                kind: "project",
                accountId: f.source.accountId,
                projectId: f.target.projectId,
              },
              actorUserId: f.source.userId,
              forceAbandonSlackCanvases: false,
              forceAbandonSlackTokens: false,
            });
          const [settled] = await db
            .select()
            .from(taskHandoffs)
            .where(eq(taskHandoffs.id, f.handoff.id));
          expect(settled).toMatchObject({
            returnState: state === "consumed" ? "consumed" : "exempted",
            coordinatorExemption:
              state === "consumed"
                ? null
                : winner === "member removal"
                  ? "principal_ineligible"
                  : "target_deleted",
            coordinatorNextAttemptAt: null,
          });
          if (state === "consumed") expect(settled?.consumedAt).toBeInstanceOf(Date);
          await dispatchHandoffReturn(db, f.handoff.id);
          await materializeHandoffNotices(db, f.handoff.id);
          expect(
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.refId, f.handoff.id)),
          ).toHaveLength(0);
          expect(
            (await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0]
              ?.returnState,
          ).toBe(settled?.returnState);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["failure", "unlink"] as const)(
    "settles a claimed return before a late receipt after winning %s",
    async (winner) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldHandoffReturn(db);
        await dispatchHandoffReturn(db, f.handoff.id);
        const [pending] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, f.handoff.id));
        if (!pending) throw new Error("return missing");
        const deliveryAttemptId = randomUUID();
        const spawnIncarnationId = randomUUID();
        await db
          .update(agents)
          .set({ turnIncarnationId: spawnIncarnationId })
          .where(eq(agents.id, f.source.coordinator.id));
        await db
          .update(pendingAgentInputs)
          .set({
            dispatchClaimedAt: new Date(),
            deliveryAttemptId,
            sentSpawnIncarnationId: spawnIncarnationId,
          })
          .where(eq(pendingAgentInputs.id, pending.id));
        const ordinaryId = ulid();
        await db.insert(pendingAgentInputs).values({
          id: ordinaryId,
          taskId: f.source.taskId,
          targetAgentId: f.source.coordinator.id,
          kind: "review_notice",
          payload: "ordinary input",
        });
        if (winner === "failure") {
          const state = await resolveTaskState(db, f.source.taskId);
          if (!state) throw new Error("source state missing");
          await claimTaskCloseTransition(db, f.source.taskId, {
            status: "failed",
            cause: "runtime",
            commandId: `failed-before-receipt:${ulid()}`,
            ingress: "browser",
            expectedRevision: state.revision,
            eagerDevNotification: false,
          });
        } else {
          await db
            .update(members)
            .set({ role: "owner" })
            .where(
              and(
                eq(members.organizationId, f.source.accountId),
                eq(members.userId, f.source.userId),
              ),
            );
          await projectRouter
            .createCaller(browserContext(db, f.source.userId))
            .removeLink({ projectId: f.source.projectId, targetProjectId: f.target.projectId });
        }
        expect(
          await consumeDeliveredInput(db, {
            agentId: f.source.coordinator.id,
            executionGeneration: 0,
            spawnIncarnationId,
            deliveryAttemptId,
          }),
        ).toBe(false);
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, pending.id)),
        ).toHaveLength(0);
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, ordinaryId)),
        ).toHaveLength(1);
        expect(
          (await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0],
        ).toMatchObject({
          returnState: "exempted",
          coordinatorExemption: winner === "failure" ? "source_failed" : "project_link_removed",
          consumedAt: null,
          coordinatorNextAttemptAt: null,
        });
        expect(
          await db
            .select()
            .from(pendingInputCancellations)
            .where(eq(pendingInputCancellations.deliveryAttemptId, deliveryAttemptId)),
        ).toMatchObject([
          { agentId: f.source.coordinator.id, runtimeId: f.runtimeId, spawnIncarnationId },
        ]);
        expect(
          (await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0]
            ?.removedAt,
        ).toBeInstanceOf(Date);
        await dispatchHandoffReturn(db, f.handoff.id);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.refId, f.handoff.id)),
        ).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("uses the live target slug for caller replay and returned references while keeping the history snapshot", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldHandoffReturn(db);
      const slug = `renamed-${ulid().toLowerCase()}`;
      await projectRouter
        .createCaller(browserContext(db, f.source.userId))
        .update({ id: f.target.projectId, slug });
      const replay = await seedDevTaskHandoff(db, f.session, input(f, "return-1"));
      expect(replay).toMatchObject({ created: false, taskId: f.devTask.taskId, projectSlug: slug });
      await dispatchHandoffReturn(db, f.handoff.id);
      const [pending] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, f.handoff.id));
      expect(pending?.payload).toContain(`unc://${slug}/task/${String(f.devTask.number)}`);
      expect(pending?.payload).not.toContain(`unc://${f.handoff.targetProjectSlug}/`);
      expect(
        (await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0]
          ?.targetProjectSlug,
      ).toBe(f.handoff.targetProjectSlug);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("enqueues one durable input and transcript, and consumes only the exact runtime receipt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldHandoffReturn(db);
      await dispatchHandoffReturn(db, f.handoff.id);
      const [pending] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, f.handoff.id));
      if (!pending) throw new Error("return input missing");
      expect(pending.payload).toContain("Build the feature");
      expect(
        (await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0]
          ?.reopenEventId,
      ).toBeNull();
      await expect(
        terminallyRemovePendingInput(db, {
          identity: { id: pending.id, deliveryAttemptId: null, sentSpawnIncarnationId: null },
          reason: "consumed",
        }),
      ).rejects.toThrow("correlated runtime receipt");
      await dispatchHandoffReturn(db, f.handoff.id);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, f.handoff.id)),
      ).toHaveLength(1);
      const deliveryAttemptId = randomUUID();
      const spawnIncarnationId = randomUUID();
      await db
        .update(agents)
        .set({ turnIncarnationId: spawnIncarnationId })
        .where(eq(agents.id, f.source.coordinator.id));
      await db
        .update(pendingAgentInputs)
        .set({
          dispatchClaimedAt: new Date(),
          deliveryAttemptId,
          sentSpawnIncarnationId: spawnIncarnationId,
        })
        .where(eq(pendingAgentInputs.id, pending.id));
      expect(
        await consumeDeliveredInput(db, {
          agentId: f.source.coordinator.id,
          executionGeneration: 0,
          spawnIncarnationId,
          deliveryAttemptId: "stale",
        }),
      ).toBe(false);
      expect(
        await consumeDeliveredInput(db, {
          agentId: f.source.coordinator.id,
          executionGeneration: 0,
          spawnIncarnationId,
          deliveryAttemptId,
        }),
      ).toBe(true);
      await dispatchHandoffReturn(db, f.handoff.id);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, f.handoff.id)),
      ).toHaveLength(0);
      expect(
        (await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0],
      ).toMatchObject({ returnState: "consumed" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["completed", "cancelled", "failed"] as const)(
    "settles a %s source before enqueue",
    async (status) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldHandoffReturn(db);
        await closeHandoffFixtureTask(db, f.source.taskId, status);
        if (status === "completed")
          await confirmTestAgentDataRemoval(db, f.runtimeId, f.source.coordinator.id);
        await dispatchHandoffReturn(db, f.handoff.id);
        const [row] = await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id));
        if (status === "completed") {
          expect(row?.returnState, row?.coordinatorLastError ?? "return not enqueued").toBe(
            "enqueued",
          );
          expect((await resolveTaskState(db, f.source.taskId))?.phase).toBe("execute");
          expect(
            await db
              .select()
              .from(taskFollowupCycleOwners)
              .where(eq(taskFollowupCycleOwners.taskId, f.source.taskId)),
          ).toHaveLength(1);
        } else {
          expect(row).toMatchObject({
            returnState: "exempted",
            coordinatorExemption: status === "failed" ? "source_failed" : "source_cancelled",
          });
          expect((await resolveTaskState(db, f.source.taskId))?.phase).toBe("closed");
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("keeps an offline handoff return beyond the retry budget and wakes it on confirmation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldHandoffReturn(db);
      await closeHandoffFixtureTask(db, f.source.taskId);
      await db
        .update(runtimes)
        .set({
          status: "idle",
          activeConnectionId: null,
          activeConnectionSeq: null,
          connectionLeaseAt: null,
        })
        .where(eq(runtimes.id, f.runtimeId));
      const row = async () =>
        (await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0];
      const job = createHandoffReturnJob(db);
      for (let i = 0; i < 12; i++) {
        const before = await row();
        const [item] = await job.claim(db, {
          limit: 1,
          now: before?.coordinatorNextAttemptAt ?? undefined,
        });
        if (!item) throw new Error("Missing handoff removal waiter");
        expect(item.id).toBe(f.handoff.id);
        await executeDueWorkItem(job, item);
        expect(await row()).toMatchObject({
          returnState: "admitted",
          coordinatorAttempts: before?.coordinatorAttempts,
          coordinatorLastError: "agent_data_removal_pending",
          coordinatorClaimToken: null,
          pendingInputId: null,
        });
      }
      expect(await job.claim(db, { limit: 1 })).toEqual([]);
      await confirmTestAgentDataRemoval(db, f.runtimeId, f.source.coordinator.id);
      const [ready] = await job.claim(db, { limit: 1 });
      if (!ready) throw new Error("Confirmation did not wake the return");
      await executeDueWorkItem(job, ready);
      expect(await row()).toMatchObject({ returnState: "enqueued" });
      expect(await job.claim(db, { limit: 1 })).toEqual([]);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, f.handoff.id)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reopens a native conversational source through the canonical branchless owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldHandoffReturn(db);
      const [source] = await db.select().from(tasks).where(eq(tasks.id, f.source.taskId));
      if (!source) throw new Error("source missing");
      await updateTaskPolicy(db, source.id, {
        kind: "collab",
        executionPolicy: {
          ...source.executionPolicy,
          retention: "conversation",
          deliveryCode: "not_required",
        },
      });
      await makeNativeSource(db, source.id);
      await db.update(agents).set({ branchName: "" }).where(eq(agents.id, f.source.coordinator.id));
      await closeHandoffFixtureTask(db, source.id);
      await confirmTestAgentDataRemoval(db, f.runtimeId, f.source.coordinator.id);
      await dispatchHandoffReturn(db, f.handoff.id);
      const [row] = await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id));
      expect(row?.returnState, row?.coordinatorLastError ?? "return not enqueued").toBe("enqueued");
      const [owner] = await db
        .select()
        .from(taskFollowupCycleOwners)
        .where(eq(taskFollowupCycleOwners.taskId, source.id));
      expect(owner).toMatchObject({ branchName: "", agentId: f.source.coordinator.id });
      expect(row?.reopenEventId).toBe(owner?.reopenedEventId);
      expect(row?.reopenOwnerAgentId).toBe(owner?.agentId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("repairs an unconsumed return removed by success close, then exempts a second close", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldHandoffReturn(db);
      await dispatchHandoffReturn(db, f.handoff.id);
      const deliveryAttemptId = randomUUID();
      const spawnIncarnationId = randomUUID();
      await db
        .update(pendingAgentInputs)
        .set({
          dispatchClaimedAt: new Date(),
          deliveryAttemptId,
          sentSpawnIncarnationId: spawnIncarnationId,
        })
        .where(eq(pendingAgentInputs.refId, f.handoff.id));
      await closeHandoffFixtureTask(db, f.source.taskId);
      await confirmTestAgentDataRemoval(db, f.runtimeId, f.source.coordinator.id);
      const [removed] = await db
        .select()
        .from(taskHandoffs)
        .where(eq(taskHandoffs.id, f.handoff.id));
      expect(removed?.returnState).toBe("removed_before_consumption");
      expect(
        await db
          .select()
          .from(pendingInputCancellations)
          .where(eq(pendingInputCancellations.deliveryAttemptId, deliveryAttemptId)),
      ).toMatchObject([
        { agentId: f.source.coordinator.id, runtimeId: f.runtimeId, spawnIncarnationId },
      ]);
      await dispatchHandoffReturn(db, f.handoff.id);
      const [reopened] = await db
        .select()
        .from(taskHandoffs)
        .where(eq(taskHandoffs.id, f.handoff.id));
      expect(
        reopened?.returnState,
        reopened?.coordinatorLastError ?? "return not re-enqueued",
      ).toBe("enqueued");
      expect(reopened?.reopenEventId).toBeTruthy();
      expect(reopened?.pendingInputId).not.toBe(removed?.pendingInputId);
      await closeHandoffFixtureTask(db, f.source.taskId);
      await dispatchHandoffReturn(db, f.handoff.id);
      const [settled] = await db
        .select()
        .from(taskHandoffs)
        .where(eq(taskHandoffs.id, f.handoff.id));
      expect(settled).toMatchObject({
        returnState: "exempted",
        coordinatorExemption: "source_closed_again_before_consumption",
      });
      await dispatchHandoffReturn(db, f.handoff.id);
      expect(
        await db
          .select()
          .from(taskFollowupCycleOwners)
          .where(eq(taskFollowupCycleOwners.taskId, f.source.taskId)),
      ).toHaveLength(1);
      const entries = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.source.taskId), eq(events.eventType, "SystemInput")));
      expect(JSON.stringify(entries)).toContain("source closed again before consumption");
      const statusOps = (await db.select().from(integrationOutbox)).filter(
        (op) => op.payload.notice?.kind === "handoff_source_closed_again",
      );
      expect(statusOps).toHaveLength(1);
      expect(JSON.stringify(statusOps[0]?.payload)).not.toContain("Build the feature");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { enqueued: false, deletion: "project" },
    { enqueued: true, deletion: "project" },
    { enqueued: false, deletion: "task" },
    { enqueued: true, deletion: "task" },
  ])(
    "preserves target $deletion deletion identity and settles a pending return (enqueued=$enqueued)",
    async ({ enqueued, deletion }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldHandoffReturn(db);
        await makeNativeSource(db, f.source.taskId);
        await materializeHandoffNotices(db, f.handoff.id);
        if (enqueued) await dispatchHandoffReturn(db, f.handoff.id);
        if (deletion === "project") {
          await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
            target: {
              kind: "project",
              accountId: f.source.accountId,
              projectId: f.target.projectId,
            },
            actorUserId: f.source.userId,
            forceAbandonSlackCanvases: false,
            forceAbandonSlackTokens: false,
          });
        } else {
          await db.delete(tasks).where(eq(tasks.id, f.devTask.taskId));
        }
        const [deleted] = await db
          .select()
          .from(taskHandoffs)
          .where(eq(taskHandoffs.id, f.handoff.id));
        expect(deleted).toMatchObject({
          targetProjectId: deletion === "project" ? null : f.target.projectId,
          targetTaskId: null,
          targetProjectIdentity: f.target.projectId,
          targetTaskIdentity: f.devTask.taskId,
          tombstoneState: "target_deleted",
        });
        const replacement = await scaffoldTask(db, {
          accountId: f.source.accountId,
          userId: f.source.userId,
          withWorker: false,
        });
        await db.insert(projectLinks).values({
          id: randomUUID(),
          accountId: f.source.accountId,
          sourceProjectId: f.source.projectId,
          targetProjectId: replacement.projectId,
        });
        const taskCount = (await db.select().from(tasks)).length;
        await expect(
          seedDevTaskHandoff(db, f.session, {
            ...input(f, "return-1"),
            target_project_id: replacement.projectId,
            workflow_id: replacement.workflowId,
          }),
        ).rejects.toThrow("target deleted");
        expect(await db.select().from(tasks)).toHaveLength(taskCount);
        expect(
          await db
            .select()
            .from(taskHandoffs)
            .where(eq(taskHandoffs.sourceTaskIdentity, f.source.taskId)),
        ).toHaveLength(1);
        if (enqueued) await dispatchHandoffReturn(db, f.handoff.id);
        const handoffJob = createHandoffReturnJob(db);
        const claimed = await handoffJob.claim(db, { limit: 1 });
        expect(claimed).toEqual([{ id: f.handoff.id }]);
        for (const item of claimed) await executeDueWorkItem(handoffJob, item);
        await executeDueWorkItem(handoffJob, { id: f.handoff.id });
        // A native source has no channel; its transcript carries the notices.
        expect(await db.select().from(integrationOutbox)).toHaveLength(0);
        expect(
          (await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0],
        ).toMatchObject({
          returnState: "exempted",
          coordinatorExemption: "target_deleted",
          reopenEventId: null,
        });
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.refId, f.handoff.id)),
        ).toHaveLength(0);
        const notices = await db
          .select()
          .from(events)
          .where(
            and(
              eq(events.taskId, f.source.taskId),
              eq(events.dedupeKey, `${f.handoff.id}:return:exempt:target_deleted`),
            ),
          );
        expect(JSON.stringify(notices)).toContain("Result withheld: target deleted");
        expect(JSON.stringify(notices)).not.toContain("Build the feature");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("withdraws an unconsumed input at the canonical dispatch authority seam after unlink", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldHandoffReturn(db);
      await dispatchHandoffReturn(db, f.handoff.id);
      const [pending] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, f.handoff.id));
      if (!pending) throw new Error("return input missing");
      await db.delete(projectLinks).where(eq(projectLinks.sourceProjectId, f.source.projectId));
      const emitted = new EmittedSystemInputs();
      const allowed = await db.transaction(async (tx) => {
        const permission = await prelockPendingHandoffReturn(tx, pending);
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, f.source.taskId))
          .for("no key update");
        return authorizePendingHandoffReturn(tx, pending, permission, emitted);
      });
      expect(allowed).toBe(false);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, pending.id)),
      ).toHaveLength(0);
      expect(
        (await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0],
      ).toMatchObject({
        returnState: "exempted",
        coordinatorExemption: "project_link_removed",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["consumed", "unlink"],
    ["exempted", "unlink"],
    ["consumed", "member"],
    ["exempted", "member"],
  ] as const)(
    "does not starve later work after %s return and %s revocation",
    async (settled, revocation) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldHandoffReturn(db);
        if (settled === "exempted") await closeHandoffFixtureTask(db, f.source.taskId, "cancelled");
        await dispatchHandoffReturn(db, f.handoff.id);
        if (settled === "consumed") {
          const [pending] = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.refId, f.handoff.id));
          if (!pending) throw new Error("pending return missing");
          const deliveryAttemptId = randomUUID();
          const spawnIncarnationId = randomUUID();
          await db
            .update(agents)
            .set({ turnIncarnationId: spawnIncarnationId })
            .where(eq(agents.id, f.source.coordinator.id));
          await db
            .update(pendingAgentInputs)
            .set({
              dispatchClaimedAt: new Date(),
              deliveryAttemptId,
              sentSpawnIncarnationId: spawnIncarnationId,
            })
            .where(eq(pendingAgentInputs.id, pending.id));
          expect(
            await consumeDeliveredInput(db, {
              agentId: f.source.coordinator.id,
              executionGeneration: 0,
              spawnIncarnationId,
              deliveryAttemptId,
            }),
          ).toBe(true);
        }
        let key: string;
        do {
          key = randomUUID();
        } while (
          `devtask_${createHash("sha256").update(`${f.source.taskId}\0${key}`).digest("hex")}` <=
          f.handoff.id
        );
        const later = await seedDevTaskHandoff(db, f.session, input(f, key));
        await closeHandoffFixtureTask(db, later.taskId, "cancelled");
        const [laterHandoff] = await db
          .select()
          .from(taskHandoffs)
          .where(eq(taskHandoffs.targetTaskId, later.taskId));
        if (!laterHandoff) throw new Error("later handoff missing");
        const admin = randomUUID();
        await db.insert(users).values({ id: admin, name: "Owner", email: `${admin}@example.test` });
        await db.insert(members).values({
          id: randomUUID(),
          organizationId: f.source.accountId,
          userId: admin,
          role: "owner",
          createdAt: new Date(),
        });
        const ctx = browserContext(db, admin);
        if (revocation === "unlink") {
          await projectRouter
            .createCaller(ctx)
            .removeLink({ projectId: f.source.projectId, targetProjectId: f.target.projectId });
        } else {
          const [member] = await db
            .update(members)
            .set({ role: "member" })
            .where(
              and(
                eq(members.organizationId, f.source.accountId),
                eq(members.userId, f.source.userId),
              ),
            )
            .returning();
          if (!member) throw new Error("member missing");
          await memberRouter
            .createCaller(ctx)
            .remove({ accountId: f.source.accountId, memberId: member.id });
        }
        const row = async (id: string) =>
          (await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, id)))[0];
        expect(await row(f.handoff.id)).toMatchObject({
          returnState: settled,
          coordinatorNextAttemptAt: null,
        });
        const job = createHandoffReturnJob(db);
        const [first] = await job.claim(db, { limit: 1 });
        expect(first?.id).toBe(f.handoff.id);
        if (!first) throw new Error("withheld notice not claimed");
        await executeDueWorkItem(job, first);
        expect(await row(f.handoff.id)).toMatchObject({
          returnState: settled,
          coordinatorNextAttemptAt: null,
          noticeDueAt: null,
        });
        // Stale settled deadlines are not coordinator demand, independently of their producer.
        await db
          .update(taskHandoffs)
          .set({ coordinatorNextAttemptAt: new Date(0) })
          .where(eq(taskHandoffs.id, f.handoff.id));
        const [second] = await job.claim(db, { limit: 1 });
        expect(second?.id).toBe(laterHandoff.id);
        if (!second) throw new Error("later work starved");
        await executeDueWorkItem(job, second);
        expect(await row(laterHandoff.id)).toMatchObject({
          noticeDueAt: null,
          coordinatorNextAttemptAt: null,
          returnState: "exempted",
        });
        expect(await job.claim(db, { limit: 1 })).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["unlink", "member"])("withholds a return after %s revocation", async (revocation) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldHandoffReturn(db);
      await closeHandoffFixtureTask(db, f.source.taskId);
      if (revocation === "unlink")
        await db.delete(projectLinks).where(eq(projectLinks.sourceProjectId, f.source.projectId));
      else
        await db
          .delete(members)
          .where(
            and(
              eq(members.organizationId, f.source.accountId),
              eq(members.userId, f.source.userId),
            ),
          );
      await dispatchHandoffReturn(db, f.handoff.id);
      const [row] = await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id));
      expect(row).toMatchObject({
        returnState: "exempted",
        coordinatorExemption:
          revocation === "unlink" ? "project_link_removed" : "principal_ineligible",
      });
      expect((await resolveTaskState(db, f.source.taskId))?.phase).toBe("closed");
      const entries = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.source.taskId), eq(events.eventType, "SystemInput")));
      expect(JSON.stringify(entries)).toContain("Result withheld");
      expect(JSON.stringify(entries)).not.toContain("Build the feature");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("registered handoff notices", () => {
  it("sends one content-free source-closed-again status only to the private origin", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldHandoffReturn(db);
      const [origin] = await db
        .update(taskChannels)
        .set({
          privacy: "private",
          ownerUserId: f.source.userId,
        })
        .where(eq(taskChannels.taskId, f.source.taskId))
        .returning();
      if (!origin) throw new Error("origin missing");
      await db
        .update(tasks)
        .set({
          integrationOriginChannelKey: origin.logicalKey,
          automaticResultChannelKey: origin.logicalKey,
        })
        .where(eq(tasks.id, f.source.taskId));
      await db
        .update(taskHandoffs)
        .set({ originLogicalKey: origin.logicalKey })
        .where(eq(taskHandoffs.id, f.handoff.id));
      const publicChannelId = randomUUID();
      await db.insert(taskChannels).values({
        id: publicChannelId,
        taskId: f.source.taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: "public-results",
        result: true,
        coordinates: { installationId: f.integration.id, channel: "CGENERAL", thread_ts: "1.0" },
      });
      ensureRoutingProviders();
      const outbound = getIntegrationProvider("slack").channelKinds?.thread?.outbound;
      if (!outbound?.resolveDisplayName) throw new Error("display resolver missing");
      vi.spyOn(outbound, "resolveDisplayName").mockResolvedValue("#general");
      await closeHandoffFixtureTask(db, f.source.taskId);
      await confirmTestAgentDataRemoval(db, f.runtimeId, f.source.coordinator.id);
      await dispatchHandoffReturn(db, f.handoff.id);
      await closeHandoffFixtureTask(db, f.source.taskId);
      await dispatchHandoffReturn(db, f.handoff.id);
      await dispatchHandoffReturn(db, f.handoff.id);
      const ops = (await db.select().from(integrationOutbox)).filter(
        (op) => op.payload.notice?.kind === "handoff_source_closed_again",
      );
      expect(ops).toHaveLength(1);
      expect(ops[0]?.channelId).toBe(origin.id);
      const exempted = (
        await db.select().from(events).where(eq(events.taskId, f.source.taskId))
      ).find(
        (event) =>
          event.dedupeKey ===
          `${f.handoff.id}:return:exempt:source_closed_again_before_consumption`,
      );
      expect(JSON.stringify(exempted?.payload)).toContain("Coordinator delivery exempted");
      expect((await resolveTaskState(db, f.source.taskId))?.phase).toBe("closed");
      const skip = (await db.select().from(events).where(eq(events.taskId, f.source.taskId))).find(
        (event) => event.payload.type === "TaskAutomaticDeliverySkipped",
      );
      expect(skip?.payload).toMatchObject({ channelDisplayName: "#general" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles a native source's revoked return with a content-free transcript notice", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldDevTaskHandoff(db);
      await makeNativeSource(db, f.source.taskId);
      const created = await seedDevTaskHandoff(db, f.session, input(f));
      const [handoff] = await db
        .select()
        .from(taskHandoffs)
        .where(eq(taskHandoffs.targetTaskId, created.taskId));
      if (!handoff) throw new Error("missing handoff");
      await materializeHandoffNotices(db, handoff.id);
      await db.delete(projectLinks).where(eq(projectLinks.sourceProjectId, f.source.projectId));
      await closeHandoffFixtureTask(db, created.taskId, "cancelled");
      await materializeHandoffNotices(db, handoff.id);
      const [settled] = await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, handoff.id));
      expect(settled).toMatchObject({
        coordinatorExemption: "project_link_removed",
        returnState: "exempted",
        noticeExemption: "project_link_removed",
      });
      expect(await db.select().from(integrationOutbox)).toHaveLength(0);
      const notices = await db
        .select()
        .from(events)
        .where(
          and(
            eq(events.taskId, f.source.taskId),
            eq(events.dedupeKey, `${handoff.id}:return:exempt:project_link_removed`),
          ),
        );
      expect(notices).toHaveLength(1);
      expect(JSON.stringify(notices[0]?.payload)).toContain(
        "Result withheld: project link removed",
      );
      expect(JSON.stringify(notices[0]?.payload)).not.toContain(input(f).title);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("records a withheld notice in the transcript when the return was already consumed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldHandoffReturn(db);
      await makeNativeSource(db, f.source.taskId);
      await db
        .update(taskHandoffs)
        .set({ returnState: "consumed" })
        .where(eq(taskHandoffs.id, f.handoff.id));
      await db.delete(projectLinks).where(eq(projectLinks.sourceProjectId, f.source.projectId));
      await db
        .update(taskHandoffs)
        .set({ noticeDueAt: new Date() })
        .where(eq(taskHandoffs.id, f.handoff.id));
      await materializeHandoffNotices(db, f.handoff.id);
      await materializeHandoffNotices(db, f.handoff.id);
      const notices = await db
        .select()
        .from(events)
        .where(
          and(
            eq(events.taskId, f.source.taskId),
            eq(events.dedupeKey, `${f.handoff.id}:return:withheld:project_link_removed`),
          ),
        );
      expect(notices).toHaveLength(1);
      expect(JSON.stringify(notices[0]?.payload)).toContain(
        "Result withheld: project link removed",
      );
      expect(
        (await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0],
      ).toMatchObject({ returnState: "consumed", noticeExemption: "project_link_removed" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it.each(
  [false, true].flatMap((renamed) =>
    (["task", "plan", "planRevision"] as const).map((kind) => ({ renamed, kind })),
  ),
)(
  "historical private $kind journal remains denied after an older project adopts its slug (intermediate rename=$renamed)",
  async ({ renamed, kind }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldHandoffReturn(db);
      const targetSlug = renamed
        ? `intermediate-${ulid().toLowerCase()}`
        : f.handoff.targetProjectSlug;
      if (renamed)
        await projectRouter
          .createCaller(browserContext(db, f.source.userId))
          .update({ id: f.target.projectId, slug: targetSlug });
      const replacement = await scaffoldTask(db, {
        accountId: f.source.accountId,
        userId: f.source.userId,
        taskNumber: f.devTask.number,
        withWorker: false,
      });
      const [origin] = await db
        .update(taskChannels)
        .set({
          provider: "slack",
          kind: "dm",
          coordinates: {},
          privacy: "private",
          ownerUserId: f.source.userId,
        })
        .where(eq(taskChannels.taskId, f.source.taskId))
        .returning();
      if (!origin) throw new Error("missing origin");
      await db
        .update(tasks)
        .set({
          integrationOriginChannelKey: origin.logicalKey,
          automaticResultChannelKey: origin.logicalKey,
        })
        .where(eq(tasks.id, f.source.taskId));
      const viewerId = ulid();
      await db
        .insert(users)
        .values({ id: viewerId, name: "Viewer", email: `${viewerId}@review.test` });
      await db.insert(members).values({
        id: ulid(),
        organizationId: f.source.accountId,
        userId: viewerId,
        role: "member",
        createdAt: new Date(),
      });
      let ref = `unc://${targetSlug}/task/${f.devTask.number}`;
      if (kind !== "task") {
        const { ensureTaskPlanCycleClaimTx } = await import("@/server/engine/plan-serial");
        const { taskPlanCycleClaims } = await import("@/server/db/schema");
        await ensureTaskPlanCycleClaimTx(db, f.devTask.taskId, 1);
        await ensureTaskPlanCycleClaimTx(db, replacement.taskId, 1);
        const [privatePlan] = await db
          .select()
          .from(taskPlanCycleClaims)
          .where(eq(taskPlanCycleClaims.taskId, f.devTask.taskId));
        const [ordinaryPlan] = await db
          .select()
          .from(taskPlanCycleClaims)
          .where(eq(taskPlanCycleClaims.taskId, replacement.taskId));
        if (!privatePlan || !ordinaryPlan) throw new Error("missing colliding plans");
        expect(privatePlan.number).toBe(ordinaryPlan.number);
        ref = `unc://${targetSlug}/plan/${privatePlan.number}${kind === "planRevision" ? "-1" : ""}`;
      }
      const rows = [];
      for (const payload of [
        { type: "McpToolCall", tool: "read", args: JSON.stringify({ ref }) },
        {
          type: "McpToolCall",
          tool: "ask_agent",
          args: JSON.stringify({ question: `PRIVATE-HANDOFF-SENTINEL: please inspect ${ref}` }),
        },
      ] as const) {
        for (const bind of [false, true]) {
          const taskRefBindings = bind
            ? await captureMcpTaskReferences(db, f.source.accountId, { args: payload.args })
            : undefined;
          const entry = await db.transaction((tx) =>
            insertTaskEventRowIfAbsent(tx, {
              taskId: f.source.taskId,
              agentId: null,
              eventType: "McpToolCall",
              source: "system",
              dedupeKey: `older-slug:${payload.tool}:${String(bind)}`,
              payload: { ...payload, ...(taskRefBindings ? { taskRefBindings } : {}) },
            }),
          );
          if (!entry.row) throw new Error("missing journal");
          rows.push(entry.row);
        }
      }
      const before = await projectHandoffEvents(db, rows, viewerId);
      expect(before).toEqual(rows);
      await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
        target: { kind: "project", accountId: f.source.accountId, projectId: f.target.projectId },
        actorUserId: f.source.userId,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      });
      await projectRouter
        .createCaller(browserContext(db, f.source.userId))
        .update({ id: replacement.projectId, slug: targetSlug });
      const after = await projectHandoffEvents(db, rows, viewerId);
      expect(after.every((row) => row.payload.type === "SystemInput")).toBe(true);
      expect(JSON.stringify(after)).not.toContain("PRIVATE-HANDOFF-SENTINEL");
      expect(JSON.stringify(after)).not.toContain(ref);
      const ordinary = await db.transaction((tx) =>
        insertTaskEventRowIfAbsent(tx, {
          taskId: replacement.taskId,
          agentId: null,
          eventType: "McpToolCall",
          source: "system",
          dedupeKey: "ordinary-post-adoption",
          payload: { type: "McpToolCall", tool: "read", args: JSON.stringify({ ref }) },
        }),
      );
      if (!ordinary.row) throw new Error("missing ordinary journal");
      expect(await projectHandoffEvents(db, [ordinary.row], viewerId)).toEqual([ordinary.row]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it("retained ordinary journals do not inherit unrelated same-number handoff denial", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const f = await scaffoldHandoffReturn(db);
    const ordinary = await scaffoldTask(db, {
      accountId: f.source.accountId,
      userId: f.source.userId,
      taskNumber: f.devTask.number,
      withWorker: false,
    });
    const ref = `unc://${ordinary.projectSlug}/task/${ordinary.taskNumber}`;
    const entry = await db.transaction((tx) =>
      insertTaskEventRowIfAbsent(tx, {
        taskId: ordinary.taskId,
        agentId: null,
        source: "system",
        eventType: "McpToolCall",
        dedupeKey: "review-unrelated-retained",
        payload: { type: "McpToolCall", tool: "read", args: JSON.stringify({ ref }) },
      }),
    );
    if (!entry.row) throw new Error("missing row");
    expect(await projectHandoffEvents(db, [entry.row], f.source.userId)).toEqual([entry.row]);
    await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
      target: { kind: "project", accountId: f.source.accountId, projectId: f.target.projectId },
      actorUserId: f.source.userId,
      forceAbandonSlackCanvases: false,
      forceAbandonSlackTokens: false,
    });
    const after = await projectHandoffEvents(db, [entry.row], f.source.userId);
    expect(after).toEqual([entry.row]);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("retained result identity cannot replace a different private argument identity", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const f = await scaffoldHandoffReturn(db);
    const [origin] = await db
      .update(taskChannels)
      .set({
        provider: "slack",
        kind: "dm",
        coordinates: {},
        privacy: "private",
        ownerUserId: f.source.userId,
      })
      .where(eq(taskChannels.taskId, f.source.taskId))
      .returning();
    if (!origin) throw new Error("missing origin");
    await db
      .update(tasks)
      .set({
        integrationOriginChannelKey: origin.logicalKey,
        automaticResultChannelKey: origin.logicalKey,
      })
      .where(eq(tasks.id, f.source.taskId));
    const otherSource = await scaffoldTask(db, {
      accountId: f.source.accountId,
      userId: f.source.userId,
      withWorker: false,
    });
    const otherTarget = await scaffoldTask(db, {
      accountId: f.source.accountId,
      userId: f.source.userId,
      withWorker: false,
      taskNumber: 1,
    });
    await db.insert(projectLinks).values({
      id: ulid(),
      accountId: f.source.accountId,
      sourceProjectId: otherSource.projectId,
      targetProjectId: otherTarget.projectId,
    });
    const privateRef = `unc://${f.handoff.targetProjectSlug}/task/${f.devTask.number}`;
    const args = {
      target_project_id: otherTarget.projectId,
      workflow_id: otherTarget.workflowId,
      idempotency_key: `PRIVATE-ARGUMENT-SENTINEL:followup:${privateRef}`,
      title: "Public followup",
      brief: "Ordinary public implementation",
    };
    const publicTarget = await seedDevTaskHandoff(
      db,
      buildMcpSession(otherSource, "coordinator"),
      args,
    );
    expect(publicTarget.number).toBe(f.devTask.number);
    const viewerId = ulid();
    await db
      .insert(users)
      .values({ id: viewerId, name: "Viewer", email: `${viewerId}@review.test` });
    await db.insert(members).values({
      id: ulid(),
      organizationId: f.source.accountId,
      userId: viewerId,
      role: "member",
      createdAt: new Date(),
    });
    const entry = await db.transaction((tx) =>
      insertTaskEventRowIfAbsent(tx, {
        taskId: otherSource.taskId,
        agentId: null,
        source: "system",
        eventType: "McpToolCall",
        dedupeKey: "review-mismatched-result",
        payload: {
          type: "McpToolCall",
          tool: "create_task",
          args: JSON.stringify(args),
          entityRef: {
            kind: "task",
            taskDbId: publicTarget.taskId,
            projectId: otherTarget.projectId,
          },
        },
      }),
    );
    if (!entry.row) throw new Error("missing journal");
    const control = {
      ...entry.row,
      payload: {
        type: "McpToolCall" as const,
        tool: "read",
        args: JSON.stringify({ ref: privateRef }),
      },
    };
    expect((await projectHandoffEvents(db, [control], viewerId))[0]?.payload.type).toBe(
      "McpToolCall",
    );
    const projected = await projectHandoffEvents(db, [entry.row], viewerId);
    expect(projected[0]?.payload.type).toBe("McpToolCall");
    expect(JSON.stringify(projected)).toContain("PRIVATE-ARGUMENT-SENTINEL");
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("a later private handoff cannot retroactively revoke an older ordinary journal", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const f = await scaffoldDevTaskHandoff(db);
    const ordinary = await scaffoldTask(db, {
      accountId: f.source.accountId,
      userId: f.source.userId,
      withWorker: false,
      taskNumber: 2,
    });
    const [origin] = await db
      .update(taskChannels)
      .set({
        provider: "slack",
        kind: "dm",
        coordinates: {},
        privacy: "private",
        ownerUserId: f.source.userId,
      })
      .where(eq(taskChannels.taskId, f.source.taskId))
      .returning();
    if (!origin) throw new Error("missing origin");
    await db
      .update(tasks)
      .set({
        integrationOriginChannelKey: origin.logicalKey,
        automaticResultChannelKey: origin.logicalKey,
      })
      .where(eq(tasks.id, f.source.taskId));
    const viewerId = ulid();
    await db
      .insert(users)
      .values({ id: viewerId, name: "Viewer", email: `${viewerId}@review.test` });
    await db.insert(members).values({
      id: ulid(),
      organizationId: f.source.accountId,
      userId: viewerId,
      role: "member",
      createdAt: new Date(),
    });
    const ref = `unc://${ordinary.projectSlug}/task/${ordinary.taskNumber}`;
    const entry = await db.transaction((tx) =>
      insertTaskEventRowIfAbsent(tx, {
        taskId: ordinary.taskId,
        agentId: null,
        source: "system",
        eventType: "McpToolCall",
        dedupeKey: "review-before-other-target-birth",
        payload: { type: "McpToolCall", tool: "read", args: JSON.stringify({ ref }) },
      }),
    );
    if (!entry.row) throw new Error("missing journal");
    expect(await projectHandoffEvents(db, [entry.row], viewerId)).toEqual([entry.row]);
    const target = await seedDevTaskHandoff(db, f.session, input(f, "review-later-target"));
    expect(target.number).toBe(ordinary.taskNumber);
    const [h] = await db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.targetTaskId, target.taskId));
    if (!h) throw new Error("handoff missing");
    expect(h.createdAt.getTime()).toBeGreaterThan(entry.row.createdAt.getTime());
    const after = await projectHandoffEvents(db, [entry.row], viewerId);
    expect(after).toEqual([entry.row]);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("records target label history atomically through project writes", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const f = await scaffoldHandoffReturn(db);
    const load = async () => {
      const [row] = await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id));
      if (!row) throw new Error("handoff missing");
      return row;
    };
    const initial = await load();
    expect(initial.targetLabelHistory).toEqual([
      {
        projectId: f.target.projectId,
        projectSlug: f.handoff.targetProjectSlug,
        validFrom: initial.createdAt.toISOString(),
        validUntil: null,
      },
    ]);
    const slug = `history-${ulid().toLowerCase()}`;
    const rename = () =>
      projectRouter
        .createCaller(browserContext(db, f.source.userId))
        .update({ id: f.target.projectId, slug });
    await rename();
    const renamed = await load();
    expect(renamed.targetLabelHistory).toHaveLength(2);
    expect(renamed.targetLabelHistory?.[0]).toMatchObject({
      projectId: f.target.projectId,
      projectSlug: f.handoff.targetProjectSlug,
      validFrom: initial.targetLabelHistory?.[0]?.validFrom,
    });
    expect(renamed.targetLabelHistory?.[0]?.validUntil).toBeTypeOf("string");
    expect(renamed.targetLabelHistory?.[1]).toEqual({
      projectId: f.target.projectId,
      projectSlug: slug,
      validFrom: renamed.targetLabelHistory?.[0]?.validUntil,
      validUntil: null,
    });
    await rename();
    expect((await load()).targetLabelHistory).toEqual(renamed.targetLabelHistory);
    await db.transaction((tx) =>
      withHandoffProjectLabelWrite(
        tx,
        f.target.projectId,
        "cas-lost",
        () => Promise.resolve([]),
        (rows) => rows.length > 0,
      ),
    );
    expect((await load()).targetLabelHistory).toEqual(renamed.targetLabelHistory);
    await expect(
      db.transaction(async (tx) => {
        await withHandoffProjectLabelWrite(
          tx,
          f.target.projectId,
          "rollback-label",
          () =>
            tx
              .update(projects)
              .set({ slug: "rollback-label" })
              .where(eq(projects.id, f.target.projectId))
              .returning({ id: projects.id }),
          (rows) => rows.length > 0,
        );
        throw new Error("history rollback");
      }),
    ).rejects.toThrow("history rollback");
    expect((await load()).targetLabelHistory).toEqual(renamed.targetLabelHistory);
    const [project] = await db.select().from(projects).where(eq(projects.id, f.target.projectId));
    expect(project?.slug).toBe(slug);
    const second = await seedDevTaskHandoff(db, f.session, {
      ...input(f, "history-second"),
      title: "Second history",
    });
    await db
      .update(taskHandoffs)
      .set({ returnState: "consumed", consumedAt: new Date() })
      .where(eq(taskHandoffs.id, initial.id));
    await db
      .update(taskHandoffs)
      .set({ returnState: "exempted", coordinatorExemption: "source_failed" })
      .where(eq(taskHandoffs.targetTaskIdentity, second.taskId));
    // This project fixture has not launched its placeholder agent.
    await db
      .update(agents)
      .set({ worktreePath: "" })
      .where(
        and(
          eq(agents.id, f.target.coordinator.id),
          isNull(agents.runtimeId),
          isNull(agents.sessionId),
          isNull(agents.pid),
        ),
      );
    const deletion = await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
      target: { kind: "project", accountId: f.source.accountId, projectId: f.target.projectId },
      actorUserId: f.source.userId,
      forceAbandonSlackCanvases: false,
      forceAbandonSlackTokens: false,
    });
    expect(deletion).toEqual({ status: "deleted" });
    const deleted = await load();
    expect(deleted.returnState).toBe("consumed");
    expect(deleted.consumedAt).not.toBeNull();
    expect(deleted.targetLabelHistory?.[0]).toEqual(renamed.targetLabelHistory?.[0]);
    expect(deleted.targetLabelHistory?.[1]).toMatchObject({
      projectId: f.target.projectId,
      projectSlug: slug,
    });
    expect(deleted.targetLabelHistory?.[1]?.validUntil).toBeTypeOf("string");
    const [exempted] = await db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.targetTaskIdentity, second.taskId));
    expect(exempted?.returnState).toBe("exempted");
    expect(exempted?.coordinatorExemption).toBe("source_failed");
    expect(exempted?.targetLabelHistory?.[0]?.validUntil).not.toBeNull();
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it.each(["admitted", "enqueued", "claimed", "consumed", "exempted"] as const)(
  "retention settles only the deleting target and preserves settled evidence (%s)",
  async (state) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldHandoffReturn(db);
      const sibling = await seedDevTaskHandoff(db, f.session, {
        target_project_id: f.target.projectId,
        workflow_id: f.target.workflowId,
        idempotency_key: "retained-sibling",
        title: "Sibling",
        brief: "Sibling brief",
      });
      await installLegacyTaskStatusPreset(db, sibling.taskId, "running");
      await closeHandoffFixtureTask(db, sibling.taskId);
      await db.transaction((tx) => admitHandoffReturn(tx, sibling.taskId));
      const [siblingHandoff] = await db
        .select()
        .from(taskHandoffs)
        .where(eq(taskHandoffs.targetTaskId, sibling.taskId));
      if (!siblingHandoff) throw new Error("sibling handoff missing");
      await dispatchHandoffReturn(db, siblingHandoff.id);
      const spawnIncarnationId = randomUUID(),
        deliveryAttemptId = randomUUID();
      await db
        .update(agents)
        .set({ turnIncarnationId: spawnIncarnationId })
        .where(eq(agents.id, f.source.coordinator.id));
      if (state !== "admitted" && state !== "exempted")
        await dispatchHandoffReturn(db, f.handoff.id);
      if (state === "claimed" || state === "consumed") {
        await db
          .update(pendingAgentInputs)
          .set({
            dispatchClaimedAt: new Date(),
            deliveryAttemptId,
            sentSpawnIncarnationId: spawnIncarnationId,
          })
          .where(eq(pendingAgentInputs.refId, f.handoff.id));
      }
      const identity = {
        agentId: f.source.coordinator.id,
        executionGeneration: 0,
        spawnIncarnationId,
        deliveryAttemptId,
      };
      if (state === "consumed") expect(await consumeDeliveredInput(db, identity)).toBe(true);
      if (state === "exempted")
        await db
          .update(taskHandoffs)
          .set({
            returnState: "exempted",
            coordinatorExemption: "source_failed",
            coordinatorNextAttemptAt: null,
          })
          .where(eq(taskHandoffs.id, f.handoff.id));
      const [before] = await db
        .select()
        .from(taskHandoffs)
        .where(eq(taskHandoffs.id, f.handoff.id));
      const { taskStates } = await import("@/server/db/schema");
      const { retainArchivedTask, shifted, DAY_MS } =
        await import("../helpers/task-retention-due-work");
      await db
        .update(taskStates)
        .set({ finishedAt: shifted(-31 * DAY_MS) })
        .where(eq(taskStates.taskId, f.devTask.taskId));
      await db
        .update(projects)
        .set({ taskDataRetentionDays: 30 })
        .where(eq(projects.id, f.target.projectId));
      await retainArchivedTask(db, f.devTask.taskId);
      const [after] = await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id));
      expect(after?.tombstoneState).toBe("target_deleted");
      expect(after?.returnState).toBe(state === "consumed" ? "consumed" : "exempted");
      expect(after?.coordinatorExemption).toBe(
        state === "consumed" ? null : state === "exempted" ? "source_failed" : "target_deleted",
      );
      expect(after?.consumedAt).toEqual(before?.consumedAt);
      expect(await consumeDeliveredInput(db, identity)).toBe(false);
      expect(
        await db
          .select()
          .from(pendingInputCancellations)
          .where(eq(pendingInputCancellations.deliveryAttemptId, deliveryAttemptId)),
      ).toHaveLength(state === "claimed" ? 1 : 0);
      const [other] = await db
        .select()
        .from(taskHandoffs)
        .where(eq(taskHandoffs.id, siblingHandoff.id));
      expect(other?.returnState).toBe("enqueued");
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, siblingHandoff.id)),
      ).toHaveLength(1);
      await dispatchHandoffReturn(db, f.handoff.id);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, f.handoff.id)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

describe("linked child admission authority", () => {
  async function childFixture(db: Parameters<typeof scaffoldTask>[0]) {
    const parent = await scaffoldTask(db, { withWorker: false });
    await updateTaskPolicy(db, parent.taskId, { kind: "collab", deliveryCode: "not_required" });
    const child = await scaffoldTask(db, {
      accountId: parent.accountId,
      userId: parent.userId,
      withWorker: false,
      withoutCheckout: true,
    });
    await db.update(tasks).set({ parentTaskId: parent.taskId }).where(eq(tasks.id, child.taskId));
    const linkId = ulid();
    await db.insert(projectLinks).values({
      id: linkId,
      accountId: parent.accountId,
      sourceProjectId: parent.projectId,
      targetProjectId: child.projectId,
    });
    const admission = await db.transaction((tx) =>
      insertChildAdmission(tx, {
        id: ulid(),
        accountId: parent.accountId,
        parentTaskId: parent.taskId,
        parentTaskIdentity: parent.taskId,
        childTaskId: child.taskId,
        childTaskIdentity: child.taskId,
        sourceProjectId: parent.projectId,
        sourceProjectIdentity: parent.projectId,
        targetProjectId: child.projectId,
        targetProjectIdentity: child.projectId,
        childNumber: child.taskNumber,
        principalUserId: parent.userId,
        admissionSource: {
          kind: "collab_parent",
          parentTaskId: parent.taskId,
          principalSource: { sourceTaskId: parent.taskId, loopRevisionId: null },
          createCommandId: "child:create",
          requestHash: "child:hash",
        },
      }),
    );
    return { parent, child, linkId, admission };
  }

  it("prelocks a downward marked input on a regular linked child before its task owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await childFixture(db);
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: f.child.taskId,
        targetAgentId: f.child.coordinator.id,
        kind: "review_notice",
        notificationId: childAdmissionMarker(f.admission.id, "ask:question").dedupeKey,
        payload: "parent question",
      });
      const [recipient] = await db
        .select({
          kind: tasks.kind,
          parentTaskId: tasks.parentTaskId,
          goalTaskId: tasks.goalTaskId,
        })
        .from(tasks)
        .where(eq(tasks.id, f.child.taskId));
      expect(recipient).toMatchObject({ kind: "regular", parentTaskId: f.parent.taskId });
      const observed = observeTestDatabase(pglite);
      await observed.db.transaction((tx) =>
        lockLinkedChildInputsForTask(tx, f.child.taskId, recipient),
      );
      const parentLock = observed.queries.findIndex(
        (query) =>
          query.sql.includes('"tasks"') &&
          query.sql.includes("for no key update") &&
          query.params.includes(f.parent.taskId),
      );
      expect(parentLock).toBeGreaterThanOrEqual(0);
      expect(
        observed.queries.some(
          (query) =>
            query.sql.includes('"project_links"') ||
            query.sql.includes('"members"') ||
            (query.sql.includes("for no key update") && query.params.includes(f.child.taskId)),
        ),
      ).toBe(false);
      // A goal child's parent is its goal; a parentless regular task has no linked edge.
      expect(
        mayHoldLinkedChildInput({
          kind: "regular",
          parentTaskId: f.parent.taskId,
          goalTaskId: f.parent.taskId,
        }),
      ).toBe(false);
      expect(
        mayHoldLinkedChildInput({ kind: "regular", parentTaskId: null, goalTaskId: null }),
      ).toBe(false);
      expect(
        mayHoldLinkedChildInput({ kind: "collab", parentTaskId: null, goalTaskId: null }),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("loads deletion-safe admission separately from handoffs and validates structural authority", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await childFixture(db);
      expect(await loadChildAdmission(db, f.child.taskId)).toEqual(f.admission);
      expect(await loadChildAdmissionsForParent(db, f.parent.taskId)).toEqual([f.admission]);
      expect(await db.select().from(taskHandoffs)).toEqual([]);
      const observed = observeTestDatabase(pglite);
      const projected = await observed.db.transaction(async (tx) => {
        await tx.select().from(tasks).where(eq(tasks.id, f.parent.taskId)).for(TASK_ROW_LOCK);
        await tx.select().from(tasks).where(eq(tasks.id, f.child.taskId)).for(TASK_ROW_LOCK);
        const before = observed.queries.length;
        const authorized = await authorizeLinkedChild(tx, f.admission);
        expect(
          observed.queries
            .slice(before)
            .some(
              ({ sql }) =>
                sql.includes('"project_links"') ||
                sql.includes('"members"') ||
                /for (?:no key )?update|for (?:key )?share/i.test(sql),
            ),
        ).toBe(false);
        return authorized;
      });
      expect(projected.principalUserId).toBe(f.parent.userId);
      expect(projected.child.id).toBe(f.child.taskId);
      expect(f.admission.targetLabelHistory[0]).toMatchObject({
        projectId: f.child.projectId,
        projectSlug: f.child.projectSlug,
        validUntil: null,
      });
      const nextSlug = `child-${ulid().toLowerCase().slice(-12)}`;
      await db.transaction((tx) =>
        withHandoffProjectLabelWrite(
          tx,
          f.child.projectId,
          nextSlug,
          async () => {
            await tx
              .update(projects)
              .set({ slug: nextSlug })
              .where(eq(projects.id, f.child.projectId));
            return true;
          },
          (written) => written,
        ),
      );
      const renamed = await loadChildAdmission(db, f.child.taskId);
      expect(renamed?.targetLabelHistory).toHaveLength(2);
      expect(renamed?.targetLabelHistory[0]?.validUntil).not.toBeNull();
      expect(renamed?.targetLabelHistory[1]).toMatchObject({
        projectId: f.child.projectId,
        projectSlug: nextSlug,
        validUntil: null,
      });
      const session = buildMcpSession(f.parent, "coordinator", {
        taskKind: "collab",
        childParent: "collab",
        scopeTaskId: f.parent.taskId,
      });
      await db.transaction(async (tx) => {
        await resolveDirectChild(tx, session, formatTaskRef(nextSlug, f.child.taskNumber), {
          authorityOnly: true,
        });
        await lockParentCommandAuthority(tx, session);
        expect(
          (await resolveDirectChild(tx, session, formatTaskRef(nextSlug, f.child.taskNumber))).id,
        ).toBe(f.child.taskId);
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["principal_mismatch", "missing_receipt"] as const)(
    "denies %s before child use",
    async (reason) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await childFixture(db);
        let admission = f.admission;
        if (reason === "principal_mismatch") admission = { ...admission, principalUserId: ulid() };
        if (reason === "missing_receipt")
          await db
            .update(tasks)
            .set({
              creationCommandId: null,
              creationCommandScope: null,
              creationCommandScopeId: null,
              creationRequestHash: null,
            })
            .where(eq(tasks.id, f.parent.taskId));
        await expect(
          db.transaction(async (tx) => {
            await tx.select().from(tasks).where(eq(tasks.id, f.parent.taskId)).for(TASK_ROW_LOCK);
            await tx.select().from(tasks).where(eq(tasks.id, f.child.taskId)).for(TASK_ROW_LOCK);
            return authorizeLinkedChild(tx, admission);
          }),
        ).rejects.toBeInstanceOf(HandoffRefusal);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("ancestry crosses nested goals using only parent_task_id and detects cycles", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await childFixture(db);
      const descendant = await scaffoldTask(db, {
        accountId: f.parent.accountId,
        userId: f.parent.userId,
        withWorker: false,
      });
      await db
        .update(tasks)
        .set({ parentTaskId: f.child.taskId })
        .where(eq(tasks.id, descendant.taskId));
      await updateTaskPolicy(db, f.child.taskId, { kind: "goal" });
      expect((await resolveAdmissionAncestry(db, descendant.taskId))?.id).toBe(f.admission.id);
      // A create_task draft follows its related edge to the creator's admission.
      const draftId = await insertCreatedDraft(db, {
        projectId: descendant.projectId,
        creatorTaskId: descendant.taskId,
        userId: f.parent.userId,
        number: 50,
      });
      // A long task journal must not make the draft-provenance probe scan it.
      await db.execute(sql`
        INSERT INTO events (id, task_id, event_type, source, payload)
        SELECT '01KZZZZZZZ' || lpad(g::text, 16, '0'), ${draftId}, 'AgentMessage', 'agent', '{}'::jsonb
        FROM generate_series(1, 2000) g`);
      await db.execute(sql`ANALYZE events`);
      const observed = observeTestDatabase(pglite);
      expect((await resolveAdmissionAncestry(observed.db, draftId))?.id).toBe(f.admission.id);
      const chain = observed.queries.find((query) => query.sql.includes("WITH RECURSIVE chain"));
      if (!chain) throw new Error("missing ancestry chain statement");
      const explained = await pglite.query<ExplainRow>(
        `EXPLAIN (FORMAT JSON) ${chain.sql}`,
        chain.params,
      );
      const eventScans = nodes(planRoot(explained.rows)).filter(
        (node) => node["Relation Name"] === "events",
      );
      // The provenance subplan is planned once per chain step, on the TaskCreated index.
      expect(eventScans.map((node) => node["Index Name"])).toEqual(["events_task_created_idx"]);
      const [descendantRow] = await db.select().from(tasks).where(eq(tasks.id, descendant.taskId));
      if (!descendantRow) throw new Error("missing descendant");
      // Goal integration never crosses project boundaries.
      expect(await loadParentContext(db, descendantRow)).toBeNull();
      await db
        .update(tasks)
        .set({ parentTaskId: null, relatedTaskId: f.child.taskId })
        .where(eq(tasks.id, descendant.taskId));
      expect(await resolveAdmissionAncestry(db, descendant.taskId)).toBeNull();
      await db
        .update(tasks)
        .set({ parentTaskId: descendant.taskId })
        .where(eq(tasks.id, descendant.taskId));
      await expect(resolveAdmissionAncestry(db, descendant.taskId)).rejects.toBeInstanceOf(
        HandoffRefusal,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("classifies retained child notice markers without treating them as grants", () => {
    const marker = childAdmissionMarker("admission-id", "question:answered");
    expect(marker.data).toEqual({ childAdmissionId: "admission-id" });
    expect(childAdmissionIdFromDedupeKey(marker.dedupeKey)).toBe("admission-id");
    expect(childAdmissionIdFromDedupeKey("child-admission::notice")).toBeNull();
    expect(
      isHandoffTranscriptEvent({
        eventType: "SystemInput",
        dedupeKey: marker.dedupeKey,
        payload: { type: "SystemInput", kind: "task_notice", text: "linked content" },
      }),
    ).toBe(true);
  });
  it("never treats raw ids in tool arguments as task references", () => {
    const payload = {
      type: "McpToolCall" as const,
      tool: "create_task",
      args: JSON.stringify({
        description: `Evidence ${ulid()} and ${randomUUID()}`,
        nested: { task_id: ulid(), taskIds: [randomUUID()] },
      }),
    };
    expect(handoffJournalReferences(payload)).toEqual({ taskIds: [], refs: [] });
    expect(isHandoffTranscriptEvent({ eventType: "McpToolCall", dedupeKey: null, payload })).toBe(
      false,
    );
  });
  it.each(["task", "project"] as const)(
    "settles linked-child %s deletion while retaining parent history",
    async (deletion) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await childFixture(db);
        const pendingId = ulid();
        await db.insert(pendingAgentInputs).values({
          id: pendingId,
          taskId: f.parent.taskId,
          targetAgentId: f.parent.coordinator.id,
          kind: "review_notice",
          notificationId: childAdmissionMarker(f.admission.id, "delete:notice").dedupeKey,
          payload: "private deleted child content",
        });
        if (deletion === "project")
          await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
            target: {
              kind: "project",
              accountId: f.parent.accountId,
              projectId: f.child.projectId,
            },
            actorUserId: f.parent.userId,
            forceAbandonSlackCanvases: false,
            forceAbandonSlackTokens: false,
          });
        else
          await db.transaction(async (tx) => {
            await settleTaskHandoffDeletion(tx, [f.child.taskId]);
            await tx.delete(tasks).where(eq(tasks.id, f.child.taskId));
          });
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, pendingId)),
        ).toHaveLength(0);
        const [admission] = await db
          .select()
          .from(taskChildAdmissions)
          .where(eq(taskChildAdmissions.id, f.admission.id));
        expect(admission).toMatchObject({
          childTaskId: null,
          parentTaskIdentity: f.parent.taskId,
          childTaskIdentity: f.child.taskId,
        });
        expect(await db.select().from(tasks).where(eq(tasks.id, f.parent.taskId))).toHaveLength(1);
        expect(
          (
            await projectHandoffArtifact(db, {
              taskId: f.parent.taskId,
              title: "private deleted child title",
              refData: { child_admission_id: f.admission.id },
            })
          ).title,
        ).toBe(LINKED_CHILD_UNAVAILABLE);
        expect(await db.select().from(taskHandoffs)).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("settles a queued ask_child mirror when the linked parent project is deleted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { parent, child, admission, session } = await scaffoldCollabChildAdmission(db);
      const asked = await mcpAskChild(db, session, {
        ref: formatTaskRef(child.projectSlug, child.taskNumber),
        content: "Does the linked child still need this answer?",
      });
      await flushBackgroundWork();
      const [mirror] = await db
        .select()
        .from(todos)
        .where(and(eq(todos.taskId, child.taskId), eq(todos.linkedTodoId, asked.todoId)));
      if (!mirror) throw new Error("ask_child mirror missing");
      expect(mirror).toMatchObject({ childAdmissionId: admission.id, completed: false });
      const marker = childAdmissionMarker(admission.id, `ask-child:${mirror.id}`).dedupeKey;
      const readMarkerInputs = () =>
        db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.notificationId, marker));
      expect(await readMarkerInputs()).toMatchObject([
        {
          taskId: child.taskId,
          targetAgentId: child.coordinator.id,
          refId: mirror.id,
          kind: "question",
        },
      ]);

      await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
        target: { kind: "project", accountId: parent.accountId, projectId: parent.projectId },
        actorUserId: parent.userId,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      });

      expect(
        await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, parent.taskId)),
      ).toEqual([]);
      expect(
        await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, child.taskId)),
      ).toEqual([{ id: child.taskId }]);
      const [settledMirror] = await db.select().from(todos).where(eq(todos.id, mirror.id));
      expect(settledMirror).toMatchObject({ taskId: child.taskId, completed: true });
      expect(settledMirror?.completedAt).toBeInstanceOf(Date);
      expect(settledMirror?.resolution).toMatch(/linked parent (?:was )?deleted/i);
      expect(await readMarkerInputs()).toEqual([]);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a linked child's propagated document grant when the collab's project is deleted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seedCollabCitedChildGrant(db);
      await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
        target: {
          kind: "project",
          accountId: seeded.parent.accountId,
          projectId: seeded.parent.projectId,
        },
        actorUserId: seeded.parent.userId,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      });
      expect(
        await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, seeded.parent.taskId)),
      ).toEqual([]);
      await expectCollabCitedGrantSurvives(db, seeded);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("binds descendants and historical target labels without granting related-task residue", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await childFixture(db);
      const descendant = await scaffoldTask(db, {
        accountId: f.parent.accountId,
        userId: f.parent.userId,
        withWorker: false,
      });
      await db
        .update(tasks)
        .set({
          ...(await fixtureCodePin(db, f.child.projectId)),
          projectId: f.child.projectId,
          number: 2,
          parentTaskId: f.child.taskId,
        })
        .where(eq(tasks.id, descendant.taskId));
      await updateTaskPolicy(db, f.child.taskId, { kind: "goal" });
      await db
        .update(tasks)
        .set({ goalTaskId: f.child.taskId })
        .where(eq(tasks.id, descendant.taskId));
      const args = JSON.stringify({ ref: formatTaskRef(f.child.projectSlug, 2) });
      const bindings = await captureMcpTaskReferences(db, f.parent.accountId, { args });
      const [journal] = await db
        .insert(events)
        .values({
          id: ulid(),
          taskId: f.parent.taskId,
          eventType: "McpToolCall",
          source: "agent",
          payload: {
            type: "McpToolCall",
            tool: "read",
            args,
            taskRefBindings: bindings,
            invocation: { canonicalInput: args, response: "private descendant details" },
          },
        })
        .returning();
      const [historical] = await db
        .insert(events)
        .values({
          id: ulid(),
          taskId: f.parent.taskId,
          eventType: "McpToolCall",
          source: "agent",
          payload: {
            type: "McpToolCall",
            tool: "read",
            args: JSON.stringify({ ref: formatTaskRef(f.child.projectSlug, 1) }),
            invocation: { canonicalInput: "historical", response: "private original details" },
          },
        })
        .returning();
      if (!journal || !historical) throw new Error("journals missing");
      const [ordinary] = await db
        .insert(events)
        .values({
          id: ulid(),
          taskId: f.parent.taskId,
          eventType: "McpToolCall",
          source: "agent",
          createdAt: new Date(f.admission.createdAt.getTime() - 1),
          payload: {
            type: "McpToolCall",
            tool: "read",
            args: JSON.stringify({ ref: formatTaskRef(f.child.projectSlug, 1) }),
            taskRefBindings: [
              { projectSlug: f.child.projectSlug, taskNumber: 1, taskDbId: f.child.taskId },
            ],
            invocation: { canonicalInput: "ordinary", response: "ordinary earlier journal" },
          },
        })
        .returning();
      if (!ordinary) throw new Error("ordinary journal missing");
      const nextSlug = `renamed-${ulid().slice(-8).toLowerCase()}`;
      await db.transaction((tx) =>
        withHandoffProjectLabelWrite(
          tx,
          f.child.projectId,
          nextSlug,
          async () => {
            await tx
              .update(projects)
              .set({ slug: nextSlug })
              .where(eq(projects.id, f.child.projectId));
            return true;
          },
          (written) => written,
        ),
      );
      // Reusing the retained label never changes the historical content's principal.
      await db
        .update(projects)
        .set({ slug: f.child.projectSlug })
        .where(eq(projects.id, descendant.projectId));
      expect(JSON.stringify(await projectHandoffEvents(db, [journal]))).toContain(
        "private descendant details",
      );
      expect(JSON.stringify(await projectHandoffEvents(db, [ordinary]))).toContain(
        "ordinary earlier journal",
      );
      const childHistory = { ...journal, id: ulid(), taskId: f.child.taskId };
      expect(JSON.stringify(await projectHandoffEvents(db, [childHistory]))).toContain(
        "private descendant details",
      );
      const session = buildMcpSession({ ...f.child, projectSlug: nextSlug }, "coordinator");
      await expect(
        db.transaction((tx) =>
          prelockHandoffReadAuthority(tx, session, {
            kind: "task",
            projectSlug: nextSlug,
            taskNumber: 2,
          }),
        ),
      ).resolves.toBeUndefined();
      const descendantSession = buildMcpSession(
        { ...descendant, projectId: f.child.projectId, projectSlug: nextSlug, taskNumber: 2 },
        "coordinator",
      );
      await expect(
        db.transaction((tx) =>
          prelockHandoffReadAuthority(tx, descendantSession, {
            kind: "task",
            projectSlug: nextSlug,
            taskNumber: 1,
          }),
        ),
      ).resolves.toBeUndefined();
      await db
        .update(taskChildAdmissions)
        .set({ childTaskId: null })
        .where(eq(taskChildAdmissions.id, f.admission.id));
      expect(JSON.stringify(await projectHandoffEvents(db, [historical]))).not.toContain(
        "private original",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
