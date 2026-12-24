import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, type TestInfo } from "@playwright/test";
import { startRuntimeProcess, type RuntimeProcessHandle } from "../harness/runtime-process";
import { startGithubGitProxy, type GithubGitProxy } from "../harness/github-git-proxy";
import { startRuntimeWsProxy, type RuntimeWsProxy } from "../harness/runtime-ws-proxy";
import {
  startRuntimeProviderBridge,
  type RuntimeProviderBridge,
} from "../harness/runtime-provider-bridge";
import {
  currentAgentBranch,
  installScriptedOpencode,
  installScriptedClaude,
  release,
  releaseAll,
  writeAgentProgram,
  type AgentProgram,
} from "./agent-script";
import { captureBackgroundErrors } from "./background-errors";
import { startFakeGitLabProvider, type FakeGitLabProvider } from "./fake-gitlab";
import { loginViaApi } from "./login";
import { gotoResolved } from "./nav";
import { seedScenario, type BehavioralScenarioSpec } from "./scenario";

export type BehavioralSeed = Awaited<ReturnType<typeof seedScenario>>;
export type BehavioralTask = BehavioralSeed["tasks"][number];
export interface BehavioralRuntime {
  runtimeId: string;
  runtimeWsProxy: RuntimeWsProxy | undefined;
  providerBridge: RuntimeProviderBridge | undefined;
  /** Test-transport gate: ProviderOps stay live while new spawns wait for scripts. */
  holdRoutedSpawns: () => void;
  releaseRoutedSpawns: () => void;
  /**
   * Agent ids, in arrival order, whose SpawnAgent reached the test transport
   * under `bindAgentPrograms`. The control plane sends one only after its
   * dispatch authority check, so an id here is a start past that check.
   */
  transportSpawns: () => readonly string[];
  crashRuntime: () => Promise<void>;
  shutdownRuntime: () => Promise<void>;
  restartRuntime: () => Promise<void>;
  seeded: BehavioralSeed;
  /** The seeded task. Throws for a scenario seeded with no task. */
  task: BehavioralTask;
  fakeAgentDir: string;
  reposDir: string;
  provider: FakeGitLabProvider | undefined;
  /** More fake GitLab instances, one repository each, for `extraFakeGitLab`. */
  extraProviders: readonly FakeGitLabProvider[];
  branch: (handle: string, task?: BehavioralTask) => string;
  program: (handle: string, program: AgentProgram, task?: BehavioralTask) => Promise<string>;
  /** Register every gate before starting its provider turn. */
  gate: (name: string) => string;
  /**
   * Waits until a scripted agent parks on `name`. The default covers a first
   * gate behind agent spawns and validation on a loaded runner: there a
   * reviewer boot alone takes ~10s and each MCP call up to ~3.5s.
   */
  waitForGate: (name: string, timeoutMs?: number) => Promise<void>;
  release: (name: string) => Promise<void>;
  boot: (hooks?: {
    beforeConnect?: (runtimeId: string) => Promise<void>;
    afterConnect?: (runtimeId: string) => Promise<void>;
    deferNavigation?: true;
  }) => Promise<void>;
  /** Open the task, or the project when the scenario seeded no task. */
  navigate: (task?: BehavioralTask) => Promise<void>;
  go: () => Promise<void>;
}

export function assertNestedRuntimeOptIn(): void {
  if (process.env.UNC_E2E_ALLOW_NESTED_RUNTIME !== "1")
    throw new Error(
      "This spec boots a nested runtime that will take the pod's docker socket. Set UNC_E2E_ALLOW_NESTED_RUNTIME=1 to opt in.",
    );
}

export function assertRealGitOptIn(): void {
  if (process.env.UNC_E2E_REAL_GIT !== "1")
    throw new Error(
      "Behavioral GitLab runtime fixtures require real provider branch operations. Remove the UNC_E2E_REAL_GIT override or set UNC_E2E_REAL_GIT=1.",
    );
}

