import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
} from "@/server/runtime/protocol";
import { startRuntimeProviderBridge } from "../../e2e/harness/runtime-provider-bridge";
import {
  request as playwrightRequest,
  test as playwrightTest,
  type APIRequestContext,
  type Page,
  type TestInfo,
} from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  withBehavioralRuntime,
  type BehavioralRuntime,
  type BehavioralSeed,
} from "../../e2e/helpers/behavioral-runtime";
import { connectSlack, type BehavioralSlack } from "../../e2e/helpers/behavioral-slack";
import { publishSubmittedRuntimeCanvas } from "../../e2e/helpers/behavioral-canvas-publication";
import { startRuntimeProcess } from "../../e2e/harness/runtime-process";
import { seedScenario, type BehavioralScenarioSpec } from "../../e2e/helpers/scenario";

vi.mock("../../e2e/harness/runtime-provider-bridge", () => ({
  startRuntimeProviderBridge: vi.fn(),
}));
vi.mock("../../e2e/harness/runtime-process", () => ({ startRuntimeProcess: vi.fn() }));
vi.mock("../../e2e/helpers/scenario", () => ({ seedScenario: vi.fn() }));
vi.mock("../../e2e/helpers/login", () => ({ loginViaApi: vi.fn() }));
vi.mock("../../e2e/helpers/nav", () => ({ gotoResolved: vi.fn() }));
vi.mock("../../e2e/helpers/background-errors", () => ({
  captureBackgroundErrors: () => ({ expectNone: vi.fn(), dispose: vi.fn() }),
}));
vi.mock("../../e2e/helpers/agent-script", async (original) => ({
  ...(await original<typeof import("../../e2e/helpers/agent-script")>()),
  installScriptedOpencode: vi.fn(),
  installScriptedClaude: vi.fn(),
  releaseAll: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

function setup(connectOnListCall = 1) {
  vi.stubEnv("UNC_E2E_ALLOW_NESTED_RUNTIME", "1");
  let started = false;
  let connectionReads = 0;
  const order: string[] = [];
  const create = vi.fn(() => {
    order.push("created");
    return Promise.resolve({ id: "runtime", apiKey: "synthetic-key" });
  });
  const list = vi.fn(() => {
    if (started) connectionReads += 1;
    return Promise.resolve([
      { id: "runtime", socketConnected: started && connectionReads >= connectOnListCall },
    ]);
  });
  // The routed session reports ready one read after it first appears: a
  // connected socket is not yet a dispatch target.
  let routingReads = 0;
  const routingSession = vi.fn(() => {
    if (started) routingReads += 1;
    return Promise.resolve({
      connectionId: started ? "connection" : null,
      ready: started && routingReads >= 2,
    });
  });
  const agentsQuery = vi.fn(
    (): Promise<{ agents: { id: number; wireName: string }[]; pendingInputs: [] }> =>
      Promise.resolve({ agents: [], pendingInputs: [] }),
  );
  const seeded: object = {
    projectId: "project",
    user: { userHandle: "test" },
    tasks: [{ id: "task", slug: "task", number: 1 }],
    client: {
      runtime: { create: { mutate: create }, list: { query: list } },
      e2e: {
        agentRows: { query: agentsQuery },
        runtimeRoutingSession: { query: routingSession },
      },
    },
  };
  vi.mocked(seedScenario).mockResolvedValue(seeded as BehavioralSeed);
  const dispose = vi.fn(() => Promise.resolve());
  vi.mocked(startRuntimeProcess).mockImplementation(() => {
    order.push("started");
    started = true;
    return Promise.resolve({
      runtimeId: "runtime",
      dispose,
      stop: dispose,
      crash: dispose,
      shutdown: dispose,
      restart: dispose,
    });
  });
  const page = { goto: vi.fn(() => Promise.resolve(null)) } as Pick<Page, "goto"> as Page;
  const partialInfo: object = {
    attach: vi.fn(() => Promise.resolve()),
    workerIndex: 0,
    project: { use: { baseURL: "http://127.0.0.1:24444" } },
  };
  const info = partialInfo as TestInfo;
  const scenario = () => ({}) as BehavioralScenarioSpec;
  return { page, info, scenario, list, order, dispose, agentsQuery, routingSession };
}

it("shared Canvas publication reconciles late link proof before asserting the delivered card", async () => {
  const title = "Release checklist";
  const paragraphs = ["Check the release"];
  const order: string[] = [];
  let opened = false;
  let accepted = false;
  let linkConfirmed = false;
  let accessDemand = false;
  let refreshRequested = false;
  let deliveredLabel = "Publishing to Canvas";
  let creates = 0;
  let links = 0;
  const proof = {
    outboxId: "link-op",
    documentId: "document",
    documentProjectId: "project",
    documentPublication: { provider: "slack", requestId: "request" },
    selectedPrincipal: { kind: "channel", id: "CCHANNEL" },
  };
  const modal = {
    callbackId: "result.publish_confirm",
    privateMetadata: "rendered-metadata",
    publicationOptions: [{ label: "#channel-CCHANNEL", requestId: "request" }],
    publicationConfirmationText: `${title} to #channel-CCHANNEL as a live Canvas. Later edits stay in sync.`,
  };
  const post = vi.fn(() => {
    accepted = true;
    return Promise.resolve({ status: () => 200 });
  });
  const dispose = vi.fn(() => Promise.resolve());
  const context = vi.spyOn(playwrightRequest, "newContext").mockResolvedValue({
    post,
    dispose,
  } as object as APIRequestContext);
  const info = vi.spyOn(playwrightTest, "info").mockReturnValue({
    project: { use: { baseURL: "http://127.0.0.1:24444" } },
  } as object as TestInfo);
  const step = vi
    .spyOn(playwrightTest, "step")
    .mockImplementation((_title, body) =>
      Promise.resolve(body({} as import("@playwright/test").TestStepInfo)),
    );
  const slack: object = {
    projectId: "project",
    projectIntegrationId: "binding",
    accountIntegrationId: "installation",
    workspace: {
      channel: "CCHANNEL",
      team: "TTEAM",
      appId: "AAPP",
      human: "UHUMAN",
      signingSecret: "fixture-signing-secret",
    },
    coreState: () =>
      Promise.resolve({
        coreOnly: { taskSource: "slack", coreChannelCount: 1 },
        modals: opened ? [modal] : [],
        reviews: accepted ? [{ id: "review" }] : [],
      }),
    control: () => Promise.resolve({}),
    pressCore: () => {
      opened = true;
      return Promise.resolve();
    },
    sweep: () => {
      order.push("canvas");
      creates = 1;
      if (accessDemand) {
        accessDemand = false;
        refreshRequested = true;
      }
      return Promise.resolve();
    },
    cardPass: () => {
      order.push("card");
      // Projection materialization precedes outbox dispatch, just as in cardPass.
      if (refreshRequested) {
        deliveredLabel = "Published to Canvas";
        refreshRequested = false;
      }
      if (!linkConfirmed) {
        linkConfirmed = true;
        links += 1;
        accessDemand = true;
      }
      return Promise.resolve();
    },
    cardState: () =>
      Promise.resolve({
        attempts: [{ state: accepted ? "accepted" : "submitted" }],
        cards: [
          {
            id: "card",
            state: "posted",
            channel: "CCHANNEL",
            messageTs: "1700000000.000002",
            thread: "1700000000.000001",
            desiredRevision: 2,
            sentRevision: 2,
            pendingOp: null,
          },
        ],
        messages: [
          {
            channel: "CCHANNEL",
            ts: "1700000000.000002",
            threadTs: "1700000000.000001",
            entity: { externalRefId: "card", description: `- ${title}: ${deliveredLabel}` },
          },
        ],
      }),
    canvas: () => Promise.resolve({ blocks: paragraphs }),
  };
  const fixture: object = {
    seeded: {
      client: {
        e2e: {
          getCanvasMirrorState: {
            query: () => {
              order.push(linkConfirmed ? "proof" : "pending");
              return Promise.resolve({
                binding: { state: "live", origin: "owned" },
                fakeSlack: { canvasCreateCount: creates, canvasGrantCount: creates },
                publication: linkConfirmed
                  ? {
                      requestId: "request",
                      consumed: true,
                      status: "published",
                      bindingMatches: true,
                      selectedAccessConfirmed: true,
                      linkReceiptOutboxConfirmed: true,
                      confirmedPublicationProof: proof,
                    }
                  : null,
                noticeOutbox: [{ id: "link-op", status: "sent", confirmed: true }],
                accessReceipts: [
                  {
                    intent: "grant",
                    status: "confirmed",
                    principalKind: "channel",
                    principalId: "CCHANNEL",
                  },
                ],
              });
            },
          },
        },
        document: {
          get: {
            query: () =>
              Promise.resolve({
                kind: "general",
                placement: "library",
                resultRef: "unc://project/document/1-1",
                revision: { id: "revision" },
                version: 1,
              }),
          },
        },
      },
    },
  };
  try {
    await publishSubmittedRuntimeCanvas(fixture as BehavioralRuntime, slack as BehavioralSlack, {
      task: { id: "task", slug: "thread", number: 1, threadTs: "1700000000.000001" },
      submitted: { card: { id: "card" } } as object as Parameters<
        typeof publishSubmittedRuntimeCanvas
      >[2]["submitted"],
      documentId: "document",
      title,
      paragraphs,
      stepName: "Published Canvas",
    });
    expect(order.slice(order.indexOf("proof"), order.indexOf("proof") + 3)).toEqual([
      "proof",
      "canvas",
      "card",
    ]);
    expect(deliveredLabel).toBe("Published to Canvas");
    expect({ creates, links, accessDemand }).toEqual({ creates: 1, links: 1, accessDemand: false });
    expect(post).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledOnce();
  } finally {
    context.mockRestore();
    info.mockRestore();
    step.mockRestore();
  }
});

it("preserves exact-root provider transcripts and immutable concurrent signed reply identities", async () => {
  const releases: (() => void)[] = [];
  const done = vi.fn(() => Promise.resolve({}));
  const post = vi.fn((_url: string, options: { data: string }) =>
    Promise.resolve({
      status: () => 200,
      body: options.data,
    }),
  );
  interface ThreadSeed {
    channelId: string;
    rootTs: string;
    messages: { ts: string; threadTs?: string; text: string }[];
  }
  let hold = false;
  const seedThread = vi.fn((_input: ThreadSeed) =>
    hold
      ? new Promise<void>((resolve) => {
          releases.push(resolve);
        })
      : Promise.resolve(),
  );
  const signed = { post, dispose: done } as object as APIRequestContext;
  const context = vi.spyOn(playwrightRequest, "newContext").mockResolvedValue(signed);
  const currentTest = vi.spyOn(playwrightTest, "info").mockReturnValue({
    project: { use: { baseURL: "http://127.0.0.1:24444" } },
  } as object as TestInfo);
  const programOrder: string[] = [];
  const fixture: object = {
    runtimeId: "runtime",
    providerBridge: {},
    holdRoutedSpawns: () => {
      programOrder.push("hold");
    },
    releaseRoutedSpawns: () => {
      programOrder.push("release");
    },
    program: () => {
      programOrder.push("program");
      return Promise.resolve();
    },
    seeded: {
      projectId: "project",
      workflowId: "workflow",
      workflowIds: {},
      user: { accountId: "account" },
      client: {
        task: {
          list: { query: () => Promise.resolve([{ id: "task" }]) },
          snapshot: { query: () => Promise.resolve({ task: { slug: "task", number: 1 } }) },
        },
        user: { getSelf: { query: () => Promise.resolve({ id: "user" }) } },
        directory: { mapIdentity: { mutate: done } },
        e2e: {
          setHealthOriginOverride: { mutate: done },
          seedSlackIntegration: {
            mutate: () => Promise.resolve({ id: "binding", accountIntegrationId: "installation" }),
          },
          seedIntegrationRoutingLoops: { mutate: done },
          resetSlackFake: { mutate: done },
          setSlackFakeChannelMembers: { mutate: done },
          setSlackFakeThread: { mutate: seedThread },
        },
      },
    },
  };
  try {
    const slack = await connectSlack(fixture as BehavioralRuntime, {
      unique: "concurrent-replies",
    });
    const root = await slack.startThread({
      text: "Original human root",
      program: () => ({ version: 1, turns: [] }),
    });
    expect(programOrder).toEqual(["hold", "program", "release"]);
    await slack.reply(slack.workspace.channel, root.threadTs, "first sibling");
    await slack.reply(slack.workspace.channel, root.threadTs, "second sibling");
    expect(seedThread.mock.calls.at(-1)?.[0]).toMatchObject({
      channelId: slack.workspace.channel,
      rootTs: root.threadTs,
      messages: [
        { ts: root.threadTs, text: "Original human root" },
        { threadTs: root.threadTs, text: "first sibling" },
        { threadTs: root.threadTs, text: "second sibling" },
      ],
    });
    post.mockClear();
    seedThread.mockClear();
    hold = true;
    const first = slack.reply(slack.workspace.channel, "1700000000.000001", "first root only");
    const second = slack.reply(slack.workspace.channel, "1700000000.000002", "second root only");
    await vi.waitFor(() => {
      expect(releases).toHaveLength(2);
    });
    releases[1]?.();
    releases[0]?.();
    await Promise.all([first, second]);
    const bodies = post.mock.calls.map(
      ([, options]) =>
        JSON.parse(options.data) as {
          event_id: string;
          event: { thread_ts: string; ts: string; text: string };
        },
    );
    expect(new Set(bodies.map((body) => body.event_id)).size).toBe(2);
    expect(new Set(bodies.map((body) => body.event.ts)).size).toBe(2);
    expect(
      bodies
        .map((body) => ({ root: body.event.thread_ts, text: body.event.text }))
        .sort((a, b) => a.root.localeCompare(b.root)),
    ).toEqual([
      { root: "1700000000.000001", text: "first root only" },
      { root: "1700000000.000002", text: "second root only" },
    ]);
    expect(seedThread.mock.calls.map(([input]) => input.messages.map(({ text }) => text))).toEqual([
      ["first root only"],
      ["second root only"],
    ]);
    releases.length = 0;
    seedThread.mockClear();
    const siblingOne = slack.reply(
      slack.workspace.channel,
      root.threadTs,
      "concurrent sibling one",
    );
    const siblingTwo = slack.reply(
      slack.workspace.channel,
      root.threadTs,
      "concurrent sibling two",
    );
    await vi.waitFor(() => {
      expect(releases).toHaveLength(1);
    });
    releases[0]?.();
    await vi.waitFor(() => {
      expect(releases).toHaveLength(2);
    });
    releases[1]?.();
    await Promise.all([siblingOne, siblingTwo]);
    expect(seedThread.mock.calls.at(-1)?.[0].messages.map(({ text }) => text)).toEqual([
      "Original human root",
      "first sibling",
      "second sibling",
      "concurrent sibling one",
      "concurrent sibling two",
    ]);
    await slack.close();
  } finally {
    context.mockRestore();
    currentTest.mockRestore();
  }
});

describe("behavioral runtime boot", () => {
  it("binds each same-task program only to its exact real spawn wire and refuses an unprogrammed agent", async () => {
    const { page, info, scenario, agentsQuery } = setup();
    agentsQuery.mockResolvedValue({
      pendingInputs: [],
      agents: [
        { id: 1, wireName: "coordinator" },
        { id: 2, wireName: "worker_2" },
      ],
    });
    vi.mocked(startRuntimeProviderBridge).mockResolvedValue({
      url: "ws://127.0.0.1:24445/ws/runtime",
      operations: [],
      gitPushes: [],
      setResults: vi.fn(),
      bindRepository: vi.fn(),
      failureMessages: () => [],
      assertNoErrors: vi.fn(),
      dispose: vi.fn(() => Promise.resolve()),
    });
    await withBehavioralRuntime(
      page,
      info,
      { scenario, bindAgentPrograms: true },
      async (fixture) => {
        const program = { version: 1 as const, turns: [] };
        await fixture.program("coordinator", program);
        await fixture.program("worker_2", program);
        await fixture.boot();
        const forward = vi.mocked(startRuntimeProviderBridge).mock.calls[0]?.[2]?.beforeForward;
        if (!forward) throw new Error("Task-bound spawn hook missing");
        const spawn = (agentId: string) =>
          controlPlaneToRuntimeMessageSchema.parse({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "command",
            commandId: `01ARZ3NDEKTSV4RRFFQ69G5FAV:spawn-${agentId}`,
            command: {
              type: "SpawnAgent",
              agentId,
              taskId: "00000000-0000-4000-8000-0000000000aa",
              executionGeneration: 0,
              adapterType: "opencode",
              spawnIncarnationId: "00000000-0000-4000-8000-000000000001",
              projectSlug: "inb",
              files: [],
              config: {
                model: "fake/scripted",
                extraArgs: [],
                env: {},
                sealedEnv: {},
                guardrailPolicy: { commandPrefixes: [] },
                inactivityIdleSecs: 180,
                autoCompactTokens: 100000,
              },
              mcpConfig: { mcpConfigRevision: 0, servers: {} },
            },
          });
        for (const [id, wire] of [
          ["2", "worker_2"],
          ["1", "coordinator"],
        ] as const) {
          await forward(spawn(id));
          expect(
            JSON.parse(
              await readFile(join(fixture.fakeAgentDir, "agent-bindings", `${id}.json`), "utf8"),
            ),
          ).toEqual({ identity: fixture.branch(wire) });
        }
        await expect(forward(spawn("999"))).rejects.toThrow(
          "Spawn 999 needs a registered task program and released hold",
        );
        await expect(
          readFile(join(fixture.fakeAgentDir, "agent-bindings", "999.json"), "utf8"),
        ).rejects.toMatchObject({ code: "ENOENT" });
      },
    );
  });
  it("keeps generated branches and program paths when no override is supplied", async () => {
    const { page, info, scenario } = setup();
    await withBehavioralRuntime(page, info, { scenario }, async (fixture) => {
      const program = { version: 1 as const, turns: [] };
      expect(fixture.branch("Coordinator")).toBe("unc/task-1/coordinator");
      expect(fixture.branch("Reviewer")).toBe("unc/task-1/reviewer");
      const file = await fixture.program("Coordinator", program);
      expect(file).toBe(join(fixture.fakeAgentDir, "programs/unc/task-1/coordinator.json"));
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual(program);
    });
  });

  it("uses the supplied coordinator branch for programs and follows its current branch metadata", async () => {
    const { page, info, scenario } = setup();
    await withBehavioralRuntime(
      page,
      info,
      { scenario, coordinatorBranch: "feature/existing-pr" },
      async (fixture) => {
        const program = { version: 1 as const, turns: [] };
        expect(fixture.branch("Coordinator")).toBe("feature/existing-pr");
        expect(fixture.branch("Worker")).toBe("unc/task-1/worker");
        const file = await fixture.program("coordinator", program);
        expect(file).toBe(join(fixture.fakeAgentDir, "programs/feature/existing-pr.json"));
        expect(JSON.parse(await readFile(file, "utf8"))).toEqual(program);
        await mkdir(join(fixture.fakeAgentDir, "agents/feature"), { recursive: true });
        await writeFile(
          join(fixture.fakeAgentDir, "agents/feature/existing-pr.json"),
          JSON.stringify({ branch: "feature/reopened" }),
        );
        expect(fixture.branch("coordinator")).toBe("feature/reopened");
        expect(await fixture.program("coordinator", program)).toBe(file);
      },
    );
  });

  it("scopes a coordinator override to its task and defaults other tasks and agents", async () => {
    const { page, info, scenario } = setup();
    const coordinatorBranch = vi.fn((task: BehavioralSeed["tasks"][number]) =>
      task.id === "task" ? "feature/existing-pr" : undefined,
    );
    await withBehavioralRuntime(page, info, { scenario, coordinatorBranch }, async (fixture) => {
      const child = { ...fixture.task, id: "child", slug: "child", number: 2 };
      expect(fixture.branch("coordinator")).toBe("feature/existing-pr");
      expect(fixture.branch("coordinator", child)).toBe("unc/child-2/coordinator");
      const calls = coordinatorBranch.mock.calls.length;
      expect(fixture.branch("worker", child)).toBe("unc/child-2/worker");
      expect(coordinatorBranch).toHaveBeenCalledTimes(calls);
      expect(coordinatorBranch).toHaveBeenCalledWith(fixture.task);
      expect(coordinatorBranch).toHaveBeenCalledWith(child);
      expect(await fixture.program("coordinator", { version: 1, turns: [] }, child)).toBe(
        join(fixture.fakeAgentDir, "programs/unc/child-2/coordinator.json"),
      );
    });
  });

  it("runs hooks on their respective sides of connection without starting the task", async () => {
    const { page, info, scenario, list, order, dispose, routingSession } = setup(2);
    await withBehavioralRuntime(page, info, { scenario }, async (fixture) => {
      await fixture.boot({
        beforeConnect: async (runtimeId) => {
          expect(runtimeId).toBe("runtime");
          expect(await list()).toEqual([{ id: "runtime", socketConnected: false }]);
          expect(startRuntimeProcess).not.toHaveBeenCalled();
          order.push("before");
        },
        afterConnect: async (runtimeId) => {
          expect(runtimeId).toBe(fixture.runtimeId);
          expect(await list()).toEqual([{ id: "runtime", socketConnected: true }]);
          // Only once the session is ready to take commands.
          expect(routingSession).toHaveBeenCalledTimes(2);
          expect(startRuntimeProcess).toHaveBeenCalledTimes(1);
          order.push("after");
        },
      });
      expect(order).toEqual(["created", "before", "started", "after"]);
      await expect(fixture.boot()).rejects.toThrow("already booted");
    });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(startRuntimeProcess).toHaveBeenCalledWith(
      expect.objectContaining({
        allowPrivateUpstreams: undefined,
        upstreamCaBundle: undefined,
      }),
    );
  });

  it("forwards explicit private admission and CA options", async () => {
    const { page, info, scenario } = setup();
    await withBehavioralRuntime(
      page,
      info,
      {
        scenario,
        allowPrivateUpstreams: true,
        upstreamCaBundle: "/fixture/ca.pem",
      },
      async (fixture) => {
        await fixture.boot();
      },
    );
    expect(startRuntimeProcess).toHaveBeenCalledWith(
      expect.objectContaining({
        allowPrivateUpstreams: true,
        upstreamCaBundle: "/fixture/ca.pem",
      }),
    );
  });

  it("disposes the connected runtime when the after-connect hook fails", async () => {
    const { page, info, scenario, dispose } = setup();
    await expect(
      withBehavioralRuntime(page, info, { scenario }, async (fixture) => {
        await fixture.boot({ afterConnect: () => Promise.reject(new Error("attach failed")) });
      }),
    ).rejects.toThrow("attach failed");
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
