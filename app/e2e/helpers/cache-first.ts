import {
  expect,
  type APIRequestContext,
  type Page,
  type Route,
  type WebSocketRoute,
} from "@playwright/test";
import { seedAuthUserAndOrg } from "./seed-auth-user";
import { createTrpcClient } from "./trpc-client";
import { loginViaApi } from "./login";
import { readClientCacheStore, readTaskEventRows } from "./client-db";
import { captureTrpcProcedureCalls } from "./trpc-request-capture";
import superjson from "superjson";
import { clientCheckpointSchema } from "../../src/lib/client-cache/schema";
import { TASK_DETAIL_QUERY_PATHS } from "../../src/lib/client-cache/policy";

export async function holdCacheNetwork(page: Page) {
  let releaseRequests!: () => void;
  let markStarted!: () => void;
  const pending = new Promise<void>((done) => {
    releaseRequests = done;
  });
  const started = new Promise<void>((done) => {
    markStarted = done;
  });
  const frames: { socket: WebSocketRoute; message: string | Buffer }[] = [];
  let released = false;
  let disposed = false;
  const isDisposed = () => disposed;
  const handler = async (route: Route) => {
    if (isDisposed()) return route.fallback();
    markStarted();
    await pending;
    await (isDisposed() ? route.fallback() : route.continue()).catch(() => undefined);
  };
  await page.route("**/api/trpc/**", handler);
  await page.routeWebSocket(/\/ws\/(?:ui|user)(?:\?|$)/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      server.send(message);
    });
    server.onMessage((message) => {
      if (released) socket.send(message);
      else frames.push({ socket, message });
    });
  });
  const release = () => {
    released = true;
    for (const { socket, message } of frames.splice(0)) socket.send(message);
    releaseRequests();
  };
  return {
    started,
    release,
    dispose: () => {
      // Keep interception enabled for requests that start while the gate is being released.
      disposed = true;
      release();
      return Promise.resolve();
    },
  };
}

/** The procedure names one tRPC request carries; a batch carries several. */
export function trpcProcedures(url: string): string[] {
  const path = new URL(url).pathname.split("/api/trpc/")[1] ?? "";
  return decodeURIComponent(path).split(",");
}

export interface HeldStage {
  /** Procedure names of every request this stage has held. */
  held: Set<string>;
  /** Resolves once the stage held its first request or frame. */
  started: Promise<void>;
  release: () => void;
}

interface StageControl extends HeldStage {
  pending: Promise<void>;
  markStarted: () => void;
}

function heldStage(): StageControl {
  let release!: () => void;
  let markStarted!: () => void;
  const pending = new Promise<void>((done) => {
    release = done;
  });
  const started = new Promise<void>((done) => {
    markStarted = done;
  });
  return {
    held: new Set(),
    started,
    pending,
    markStarted,
    release: () => {
      markStarted();
      release();
    },
  };
}

/**
 * Holds network in independently released stages. A tRPC request goes to the
 * first stage whose matcher accepts its procedure names, and requests no stage
 * matches pass through. With `ws`, `/ws/ui` frames from the server are
 * buffered under the `ws` stage; `/ws/user` is untouched. With `connectAfter`,
 * each socket reaches the server only once its promise resolves, so a write
 * before that is one the server announced to nobody. `uiSockets` counts
 * the `/ws/ui` sockets opened while routed. WebSocket routing only reaches
 * documents loaded after it is set up, so a spec holding frames later in the
 * same document routes before navigating and re-arms with `ws.hold()`.
 */
export async function holdCacheNetworkStaged<Name extends string>(
  page: Page,
  options: {
    stages: Record<Name, (procedures: string[]) => boolean>;
    ws: boolean;
    connectAfter?: { ui: Promise<null>; user: Promise<null> };
  },
) {
  const names = Object.keys(options.stages) as Name[];
  const stages = Object.fromEntries(names.map((name) => [name, heldStage()])) as Record<
    Name,
    StageControl
  >;
  let disposed = false;
  const isDisposed = () => disposed;
  const handler = async (route: Route) => {
    if (isDisposed()) return route.fallback();
    const procedures = trpcProcedures(route.request().url());
    const name = names.find((candidate) => options.stages[candidate](procedures));
    if (name) {
      const stage = stages[name];
      for (const procedure of procedures) stage.held.add(procedure);
      stage.markStarted();
      await stage.pending;
    }
    await (isDisposed() ? route.fallback() : route.continue()).catch(() => undefined);
  };
  await page.route("**/api/trpc/**", handler);
  const wsStage = heldStage();
  let wsReleased = false;
  const frames: { socket: WebSocketRoute; message: string | Buffer }[] = [];
  let uiSockets = 0;
  const { connectAfter } = options;
  const disposal = Promise.withResolvers<null>();
  if (connectAfter)
    await page.routeWebSocket(/\/ws\/user(?:\?|$)/, async (socket) => {
      await Promise.race([connectAfter.user, disposal.promise]);
      socket.connectToServer();
    });
  if (options.ws) {
    await page.routeWebSocket(/\/ws\/ui(?:\?|$)/, async (socket) => {
      if (!disposed) uiSockets += 1;
      if (connectAfter) await Promise.race([connectAfter.ui, disposal.promise]);
      const server = socket.connectToServer();
      socket.onMessage((message) => {
        server.send(message);
      });
      server.onMessage((message) => {
        if (wsReleased) {
          socket.send(message);
          return;
        }
        wsStage.markStarted();
        frames.push({ socket, message });
      });
    });
  }
  const releaseWs = () => {
    wsReleased = true;
    wsStage.release();
    for (const { socket, message } of frames.splice(0)) socket.send(message);
  };
  const ws = {
    held: wsStage.held,
    started: wsStage.started,
    release: releaseWs,
    /** Buffer frames again until the next `release`. */
    hold: () => {
      if (!disposed) wsReleased = false;
    },
  };
  return {
    stages: stages as Record<Name, HeldStage>,
    ws,
    uiSockets: () => uiSockets,
    dispose: () => {
      disposed = true;
      for (const name of names) stages[name].release();
      releaseWs();
      disposal.resolve(null);
      return Promise.resolve();
    },
  };
}