/** One scenario and runtime per case. Programs are written before boot. */
export async function withBehavioralRuntime(
  page: Page,
  testInfo: TestInfo,
  options: {
    fakeGitLab?: boolean;
    /** Start this many more fake GitLab instances for linked repository projects. */
    extraFakeGitLab?: number;
    adapters?: readonly ("opencode" | "claude")[];
    runtimeWsProxy?: boolean;
    providerBridge?: boolean;
    beforePushReport?: (pushId: string) => Promise<void>;
    beforeGitPush?: (commandId: string) => Promise<void>;
    bindAgentPrograms?: boolean;
    allowPrivateUpstreams?: boolean;
    upstreamCaBundle?: string;
    /** Override coordinator programs/branch lookup; a callback can scope this to one task. */
    coordinatorBranch?: string | ((task: BehavioralTask) => string | undefined);
    expectedBackgroundDiagnostics?: readonly RegExp[];
    scenario: (unique: string, provider: FakeGitLabProvider | undefined) => BehavioralScenarioSpec;
  },
  run: (fixture: BehavioralRuntime) => Promise<void>,
): Promise<void> {
  assertNestedRuntimeOptIn();
  if (options.fakeGitLab || options.extraFakeGitLab) assertRealGitOptIn();
  const baseURL = testInfo.project.use.baseURL;
  if (!baseURL) throw new Error("Playwright baseURL is not set");
  const startedAt = Date.now();
  const unique = `${testInfo.workerIndex}-${String(startedAt).slice(-8)}-${crypto.randomUUID().slice(0, 6)}`;
  const directories: string[] = [];
  const temporary = async (kind: string) => {
    const path = await mkdtemp(join(tmpdir(), `unc-behavioral-${kind}-`));
    directories.push(path);
    return path;
  };
  let provider: FakeGitLabProvider | undefined;
  const extraProviders: FakeGitLabProvider[] = [];
  let runtime: RuntimeProcessHandle | undefined;
  let runtimeWsProxy: RuntimeWsProxy | undefined;
  let providerBridge: RuntimeProviderBridge | undefined;
  let githubGitProxy: GithubGitProxy | undefined;
  let succeeded = false;
  const gates = new Set<string>();
  const background = captureBackgroundErrors(page);
  let fakeAgentDir: string | undefined;
  try {
    fakeAgentDir = await temporary("agent");
    const agentDir = fakeAgentDir;
    const workdir = await temporary("work");
    const reposDir = await temporary("repos");
    const binDir = await temporary("bin");
    if (options.fakeGitLab)
      provider = await startFakeGitLabProvider({
        additionalPushTokens: options.providerBridge
          ? ["e2e-fixture-token-not-a-credential", "e2e-github-writer-token"]
          : [],
      });
    for (let index = 0; index < (options.extraFakeGitLab ?? 0); index++)
      extraProviders.push(await startFakeGitLabProvider());
    const seeded = await seedScenario(baseURL, options.scenario(unique, provider));
    const seededTask = seeded.tasks[0];
    const requireTask = (owner: BehavioralTask | undefined = seededTask) => {
      if (!owner) throw new Error("Scenario created no task; pass the task explicitly");
      return owner;
    };
    const taskPrograms = new Map<string, string>();
    let routedSpawnsHeld = false;
    const transportSpawns: string[] = [];
    const programmedBranch = (handle: string, owner?: BehavioralTask) => {
      const target = requireTask(owner);
      if (handle.toLowerCase() === "coordinator") {
        const supplied =
          typeof options.coordinatorBranch === "function"
            ? options.coordinatorBranch(target)
            : options.coordinatorBranch;
        if (supplied !== undefined) return supplied;
      }
      return `unc/${target.slug}-${target.number}/${handle.toLowerCase()}`;
    };
    const branch = (handle: string, owner?: BehavioralTask) =>
      currentAgentBranch(agentDir, programmedBranch(handle, owner));
    const navigate = async (owner: BehavioralTask | undefined = seededTask) => {
      await loginViaApi(page, seeded.user);
      await gotoResolved(
        page,
        owner
          ? `${baseURL}/api/go/task/${owner.id}`
          : `${baseURL}/api/go/project/${seeded.projectId}`,
      );
    };
    const requireRuntime = () => {
      if (!runtime) throw new Error("Runtime has not booted");
      return runtime;
    };
    const waitForConnection = async (connected: boolean, startingGitLab = false) => {
      const id = requireRuntime().runtimeId;
      await expect
        .poll(
          async () =>
            (await seeded.client.runtime.list.query()).find((row) => row.id === id)
              ?.socketConnected ?? false,
          { timeout: 40_000 },
        )
        .toBe(connected);
      if (!connected) return;
      // A connected socket takes commands only once its ready snapshot is applied.
      await expect
        .poll(
          async () => {
            const session = await seeded.client.e2e.runtimeRoutingSession.query({
              projectId: seeded.projectId,
              runtimeId: id,
            });
            return session.ready && (!startingGitLab || session.hookDispatchReady);
          },
          { timeout: 40_000 },
        )
        .toBe(true);
    };
    await run({
      get runtimeId() {
        return requireRuntime().runtimeId;
      },
      get runtimeWsProxy() {
        return runtimeWsProxy;
      },
      get providerBridge() {
        return providerBridge;
      },
      holdRoutedSpawns: () => {
        routedSpawnsHeld = true;
      },
      releaseRoutedSpawns: () => {
        routedSpawnsHeld = false;
      },
      transportSpawns: () => [...transportSpawns],
      crashRuntime: async () => {
        await requireRuntime().crash();
        await waitForConnection(false);
      },
      shutdownRuntime: async () => {
        await requireRuntime().shutdown();
        await waitForConnection(false);
      },
      restartRuntime: async () => {
        await requireRuntime().shutdown();
        await waitForConnection(false);
        await requireRuntime().restart();
        await waitForConnection(true);
      },
      seeded,
      get task() {
        return requireTask();
      },
      fakeAgentDir: agentDir,
      reposDir,
      provider,
      extraProviders,
      branch,
      program: (handle, program, owner) => {
        for (const turn of program.turns)
          for (const step of turn.steps) {
            if (step.type === "awaitsRelease" && typeof step.name === "string")
              gates.add(step.name);
            if (step.type === "compacts" && typeof step.gate === "string") gates.add(step.gate);
            if (step.type === "crashes" && typeof step.gate === "string") gates.add(step.gate);
          }
        const identity = programmedBranch(handle, owner);
        taskPrograms.set(`${requireTask(owner).id}/${handle.toLowerCase()}`, identity);
        return writeAgentProgram(agentDir, identity, program);
      },
      gate: (name) => {
        gates.add(name);
        return name;
      },
      waitForGate: async (name, timeoutMs = 90_000) => {
        gates.add(name);
        await expect
          .poll(
            async () => {
              try {
                await stat(join(agentDir, "control", `${name}.waiting`));
                return true;
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
                throw error;
              }
            },
            { timeout: timeoutMs },
          )
          .toBe(true);
      },
      release: async (name) => {
        gates.add(name);
        await release(agentDir, name);
      },
      boot: async (hooks) => {
        if (runtime) throw new Error("Runtime is already booted");
        const created = await seeded.client.runtime.create.mutate({
          name: `Behavioral ${unique}`,
          accountId: seeded.user.accountId,
        });
        await hooks?.beforeConnect?.(created.id);
        await installScriptedOpencode(binDir, agentDir);
        if (options.adapters?.includes("claude")) await installScriptedClaude(binDir);
        if (options.runtimeWsProxy) {
          const upstream = new URL("/ws/runtime", baseURL);
          upstream.protocol = upstream.protocol === "https:" ? "wss:" : "ws:";
          runtimeWsProxy = await startRuntimeWsProxy(upstream.href);
        }
        if (options.providerBridge || options.bindAgentPrograms) {
          if (options.runtimeWsProxy) throw new Error("Select one runtime transport fixture");
          const upstream = new URL("/ws/runtime", baseURL);
          upstream.protocol = "ws:";
          if (options.providerBridge) {
            if (!provider) throw new Error("GitHub runtime journeys require smart-Git backing");
            githubGitProxy = await startGithubGitProxy();
          }
          providerBridge = await startRuntimeProviderBridge(upstream.href, githubGitProxy, {
            scriptGithub: options.providerBridge === true,
            beforePushReport: options.beforePushReport,
            beforeGitPush: options.beforeGitPush,
            beforeForward: async ({ command }) => {
              if (!options.bindAgentPrograms || command.type !== "SpawnAgent") return;
              transportSpawns.push(command.agentId);
              // Admission may precede script registration. Hold only the test
              // transport's spawn; runtime presence and ProviderOps remain real.
              let binding: string | undefined;
              await expect
                .poll(
                  async () => {
                    if (routedSpawnsHeld) return false;
                    for (const [key, identity] of taskPrograms) {
                      const [taskId, handle] = key.split("/");
                      if (!taskId || !handle) throw new Error("Invalid scripted program owner");
                      const slice = await seeded.client.e2e.agentRows.query({
                        projectId: seeded.projectId,
                        taskId,
                      });
                      const agent = slice.agents.find((row) => String(row.id) === command.agentId);
                      if (!agent || agent.wireName !== handle) continue;
                      binding = identity;
                      return true;
                    }
                    return false;
                  },
                  {
                    timeout: 40_000,
                    message: `Spawn ${command.agentId} needs a registered task program and released hold`,
                  },
                )
                .toBe(true);
              const directory = join(agentDir, "agent-bindings");
              await mkdir(directory, { recursive: true });
              await writeFile(
                join(directory, `${command.agentId}.json`),
                JSON.stringify({ identity: binding }),
              );
            },
          });
        }
        runtime = await startRuntimeProcess({
          ...(providerBridge
            ? { runtimeWsURL: providerBridge.url }
            : runtimeWsProxy
              ? { runtimeWsURL: runtimeWsProxy.url }
              : {}),
          baseURL,
          ...(githubGitProxy ? { githubGitProxy: githubGitProxy.url } : {}),
          runtimeId: created.id,
          apiKey: created.apiKey,
          workdir,
          reposDir,
          pathPrefix: binDir,
          adapters: options.adapters,
          allowPrivateUpstreams:
            options.allowPrivateUpstreams ??
            ((options.extraFakeGitLab ?? 0) > 0 || options.fakeGitLab),
          upstreamCaBundle: options.upstreamCaBundle ?? process.env.NODE_EXTRA_CA_CERTS,
          fakeAgentDir: agentDir,
          scenarioUser: seeded.user.userHandle,
          startedAt,
        });
        const startsWithHookSetup =
          options.fakeGitLab && !options.providerBridge && (!seededTask || !!hooks?.afterConnect);
        await waitForConnection(true, startsWithHookSetup);
        await hooks?.afterConnect?.(created.id);
        if (!hooks?.deferNavigation) await navigate();
      },
      navigate,
      go: async () => {
        const workflow = page.getByTestId("task-setup-workflow-trigger");
        await workflow.click();
        await expect(page.getByLabel("Coordinator adapter")).toContainText(/opencode/i);
        await workflow.click();
        const go = page.getByTestId("task-setup-primary");
        await expect(go).toBeEnabled({ timeout: 20_000 });
        await go.click();
      },
    });
    provider?.assertNoErrors();
    for (const extra of extraProviders) extra.assertNoErrors();
    providerBridge?.assertNoErrors();
    githubGitProxy?.assertNoErrors();
    if (options.expectedBackgroundDiagnostics)
      await background.expectOnly(options.expectedBackgroundDiagnostics);
    else await background.expectNone();
    succeeded = true;
  } finally {
    try {
      if (fakeAgentDir) await releaseAll(fakeAgentDir, gates);
    } finally {
      try {
        if (!succeeded && fakeAgentDir) {
          await attachBehavioralDiagnostics(testInfo, fakeAgentDir, provider, extraProviders);
          if (providerBridge?.failureMessages().length)
            await testInfo.attach("runtime-fixture-errors", {
              body: JSON.stringify(providerBridge.failureMessages()),
              contentType: "application/json",
            });
        }
      } finally {
        try {
          try {
            await runtime?.dispose();
          } finally {
            await runtimeWsProxy?.dispose();
            await providerBridge?.dispose();
            await githubGitProxy?.dispose();
          }
        } finally {
          try {
            await page.goto("about:blank");
          } finally {
            try {
              await Promise.all(
                [provider, ...extraProviders].map((open) => open?.close() ?? Promise.resolve()),
              );
            } finally {
              background.dispose();
              await Promise.all(
                directories
                  .filter((directory) => succeeded || directory !== fakeAgentDir)
                  .map((directory) => rm(directory, { recursive: true, force: true })),
              );
            }
          }
        }
      }
    }
  }
}