/**
 * Waits until the entity checkpoint holds a task list naming the task. The
 * writer flushes it 2s after the last cache change, and a reload before that
 * restores neither the list nor the task entity its snapshot reads. A busy
 * cache defers the flush up to 10s.
 */
export async function waitForCheckpointedTask(page: Page, taskId: string) {
  await expect
    .poll(
      async () => {
        const rows = await readClientCacheStore<{ key: string; value: string }>(page, "checkpoint");
        return rows.some((row) => {
          if (row.key !== "entity-store") return false;
          const checkpoint = clientCheckpointSchema.safeParse(superjson.parse(row.value));
          return (
            checkpoint.success &&
            checkpoint.data.envelopes.some(
              (envelope) =>
                envelope.kind === "list" &&
                envelope.coveredCursor !== undefined &&
                Object.values(envelope.slots).some((ids) => ids.includes(taskId)),
            )
          );
        });
      },
      { timeout: 15_000 },
    )
    .toBe(true);
}

export async function waitForDurableTask(page: Page, taskId: string) {
  await waitForCheckpointedTask(page, taskId);
  await expect
    .poll(async () => {
      const rows = await readClientCacheStore<{ taskId: string; path: string }>(page, "taskSlices");
      return rows.filter((row) => row.taskId === taskId).length;
    })
    .toBeGreaterThanOrEqual(TASK_DETAIL_QUERY_PATHS.length - 1);
  await expect
    .poll(async () => (await readTaskEventRows(page)).filter((row) => row.taskId === taskId).length)
    .toBeGreaterThan(0);
}

export function detailCalls(page: Page) {
  return TASK_DETAIL_QUERY_PATHS.map((path) => ({
    path,
    ...captureTrpcProcedureCalls(page, path, "taskId"),
  }));
}

export async function seedCacheFixture(
  page: Page,
  request: APIRequestContext,
  origin: string,
  withRefs = false,
) {
  const unique = `${Date.now()}${crypto.randomUUID().slice(0, 8)}`;
  const seed = await seedAuthUserAndOrg(request, {
    email: `pw-cache-first-${unique}@example.com`,
    password: "password12345",
    handle: `pwcachefirst-${unique}`,
    organizationHandle: `cache-first-${unique}`,
  });
  await loginViaApi(page, { email: seed.email, password: seed.password });
  const cookies = await page.context().cookies();
  const client = createTrpcClient(
    origin,
    cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
  );
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: `cache-first-${unique}`,
  });
  const role = await client.role.create.mutate({
    projectId: project.id,
    name: "Cache-Coordinator",
    description: "Cache test coordinator",
    systemPrompt: "Receive input",
    agent: { type: "claude", model: "claude" },
  });
  if (!role) throw new Error("role missing");
  const title = `Cached title ${unique}`;
  const prose = `Journal prose ${unique}`;
  const todoText = `Cached todo ${unique}`;
  let documentRef: string | undefined;
  let documentSeq: number | undefined;
  if (withRefs) {
    await client.document.createKind.mutate({
      projectId: project.id,
      name: "cache-guide",
      description: "Cache ref test",
    });
    const doc = await client.document.create.mutate({
      projectId: project.id,
      placement: "library",
      title: "Cache guide",
      kind: "cache-guide",
      body: "Cache guide body",
      rationale: "Cache ref test",
    });
    documentSeq = doc.seq;
    documentRef = `unc://${project.slug}/document/${doc.seq}`;
  }
  const task = await client.task.create.mutate({
    projectId: project.id,
    slug: `cache-${unique}`,
    title,
    content: "Cache fixture",
    deliverable: "answer",
    requirePlanApproval: false,
    documentRefs: documentRef ? [documentRef] : undefined,
  });
  await client.e2e.setTaskStatePreset.mutate({
    projectId: project.id,
    taskId: task.id,
    preset: "executing",
  });
  const coordinator = await client.e2e.injectAgent.mutate({
    projectId: project.id,
    taskId: task.id,
    roleId: role.id,
    wireName: "coordinator",
    state: "idle",
  });
  await client.e2e.injectTodo.mutate({
    projectId: project.id,
    taskId: task.id,
    kind: "assignment",
    content: todoText,
    createdByAgentId: coordinator.agentId,
    targetType: "agent",
    targetAgentId: coordinator.agentId,
  });
  await client.e2e.seedLargeTranscript.mutate({
    projectId: project.id,
    taskId: task.id,
    agentId: coordinator.agentId,
    count: 12,
    pendingText: prose,
  });
  if (withRefs)
    await client.e2e.submitItemlessResult.mutate({
      projectId: project.id,
      taskId: task.id,
      coordinatorAgentId: coordinator.agentId,
      commandId: crypto.randomUUID(),
      summary: "Cached result",
    });
  return {
    seed,
    client,
    project,
    role,
    task,
    coordinator,
    title,
    prose,
    todoText,
    documentRef,
    documentSeq,
  };
}