async function attachBehavioralDiagnostics(
  info: TestInfo,
  root: string,
  provider: FakeGitLabProvider | undefined,
  extraProviders: readonly FakeGitLabProvider[],
): Promise<void> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    await info.attach(`agent-${path.slice(root.length + 1).replaceAll("/", "_")}`, {
      body: await readFile(path),
      contentType: entry.name.endsWith(".json") ? "application/json" : "text/plain",
    });
  }
  await info.attach("git-provider-requests.json", {
    body: JSON.stringify(provider?.requests ?? [], null, 2),
    contentType: "application/json",
  });
  for (const [index, extra] of extraProviders.entries())
    await info.attach(`git-provider-${String(index + 2)}-requests.json`, {
      body: JSON.stringify(extra.requests, null, 2),
      contentType: "application/json",
    });
}

export function behavioralScenario(
  unique: string,
  provider?: FakeGitLabProvider,
): BehavioralScenarioSpec {
  return {
    user: {
      email: `behavioral-${unique}@example.test`,
      password: "password12345",
      userHandle: `behavioral${unique}`.replaceAll("-", "").slice(0, 28),
      organizationHandle: `behavioral-${unique}`,
    },
    slug: `behavioral-${unique}`,
    ...(provider
      ? {
          repo: {
            repoUrl: provider.repoUrl,
            defaultBranch: "main",
            gitProvider: "gitlab" as const,
            forgeRepoId: "1",
            gitToken: "loopback-fixture-token",
          },
        }
      : {}),
    roles: [
      {
        name: "Coordinator",
        description: "Coordinates the task",
        systemPrompt: "Coordinate the scripted task.",
        adapter: "opencode",
        model: "fake/scripted",
      },
      {
        name: "Reviewer",
        description: "Reviews the task",
        systemPrompt: "Review the scripted task.",
        adapter: "opencode",
        model: "fake/scripted",
        isValidator: true,
      },
    ],
    workflow: {
      name: "Behavioral-workflow",
      coordinatorRole: "Coordinator",
      roleNames: ["Reviewer"],
    },
    tasks: [
      {
        slug: "behavioral-case",
        title: "Exercise the behavioral journey",
        content: "Follow the scripted task journey.",
        deliverable: provider ? "code" : "answer",
        requirePlanApproval: true,
        validationEffort: "off",
      },
    ],
  };
}

/** Cross a fresh snapshot and a dispatch pass while all supplied agents remain paused. */
export async function reconnectPausedRuntime(
  fixture: BehavioralRuntime,
  agents: readonly { taskId: string; agentId: number }[],
) {
  const proxy = fixture.runtimeWsProxy;
  if (!proxy) throw new Error("Runtime proxy missing");
  const { client, projectId } = fixture.seeded;
  const connected = async (expected: boolean) => {
    await expect
      .poll(
        async () =>
          (await client.runtime.list.query()).find((row) => row.id === fixture.runtimeId)
            ?.socketConnected,
        { timeout: 40_000 },
      )
      .toBe(expected);
  };
  const sequence = proxy.audit.length;
  const connections = proxy.stats.accepted;
  proxy.block();
  try {
    proxy.drop();
    await connected(false);
  } finally {
    proxy.unblock();
  }
  await connected(true);
  await expect
    .poll(
      () =>
        proxy.audit
          .slice(sequence)
          .some(
            (row) => row.direction === "runtime" && row.message.signal?.type === "ActiveAgents",
          ),
      { timeout: 40_000, message: "Fresh reconnect snapshot" },
    )
    .toBe(true);
  // A receipt scoped to the new connection establishes that reconciliation
  // admitted its dispatch lane; socketConnected alone is not readiness.
  for (const agent of agents) {
    const owner = { projectId, ...agent };
    const passFence = await client.e2e.requestAgentRetryPass.mutate(owner);
    await expect
      .poll(() => client.e2e.agentRetryPassReceipt.query({ ...owner, passFence }), {
        timeout: 40_000,
        message: "Paused agent dispatch pass on reconnected session",
      })
      .not.toBeNull();
  }
  expect(proxy.stats.accepted).toBe(connections + 1);
  expect(proxy.stats.active).toBe(1);
  const agentIds = new Set(agents.map((agent) => String(agent.agentId)));
  expect(
    proxy.audit
      .slice(sequence)
      .filter(
        (row) =>
          row.direction === "command" &&
          (row.message.command?.type === "SpawnAgent" ||
            row.message.command?.type === "SendInput") &&
          agentIds.has(row.message.command.agentId ?? ""),
      ),
  ).toEqual([]);
}
