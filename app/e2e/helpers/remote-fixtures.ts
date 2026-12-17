import type { Page, Request, Response, Route } from "@playwright/test";
import {
  TRPCError,
  type inferRouterError,
  type inferRouterInputs,
  type inferRouterOutputs,
} from "@trpc/server";
import { getHTTPStatusCodeFromError } from "@trpc/server/http";
import { TRPC_ERROR_CODES_BY_KEY, type TRPC_ERROR_CODE_KEY } from "@trpc/server/rpc";
import superjson from "superjson";
import { z } from "zod";
import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import type { SealedSecretInput } from "@/lib/sealed-secret";
import { parseUserSignalJson, type UserSignal } from "@/lib/user-event-wire";
import { INTERNAL_SERVER_ERROR_MESSAGE } from "@/server/engine/messages/sentinels";
import { repositoryCoordinates } from "@/server/git/repo-url";
import type { createTrpcClient } from "./trpc-client";
import type { AppRouter } from "@/server/trpc/router";

/**
 * A stateful stand-in for the project remotes contract, served to one page.
 *
 * `projectRemotes.*` and `remoteCutover.surfaces` are answered from the model
 * below. Every other procedure, including those batched into the same HTTP
 * request, goes to the real server: the fixture re-indexes the real subset,
 * forwards it with `route.fetch`, and merges both answers back in the order the
 * client sent them, with the status the server would have chosen.
 *
 * Project metadata stays real. A create goes through the real
 * `project.createForAccount` before the fixture records its remote, and `list`
 * and `get` resolve projects against the real `project.listForAccount`.
 */

type RouterInputs = inferRouterInputs<AppRouter>;
type RouterOutputs = inferRouterOutputs<AppRouter>;
type Inputs = RouterInputs["projectRemotes"];
type Outputs = RouterOutputs["projectRemotes"];
export type RemoteProcedure = keyof Inputs;
type RemotesView = Outputs["get"];
type RemoteRow = RemotesView["remotes"][number];
type Connection = Outputs["coverage"];
type Surfaces = RouterOutputs["remoteCutover"]["surfaces"];
type ErrorShape = inferRouterError<AppRouter>;
type Handlers = { [K in RemoteProcedure]: (input: Inputs[K]) => Promise<Outputs[K]> };

const TRPC_PREFIX = "/api/trpc/";
const REMOTES_PREFIX = "projectRemotes.";
const SURFACES_PATH = "remoteCutover.surfaces";
/** Bound on every request the fixture forwards to, or makes against, the real server. */
const REAL_CALL_TIMEOUT_MS = 15_000;
/**
 * Resends of a read whose reused keep-alive socket the server had already
 * closed (ECONNRESET), as the browser does on a fresh connection. Writes are
 * never resent.
 */
const READ_RESET_RETRIES = 1;

export const SETUP_CHANGED_MESSAGE = "Repository setup changed. Reload and verify again.";
export const ACCESS_DENIED_MESSAGE =
  "Could not verify repository access. Check Integrations and retry.";
const RUNTIME_REQUIRED_CODE = "repository_runtime_required";
const NO_CREDENTIAL_MESSAGE = "No eligible credential. Check repository coverage in Integrations.";
const DEFAULT_REMOTE_BLOCKER = "Choose another default remote first.";

/** One tRPC operation as the browser sent it. */
interface Operation {
  path: string;
  /** The superjson envelope for this operation, exactly as sent. */
  wire: JsonValue | undefined;
  input: JsonValue | undefined;
}

/** What the page received for one operation. */
export type CallOutcome =
  | { kind: "result"; data: JsonValue }
  | { kind: "error"; code: string; message: string };

export interface CallEntry {
  /** Position in the page's tRPC traffic, counting every operation. */
  seq: number;
  path: string;
  type: "query" | "mutation";
  owner: "fixture" | "real";
  input: JsonValue | undefined;
  /** Set once the page's response body for this operation was read. */
  outcome?: CallOutcome;
}

type Answer =
  | { kind: "result"; data: object | null }
  | { kind: "error"; shape: ErrorShape }
  | { kind: "abort" };

/** An explicit refusal, answered before anything is written. */
class Refusal extends Error {
  constructor(
    readonly code: TRPC_ERROR_CODE_KEY,
    message: string,
  ) {
    super(message);
  }
}

/** A refusal the real server sent for a forwarded call, passed through as is. */
class RealRefusal extends Error {
  constructor(readonly shape: ErrorShape) {
    super(shape.message);
  }
}

type Fault =
  | { kind: "refuse"; code: TRPC_ERROR_CODE_KEY; message: string }
  /** The write is applied, then the response is a coded internal error or is dropped. */
  | { kind: "afterCommit"; outcome: "error" | "abort" }
  /** The write is applied on arrival; the response waits for the test to release it. */
  | {
      kind: "hold";
      outcome: "respond" | "abort";
      arrive: () => void;
      released: Promise<undefined>;
    };

export interface HeldResponse {
  /** Resolves once the request reached the fixture and its write was applied. */
  readonly arrived: Promise<undefined>;
  /** Lets the response go. Returns the call-log position at release. */
  release: () => number;
}

interface Grant {
  repoUrlKey: string;
  kind: "github_app" | "gitlab_bot" | "pat";
  integrationId: string;
  label: string;
  /** Account-wide, or only these projects. */
  projects: "account" | readonly string[];
}

interface FixtureRemote {
  id: string;
  name: string;
  repoUrl: string;
  gitProvider: RemoteRow["gitProvider"];
  origin: string;
  forgeRepoId: string;
  defaultBranch: string;
  state: RemoteRow["state"];
  isDefault: boolean;
  /** A fixed connection; otherwise the project's grants decide it on each read. */
  connection: Connection | null;
  conflict?: string | null;
  cleanup?: NonNullable<Outputs["removalPreflight"]["retirement"]>;
  blockers: string[];
}

/** The native connection the saved first-run draft names. */
interface NativeChoice {
  kind: "github_app" | "gitlab_bot";
  integrationId: string;
}

/** The fields of `bootstrap.status` the server's first-run checks read. */
const onboardingStatusSchema = z.object({
  progress: z
    .object({
      revision: z.number(),
      step: z.string(),
      accountId: z.string().nullable(),
      draft: z.object({
        repoUrl: z.string(),
        source: z.enum(["github", "gitlab", "pat"]),
        integrationId: z.string(),
        connectRepository: z.boolean(),
      }),
      sources: z.object({ github: z.boolean(), gitlab: z.boolean(), pat: z.boolean() }),
    })
    .nullable(),
});

interface FixtureProject {
  id: string;
  slug: string;
  serial: number;
  remotes: FixtureRemote[];
}

export interface SeedRemote {
  name: string;
  repoUrl: string;
  state?: RemoteRow["state"];
  isDefault?: boolean;
  defaultBranch?: string;
  connection?: Connection;
}

function remoteProcedure(name: string): RemoteProcedure | null {
  const names: readonly RemoteProcedure[] = [
    "forgeAutomation",
    "hookStatus",
    "registerHook",
    "retryHook",
    "acknowledgeHook",
    "connectForgeAutomation",
    "disconnectForgeAutomation",
    "setForgeRoutingDefault",
    "list",
    "get",
    "setDefault",
    "updateBranch",
    "removalPreflight",
    "remove",
    "coverage",
    "probe",
    "probeOnboarding",
    "createForAccount",
    "createOnboarding",
    "add",
    "reverify",
  ];
  return names.find((candidate) => candidate === name) ?? null;
}

function errorShape(code: TRPC_ERROR_CODE_KEY, message: string, path: string): ErrorShape {
  return {
    code: TRPC_ERROR_CODES_BY_KEY[code],
    message,
    data: {
      code,
      httpStatus: getHTTPStatusCodeFromError(new TRPCError({ code })),
      path,
      forgeAutomationFields: null,
      inputErrors: null,
      commandOutcome: "unknown",
      commandRefusalCode: null,
      commandRetryable: false,
      commandRefusalSeverity: null,
    },
  };
}

/** The value inside a superjson envelope. */
function deserialize(wire: JsonValue | undefined): JsonValue | undefined {
  if (wire === undefined || !isJsonObject(wire) || !("json" in wire)) return undefined;
  return superjson.parse<JsonValue>(JSON.stringify(wire));
}

/** A value in its superjson envelope, as the server sends it. */
function serialize(value: object | null): JsonValue {
  return JSON.parse(superjson.stringify(value)) as JsonValue;
}

function parseOperations(request: Request): {
  operations: Operation[];
  batch: boolean;
  type: "query" | "mutation";
  url: URL;
} {
  const url = new URL(request.url());
  const start = url.pathname.indexOf(TRPC_PREFIX) + TRPC_PREFIX.length;
  const paths = decodeURIComponent(url.pathname.slice(start)).split(",");
  const batch = url.searchParams.get("batch") === "1";
  const type = request.method() === "GET" ? "query" : "mutation";
  const raw = type === "query" ? url.searchParams.get("input") : request.postData();
  const parsed = raw ? (JSON.parse(raw) as JsonValue) : undefined;
  const operations = paths.map((path, index) => {
    const wire = batch
      ? parsed !== undefined && isJsonObject(parsed)
        ? parsed[String(index)]
        : undefined
      : parsed;
    return { path, wire, input: deserialize(wire) };
  });
  return { operations, batch, type, url };
}

/** The status tRPC gives a response: shared by every item, or 207 when they differ. */
function batchStatus(items: readonly JsonValue[]): number {
  const statuses = new Set(
    items.map((item) => {
      const error = isJsonObject(item) ? item.error : undefined;
      if (error === undefined || !isJsonObject(error)) return 200;
      const json = error.json;
      const data = json !== undefined && isJsonObject(json) ? json.data : undefined;
      const status = data !== undefined && isJsonObject(data) ? data.httpStatus : undefined;
      return typeof status === "number" ? status : 500;
    }),
  );
  const [only] = statuses;
  return statuses.size === 1 && only !== undefined ? only : 207;
}

/** One item of a tRPC response body, as the client decodes it. */
function outcomeOf(item: JsonValue | undefined): CallOutcome | undefined {
  if (item === undefined || !isJsonObject(item)) return undefined;
  const result = item.result;
  if (result !== undefined && isJsonObject(result) && result.data !== undefined)
    return { kind: "result", data: superjson.parse<JsonValue>(JSON.stringify(result.data)) };
  const error = item.error;
  if (error === undefined || !isJsonObject(error)) return undefined;
  const shape = superjson.parse<ErrorShape>(JSON.stringify(error));
  return { kind: "error", code: shape.data.code, message: shape.message };
}

function envelope(answer: Exclude<Answer, { kind: "abort" }>): JsonValue {
  return answer.kind === "result"
    ? { result: { data: serialize(answer.data) } }
    : { error: serialize(answer.shape) };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** One call to the real server outside the page's traffic, through the page's session. */
async function realCall(
  page: Page,
  path: string,
  type: "query" | "mutation",
  input?: object,
): Promise<JsonValue> {
  const serialized = JSON.stringify(superjson.serialize(input));
  const query = input === undefined ? "" : `?input=${encodeURIComponent(serialized)}`;
  const response =
    type === "query"
      ? await page.request.get(`${TRPC_PREFIX}${path}${query}`, {
          timeout: REAL_CALL_TIMEOUT_MS,
          maxRetries: READ_RESET_RETRIES,
        })
      : await page.request.post(`${TRPC_PREFIX}${path}`, {
          headers: { "content-type": "application/json" },
          data: serialized,
          timeout: REAL_CALL_TIMEOUT_MS,
        });
  const body = (await response.json()) as JsonValue;
  if (!isJsonObject(body)) throw new Error(`${path}: unexpected response ${JSON.stringify(body)}`);
  const result = body.result;
  if (result !== undefined && isJsonObject(result) && result.data !== undefined)
    return superjson.parse<JsonValue>(JSON.stringify(result.data));
  const error = body.error;
  if (error !== undefined && isJsonObject(error))
    throw new RealRefusal(superjson.parse<ErrorShape>(JSON.stringify(error)));
  throw new Error(`${path}: unexpected response ${JSON.stringify(body)}`);
}

/** A real repo-less project, created through the page's session. */
export async function createRealProject(
  page: Page,
  input: RouterInputs["project"]["createForAccount"],
): Promise<{ id: string; slug: string }> {
  const created = await realCall(page, "project.createForAccount", "mutation", input);
  if (
    created === null ||
    !isJsonObject(created) ||
    typeof created.id !== "string" ||
    typeof created.slug !== "string"
  )
    throw new Error("project.createForAccount returned no project");
  return { id: created.id, slug: created.slug };
}

/** A bound GitHub App installation, listed on the organization's Integrations tab. */
export async function seedGithubAppInstallation(
  page: Page,
  input: RouterInputs["e2e"]["seedGithubAppInstallation"],
): Promise<string> {
  const seeded = await realCall(page, "e2e.seedGithubAppInstallation", "mutation", input);
  if (seeded === null || !isJsonObject(seeded) || typeof seeded.integrationId !== "string")
    throw new Error("e2e.seedGithubAppInstallation returned no integration");
  return seeded.integrationId;
}

/** Publishes one real user signal frame through the production publishers. */
export async function publishUserSignal(
  page: Page,
  input: RouterInputs["e2e"]["publishUserSignal"],
): Promise<void> {
  await realCall(page, "e2e.publishUserSignal", "mutation", input);
}

export async function createForgeWorkflows(
  client: ReturnType<typeof createTrpcClient>,
  projectId: string,
) {
  const role = await client.role.create.mutate({
    projectId,
    name: "Coordinator",
    description: "Forge automation",
    systemPrompt: "Coordinate",
    agent: { type: "claude", model: "sonnet" },
  });
  if (!role) throw new Error("Missing coordinator");
  for (const isCollabWorkflow of [false, true])
    await client.workflow.create.mutate({
      projectId,
      name: isCollabWorkflow ? "Conversation" : "Code",
      coordinatorRoleId: role.id,
      roleIds: [],
      isCollabWorkflow,
    });
}

export class RemoteFixtures {
  /** Every tRPC operation the page sent, fixture-owned and real. */
  readonly calls: CallEntry[] = [];
  /** Signal frames the page's `/ws/user` socket received. */
  readonly signals: UserSignal[] = [];
  /** Failures inside the fixture itself; a test that sees any is broken, not red. */
  readonly failures: string[] = [];
  surfaces: Surfaces = {
    remotes: true,
    removal: true,
    recovery: true,
    branchEditing: true,
    hooks: false,
    forge: false,
  };
  /** Makes every coverage read fail with a coded internal error. */
  coverageFails = false;
  memberOnly = false;
  unavailable: "surfaces" | "get" | "permission" | null = null;
  private owned(path: string): boolean {
    return (
      path === SURFACES_PATH ||
      path.startsWith(REMOTES_PREFIX) ||
      ((this.memberOnly || this.unavailable === "permission") &&
        path === "directory.integrationCapabilities")
    );
  }
  private seq = 0;
  private remoteSerial = 0;
  private forgeSerial = 0;
  private socketReady = false;
  private readonly projects = new Map<string, FixtureProject>();
  private readonly grants: Grant[] = [];
  private readonly repositories = new Map<string, { forgeRepoId: string; defaultBranch: string }>();
  private readonly faults = new Map<RemoteProcedure, Fault[]>();
  private readonly surfaceHolds: {
    fault: Extract<Fault, { kind: "hold" }>;
    atArrival: boolean;
  }[] = [];
  private readonly served: { path: string; code: string; message: string; status: number }[] = [];
  private aborted = 0;
  private pending = 0;
  private patSerial = 0;
  private readonly sent: string[] = [];
  private readonly refusedPats = new Set<string>();
  /** The log entries of each intercepted request, in request order, awaiting its response. */
  private readonly byRequest = new WeakMap<Request, { batch: boolean; entries: CallEntry[] }>();

  private constructor(
    private readonly page: Page,
    private readonly accountId: string,
  ) {}

  /** Intercepts the page's tRPC traffic. Call before the page navigates. */
  static async install(page: Page, accountId: string): Promise<RemoteFixtures> {
    const fixtures = new RemoteFixtures(page, accountId);
    page.on("request", (request) => {
      fixtures.sent.push(`${request.url()}\n${request.postData() ?? ""}`);
    });
    page.on("response", (response) => void fixtures.settle(response));
    page.on("websocket", (socket) => {
      if (!/\/ws\/user(\?|$)/.test(socket.url())) return;
      socket.on("framereceived", ({ payload }) => {
        const signal = parseUserSignalJson(String(payload));
        if (!signal) return;
        if (signal.type === "noticesChanged") fixtures.socketReady = true;
        fixtures.signals.push(signal);
      });
    });
    await page.route(`**${TRPC_PREFIX}**`, (route) => fixtures.handle(route));
    return fixtures;
  }

  /** True once the user socket is subscribed: its first `noticesChanged` frame arrived. */
  get userSocketReady(): boolean {
    return this.socketReady;
  }

  /** Fixture-answered requests not yet fulfilled. */
  get pendingCalls(): number {
    return this.pending;
  }

  /** The current call-log position; calls after it have a greater `seq`. */
  mark(): number {
    return this.seq;
  }

  callsTo(path: string, after = 0): CallEntry[] {
    return this.calls.filter((call) => call.path === path && call.seq > after);
  }

  /** How many requests the page has sent; `requestsContaining` can start from it. */
  get sentCount(): number {
    return this.sent.length;
  }

  /** Every request the page sent (URL and body) from position `from` on that contains `text`. */
  requestsContaining(text: string, from = 0): string[] {
    return this.sent.slice(from).filter((request) => request.includes(text));
  }

  /** Browser diagnostics the fixture's own refusals and dropped responses produce. */
  expectedDiagnostics(): RegExp[] {
    const patterns = this.served.flatMap(({ path, code, message, status }) => [
      new RegExp(
        `^tRPC (${String(status)}|207): .*${escapeRegExp(TRPC_PREFIX)}[^?]*${escapeRegExp(path)}`,
      ),
      new RegExp(`^tRPC error ${code}: ${escapeRegExp(message)}: .*${escapeRegExp(path)}`),
      new RegExp(
        `^console: Failed to load resource: the server responded with a status of (${String(status)}|207) `,
      ),
    ]);
    if (this.aborted > 0) patterns.push(/^console: Failed to load resource: net::ERR_FAILED$/);
    return patterns;
  }

  /** Registers a real project with the fixture, so remotes can be seeded under it. */
  adopt(project: { id: string; slug: string }): void {
    if (!this.projects.has(project.id))
      this.projects.set(project.id, { ...project, serial: 1, remotes: [] });
  }

  /** A repository the forge knows: its immutable ID and default branch. */
  repository(
    repoUrl: string,
    defaultBranch = "main",
  ): { forgeRepoId: string; defaultBranch: string } {
    const { repoUrlKey } = repositoryCoordinates(repoUrl);
    let known = this.repositories.get(repoUrlKey);
    if (!known) {
      this.forgeSerial += 1;
      known = { forgeRepoId: String(9_100 + this.forgeSerial), defaultBranch };
      this.repositories.set(repoUrlKey, known);
    }
    return known;
  }

  /** An integration covering `repoUrl`: account-wide, or for the listed projects only. */
  grant(
    repoUrl: string,
    grant: Omit<Grant, "repoUrlKey" | "projects"> & { projects?: readonly string[] },
  ): void {
    const { repoUrlKey } = repositoryCoordinates(repoUrl);
    this.revoke(repoUrl);
    this.repository(repoUrl);
    this.grants.push({ ...grant, repoUrlKey, projects: grant.projects ?? "account" });
  }

  revoke(repoUrl: string): void {
    const { repoUrlKey } = repositoryCoordinates(repoUrl);
    for (let index = this.grants.length - 1; index >= 0; index -= 1)
      if (this.grants[index]?.repoUrlKey === repoUrlKey) this.grants.splice(index, 1);
  }

  /** Adds a remote row directly, as an earlier write would have. Bumps the version. */
  seedRemote(project: { id: string; slug: string }, seed: SeedRemote): string {
    this.adopt(project);
    const owner = this.requireProject(project.id);
    const coordinates = repositoryCoordinates(seed.repoUrl);
    const known = this.repository(seed.repoUrl, seed.defaultBranch);
    const state = seed.state ?? "attached";
    const remote: FixtureRemote = {
      id: this.nextRemoteId(),
      name: seed.name,
      repoUrl: coordinates.repoUrl,
      gitProvider: coordinates.gitProvider,
      origin: coordinates.origin,
      forgeRepoId: known.forgeRepoId,
      defaultBranch: seed.defaultBranch ?? known.defaultBranch,
      state,
      isDefault:
        seed.isDefault ??
        (state === "attached" &&
          !owner.remotes.some((row) => row.state === "attached" && row.isDefault)),
      connection: seed.connection ?? null,
      blockers: [],
    };
    owner.remotes.push(remote);
    owner.serial += 1;
    return remote.id;
  }

  conflict(projectId: string, name: string, version: string | null) {
    this.remoteNamed(projectId, name).conflict = version;
    this.requireProject(projectId).serial += 1;
  }

  /** Changes a remote's default branch outside the page, bumping the version. */
  changeBranch(projectId: string, name: string, branch: string): void {
    this.remoteNamed(projectId, name).defaultBranch = branch;
    this.requireProject(projectId).serial += 1;
  }

  /** Removes a remote outside the page, as another tab would, bumping the version. */
  retire(projectId: string, name: string): void {
    const remote = this.remoteNamed(projectId, name);
    remote.state = "retired";
    remote.isDefault = false;
    this.requireProject(projectId).serial += 1;
  }

  hookCleanup(projectId: string, name: string, status: NonNullable<FixtureRemote["cleanup"]>) {
    const remote = this.remoteNamed(projectId, name);
    remote.cleanup = status;
    if (status.kind === "settled") this.requireProject(projectId).serial++;
  }

  /** A removal blocker on one remote, at the same settings version. */
  block(projectId: string, name: string, blocker: string): void {
    this.remoteNamed(projectId, name).blockers.push(blocker);
  }

  remotesOf(projectId: string): readonly FixtureRemote[] {
    return this.projects.get(projectId)?.remotes ?? [];
  }

  versionOf(projectId: string): string {
    return this.version(this.requireProject(projectId));
  }

  /** The next call to `procedure` is refused before anything is written. */
  refuseNext(procedure: RemoteProcedure, code: TRPC_ERROR_CODE_KEY, message: string): void {
    this.enqueue(procedure, { kind: "refuse", code, message });
  }

  /** The next probe is denied: forge access, or no runtime to reach the forge. */
  denyNextProbe(reason: "access" | "runtime"): void {
    if (reason === "access") this.refuseNext("probe", "BAD_REQUEST", ACCESS_DENIED_MESSAGE);
    else this.refuseNext("probe", "PRECONDITION_FAILED", RUNTIME_REQUIRED_CODE);
  }

  /** The next first-run probe is denied: forge access, or no runtime to reach the forge. */
  denyNextOnboardingProbe(reason: "access" | "runtime"): void {
    if (reason === "access")
      this.refuseNext("probeOnboarding", "BAD_REQUEST", ACCESS_DENIED_MESSAGE);
    else this.refuseNext("probeOnboarding", "PRECONDITION_FAILED", RUNTIME_REQUIRED_CODE);
  }

  /** The forge refuses every token ending in `last4`; any other token is accepted. */
  refusePat(last4: string): void {
    this.refusedPats.add(last4);
  }

  /** The next call to `procedure` commits, then its response errors or is dropped. */
  failAfterCommit(procedure: RemoteProcedure, outcome: "error" | "abort"): void {
    this.enqueue(procedure, { kind: "afterCommit", outcome });
  }

  /** The next call to `procedure` commits on arrival; its response waits for `release`. */
  hold(procedure: RemoteProcedure, outcome: "respond" | "abort" = "respond"): HeldResponse {
    const { fault, response } = this.held(outcome);
    this.enqueue(procedure, fault);
    return response;
  }

  /**
   * The next surfaces read waits for `release`, then answers the surfaces set
   * at that time, or with `answer: "arrival"` the ones set when it arrived.
   */
  holdSurfaces(answer: "release" | "arrival" = "release"): HeldResponse {
    const { fault, response } = this.held("respond");
    this.surfaceHolds.push({ fault, atArrival: answer === "arrival" });
    return response;
  }

  private held(outcome: "respond" | "abort"): {
    fault: Extract<Fault, { kind: "hold" }>;
    response: HeldResponse;
  } {
    const arrival = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    return {
      fault: {
        kind: "hold",
        outcome,
        arrive: () => {
          arrival.resolve(undefined);
        },
        released: release.promise,
      },
      response: {
        arrived: arrival.promise,
        release: () => {
          const at = this.seq;
          release.resolve(undefined);
          return at;
        },
      },
    };
  }

  private enqueue(procedure: RemoteProcedure, fault: Fault): void {
    const queue = this.faults.get(procedure) ?? [];
    queue.push(fault);
    this.faults.set(procedure, queue);
  }

  private nextRemoteId(): string {
    this.remoteSerial += 1;
    return `rem_fixture_${String(this.remoteSerial)}`;
  }

  private requireProject(projectId: string): FixtureProject {
    const project = this.projects.get(projectId);
    if (!project) throw new Error(`fixture: unknown project ${projectId}`);
    return project;
  }

  private remoteNamed(projectId: string, name: string): FixtureRemote {
    const remote = this.requireProject(projectId).remotes.find((row) => row.name === name);
    if (!remote) throw new Error(`fixture: no remote ${name} in ${projectId}`);
    return remote;
  }

  private version(project: FixtureProject): string {
    return `${project.id}:${String(project.serial)}`;
  }

  private connectionFor(repoUrl: string, projectId: string | null, remote: boolean): Connection {
    const { repoUrlKey } = repositoryCoordinates(repoUrl);
    const grant = this.grants.find(
      (candidate) =>
        candidate.repoUrlKey === repoUrlKey &&
        (candidate.projects === "account" ||
          (projectId !== null && candidate.projects.includes(projectId))),
    );
    if (grant)
      return {
        kind: grant.kind,
        integrationId: grant.integrationId,
        label: grant.label,
        ready: true,
        problems: [],
        warnings: [],
        branchRules: "unchecked",
        sshReady: remote,
      };
    return {
      kind: null,
      integrationId: null,
      label: "Not connected",
      ready: false,
      problems: [{ code: "no_credential", message: NO_CREDENTIAL_MESSAGE }],
      warnings: [],
      branchRules: "unchecked",
      sshReady: remote,
    };
  }

  private view(project: FixtureProject): RemotesView {
    const visible = project.remotes.filter((remote) => remote.state !== "retired");
    return {
      projectId: project.id,
      slug: project.slug,
      version: this.version(project),
      defaultRemoteId: visible.find((remote) => remote.isDefault)?.id ?? null,
      remotes: visible.map((remote) => ({
        id: remote.id,
        name: remote.name,
        repoUrl: remote.repoUrl,
        gitProvider: remote.gitProvider,
        origin: remote.origin,
        forgeRepoId: remote.forgeRepoId,
        defaultBranch: remote.defaultBranch,
        state: remote.state,
        isDefault: remote.isDefault,
        conflicted: remote.conflict !== undefined,
        recoveryVersion: remote.conflict ?? null,
        connection: remote.connection ?? this.connectionFor(remote.repoUrl, project.id, true),
      })),
    };
  }

  /** The account's real projects, each adopted so its view has a version. */
  private async realProjects(accountId: string): Promise<FixtureProject[]> {
    const rows = await realCall(this.page, "project.listForAccount", "query", { accountId });
    if (!Array.isArray(rows)) throw new Error("project.listForAccount returned no list");
    return rows.flatMap((row) => {
      if (!isJsonObject(row) || typeof row.id !== "string" || typeof row.slug !== "string")
        return [];
      this.adopt({ id: row.id, slug: row.slug });
      return [this.requireProject(row.id)];
    });
  }

  private assertAccount(accountId: string): void {
    if (accountId !== this.accountId) throw new Refusal("FORBIDDEN", "Not a member");
  }

  /** The settings at `version`, or the stale refusal the server sends. */
  private settingsAt(projectId: string, version: string): FixtureProject {
    const project = this.projects.get(projectId);
    if (!project) throw new Refusal("NOT_FOUND", "Project not found");
    if (this.version(project) !== version) throw new Refusal("CONFLICT", SETUP_CHANGED_MESSAGE);
    return project;
  }

  private removalTarget(project: FixtureProject, remoteId: string) {
    const remote = project.remotes.find((row) => row.id === remoteId);
    if (remote?.state === "retiring") return remote;
    return this.attachedTarget(project, remoteId);
  }

  private attachedTarget(project: FixtureProject, remoteId: string): FixtureRemote {
    const remote = project.remotes.find((row) => row.id === remoteId);
    if (remote?.state !== "attached") throw new Refusal("CONFLICT", SETUP_CHANGED_MESSAGE);
    return remote;
  }

  private canonical(repoUrl: string): ReturnType<typeof repositoryCoordinates> {
    try {
      const coordinates = repositoryCoordinates(repoUrl);
      if (coordinates.repoUrl.startsWith("https://")) return coordinates;
    } catch {
      /* Refused below without echoing the value. */
    }
    throw new Refusal("BAD_REQUEST", "Enter an HTTPS repository URL.");
  }

  /** What a probe of `repoUrl` in `projectId`'s scope returns, or its refusal. */
  private preview(repoUrl: string, projectId: string | null): Outputs["probe"] {
    const coordinates = this.canonical(repoUrl);
    const connection = this.connectionFor(coordinates.repoUrl, projectId, false);
    if (!connection.ready)
      throw new Refusal("BAD_REQUEST", connection.problems[0]?.message ?? NO_CREDENTIAL_MESSAGE);
    const known = this.repository(coordinates.repoUrl);
    return {
      repoUrl: coordinates.repoUrl,
      gitProvider: coordinates.gitProvider,
      origin: coordinates.origin,
      forgeRepoId: known.forgeRepoId,
      defaultBranch: known.defaultBranch,
    };
  }

  /** The server re-verifies a submitted preview; any drift is the stale refusal. */
  private confirmPreview(preview: Inputs["add"]["preview"], projectId: string | null) {
    const fresh = this.preview(preview.repoUrl, projectId);
    if (
      fresh.repoUrl !== preview.repoUrl ||
      fresh.forgeRepoId !== preview.forgeRepoId ||
      fresh.defaultBranch !== preview.defaultBranch
    )
      throw new Refusal("CONFLICT", SETUP_CHANGED_MESSAGE);
    return fresh;
  }

  private async create(input: Inputs["createForAccount"]): Promise<Outputs["createForAccount"]> {
    this.assertAccount(input.accountId);
    const { preview, ...fields } = input;
    const confirmed = preview ? this.confirmPreview(preview, null) : null;
    const created = await createRealProject(this.page, fields);
    this.adopt(created);
    if (confirmed)
      this.seedRemote(created, {
        name: "origin",
        repoUrl: confirmed.repoUrl,
        defaultBranch: confirmed.defaultBranch,
      });
    return {
      id: created.id as Outputs["createForAccount"]["id"],
      slug: created.slug,
      accountId: input.accountId,
    };
  }

  /**
   * The server's first-run checks, against the progress the real server saved:
   * the exact revision and step, the saved repository, and a token exactly when
   * the saved source is a PAT. Returns the native connection the draft names.
   */
  private async firstRun(
    request: {
      accountId: string;
      revision: number;
      step: "git" | "project";
      gitToken: SealedSecretInput | undefined;
    },
    repoUrl: string | null,
  ): Promise<NativeChoice | null> {
    const { progress } = onboardingStatusSchema.parse(
      await realCall(this.page, "bootstrap.status", "query"),
    );
    if (!progress) throw new Refusal("FORBIDDEN", "Onboarding is not in progress");
    if (progress.revision !== request.revision)
      throw new Refusal("CONFLICT", "Setup changed in another tab. Reload to continue.");
    if (progress.accountId !== request.accountId)
      throw new Refusal(
        "CONFLICT",
        `Setup moved to organization ${progress.accountId ?? "none"}, not ${request.accountId}. Reload to continue.`,
      );
    if (progress.step !== request.step)
      throw new Refusal(
        "CONFLICT",
        `Setup moved to the ${progress.step} step, not ${request.step}. Reload to continue.`,
      );
    const { draft, sources } = progress;
    if (request.step === "project" && draft.connectRepository !== (repoUrl !== null))
      throw new Refusal("CONFLICT", SETUP_CHANGED_MESSAGE);
    if (repoUrl === null) {
      if (request.gitToken) throw new Refusal("CONFLICT", SETUP_CHANGED_MESSAGE);
      return null;
    }
    let saved: string | null = null;
    try {
      saved = this.canonical(draft.repoUrl).repoUrl;
    } catch {
      /* A saved URL the contract refuses matches nothing. */
    }
    if (
      !sources[draft.source] ||
      saved !== repoUrl ||
      (draft.source === "pat") !== (request.gitToken !== undefined)
    )
      throw new Refusal("CONFLICT", SETUP_CHANGED_MESSAGE);
    if (draft.source === "pat") return null;
    return {
      kind: draft.source === "github" ? "github_app" : "gitlab_bot",
      integrationId: draft.integrationId,
    };
  }

  /** A first-run verification: the PAT against the forge, or the covering integration. */
  private onboardingPreview(
    repoUrl: string,
    choice: NativeChoice | null,
    gitToken: SealedSecretInput | undefined,
  ): Outputs["probe"] {
    if (gitToken) {
      if (gitToken.last4 !== null && this.refusedPats.has(gitToken.last4))
        throw new Refusal("BAD_REQUEST", ACCESS_DENIED_MESSAGE);
      const coordinates = repositoryCoordinates(repoUrl);
      const known = this.repository(repoUrl);
      return {
        repoUrl: coordinates.repoUrl,
        gitProvider: coordinates.gitProvider,
        origin: coordinates.origin,
        forgeRepoId: known.forgeRepoId,
        defaultBranch: known.defaultBranch,
      };
    }
    const connection = this.connectionFor(repoUrl, null, false);
    if (
      connection.ready &&
      choice &&
      (connection.kind !== choice.kind || connection.integrationId !== choice.integrationId)
    )
      throw new Refusal("CONFLICT", SETUP_CHANGED_MESSAGE);
    return this.preview(repoUrl, null);
  }

  /**
   * The first-run create: the same checks, then the real onboarding create,
   * which completes setup, and the verified remote under the new project.
   */
  private async createOnboarding(
    input: Inputs["createOnboarding"],
  ): Promise<Outputs["createOnboarding"]> {
    const { revision, gitToken, preview, ...fields } = input;
    this.assertAccount(fields.accountId);
    const repoUrl = preview ? this.canonical(preview.repoUrl).repoUrl : null;
    const choice = await this.firstRun(
      { accountId: fields.accountId, revision, step: "project", gitToken },
      repoUrl,
    );
    const confirmed = repoUrl ? this.onboardingPreview(repoUrl, choice, gitToken) : null;
    if (
      preview &&
      (!confirmed ||
        (["repoUrl", "gitProvider", "origin", "forgeRepoId", "defaultBranch"] as const).some(
          (field) => confirmed[field] !== preview[field],
        ))
    )
      throw new Refusal("CONFLICT", SETUP_CHANGED_MESSAGE);
    const created = await createRealProject(this.page, { ...fields, onboarding: { revision } });
    this.adopt(created);
    if (confirmed) {
      if (gitToken) {
        this.patSerial += 1;
        this.grant(confirmed.repoUrl, {
          kind: "pat",
          integrationId: `int_fixture_pat_${String(this.patSerial)}`,
          label: "Personal access token",
          projects: [created.id],
        });
      }
      this.seedRemote(created, {
        name: "origin",
        repoUrl: confirmed.repoUrl,
        defaultBranch: confirmed.defaultBranch,
      });
    }
    return {
      id: created.id as Outputs["createOnboarding"]["id"],
      slug: created.slug,
      accountId: fields.accountId,
    };
  }

  private readonly hooks = new Map<string, Outputs["hookStatus"]>();
  private readonly automations = new Map<string, Outputs["forgeAutomation"]>();
  private readonly destinations = new Map<string, string>();
  hook(projectId: string, remoteId: string) {
    const project = this.requireProject(projectId);
    const row = this.removalTarget(project, remoteId);
    const app = row.gitProvider === "github";
    const status: Outputs["hookStatus"] = this.hooks.get(remoteId) ?? {
      version: this.version(project),
      canManage: true,
      canRegister: !app,
      isSet: app,
      source: app ? "github_app" : null,
      authentication: null,
      registrarKind: null,
      registrationPending: false,
      replacementPending: false,
      failure: null,
      manualBlock: null,
      recovery: null,
    };
    status.version = this.version(project);
    this.hooks.set(remoteId, status);
    return status;
  }
  automation(projectId: string, remoteId: string) {
    const project = this.requireProject(projectId);
    const row = this.attachedTarget(project, remoteId);
    const result: Outputs["forgeAutomation"] = this.automations.get(remoteId) ?? {
      status: {
        epoch: crypto.randomUUID(),
        routingDefault: null,
        authorityVersion: "a".repeat(64),
        ready: true,
        state: "unconfigured",
        connectionKey: "pat",
        host: new URL(row.repoUrl).host,
        repositoryId: row.forgeRepoId,
        repositoryPath: new URL(row.repoUrl).pathname.slice(1),
        connectionLabel: "Team connection",
        invalidFields: {},
        choices: null,
      },
      options: {
        runtimes: [{ id: "machine", name: "Runner", kind: "shared", assignee: null }],
        workflows: [
          { id: "code", name: "Code", isCollabWorkflow: false },
          { id: "chat", name: "Conversation", isCollabWorkflow: true },
        ],
        members: [{ id: "owner", name: "Team owner", email: "owner@example.test" }],
      },
    };
    const elected = this.destinations.get(row.repoUrl) ?? null;
    const peer = elected
      ? this.requireProject(elected).remotes.find(
          (r) => r.repoUrl === row.repoUrl && r.state === "attached",
        )
      : null;
    result.status.routingDefault = result.status.ready
      ? {
          savedProjectId: elected,
          eligible: !!peer && this.automations.get(peer.id)?.status.state === "configured",
        }
      : null;
    this.automations.set(remoteId, result);
    return result;
  }
  private readonly handlers: Handlers = {
    hookStatus: ({ projectId, remoteId }) => {
      const status = this.hook(projectId, remoteId);
      const { cleanup } = this.removalTarget(this.requireProject(projectId), remoteId);
      // A test may explicitly select a different unresolved operation for hookStatus.
      if (cleanup?.kind === "manual" && !status.manualBlock && status.canManage) {
        return Promise.resolve({
          ...status,
          manualBlock: { ...cleanup.block, owner: cleanup.owner },
          recovery: "recovery" in cleanup ? cleanup.recovery : null,
        });
      }
      return Promise.resolve(status);
    },
    registerHook: ({ projectId, remoteId, version }) => {
      this.settingsAt(projectId, version);
      const status = this.hook(projectId, remoteId);
      if (!status.canRegister || status.registrationPending)
        throw new Refusal("FORBIDDEN", "Not allowed");
      status.registrationPending = true;
      status.canRegister = false;
      return Promise.resolve({ outcome: "pending" });
    },
    retryHook: ({ projectId, remoteId, owner, generation, version }) => {
      const row = this.removalTarget(this.settingsAt(projectId, version), remoteId);
      const block = row.cleanup;
      if (
        block?.kind !== "manual" ||
        block.block.generation !== generation ||
        JSON.stringify(block.owner) !== JSON.stringify(owner)
      )
        throw new Refusal("CONFLICT", SETUP_CHANGED_MESSAGE);
      row.cleanup = {
        ...block,
        ...("recovery" in block && block.recovery
          ? {
              recovery: {
                ...block.recovery,
                canRetry: false,
                canAcknowledge: false,
                notBefore: new Date("2099-01-02T03:04:05Z"),
              },
            }
          : {}),
        block: { generation: crypto.randomUUID(), code: "callback_changed" },
      };
      return Promise.resolve({ queued: true });
    },
    acknowledgeHook: ({ projectId, remoteId, owner, generation, version }) => {
      const row = this.removalTarget(this.settingsAt(projectId, version), remoteId);
      const block = row.cleanup;
      if (
        block?.kind !== "manual" ||
        block.block.generation !== generation ||
        JSON.stringify(block.owner) !== JSON.stringify(owner)
      )
        throw new Refusal("CONFLICT", SETUP_CHANGED_MESSAGE);
      row.cleanup = { kind: "settled" };
      return Promise.resolve({ resolved: true });
    },
    forgeAutomation: ({ projectId, remoteId }) =>
      Promise.resolve(this.automation(projectId, remoteId)),
    connectForgeAutomation: ({
      projectId,
      remoteId,
      expectedEpoch,
      expectedAuthorityVersion,
      runtimeId,
      implementWorkflowId,
      converseWorkflowId,
      runAsUserId,
    }) => {
      const { status } = this.automation(projectId, remoteId);
      if (
        !status.ready ||
        status.epoch !== expectedEpoch ||
        status.authorityVersion !== expectedAuthorityVersion
      )
        throw new Refusal("CONFLICT", SETUP_CHANGED_MESSAGE);
      status.state = "configured";
      status.epoch = crypto.randomUUID();
      if (!status.repositoryId) throw new Error("Missing repository ID");
      status.choices = {
        provider: status.host === "github.com" ? "github" : "gitlab",
        host: status.host,
        connectionKey: "pat",
        repositoryId: status.repositoryId,
        runtimeId,
        implementWorkflowId,
        converseWorkflowId,
        runAsUserId,
      };
      return Promise.resolve({ configured: true, epoch: status.epoch });
    },
    disconnectForgeAutomation: ({ projectId, remoteId, expectedEpoch }) => {
      const { status } = this.automation(projectId, remoteId);
      if (status.epoch !== expectedEpoch) throw new Refusal("CONFLICT", SETUP_CHANGED_MESSAGE);
      status.state = "unconfigured";
      status.choices = null;
      status.epoch = crypto.randomUUID();
      return Promise.resolve({ disconnected: true, epoch: status.epoch });
    },
    setForgeRoutingDefault: ({ projectId, remoteId, expectedEpoch, expectedAuthorityVersion }) => {
      const { status } = this.automation(projectId, remoteId);
      if (
        status.state !== "configured" ||
        status.epoch !== expectedEpoch ||
        status.authorityVersion !== expectedAuthorityVersion
      )
        throw new Refusal("CONFLICT", SETUP_CHANGED_MESSAGE);
      this.destinations.set(
        this.attachedTarget(this.requireProject(projectId), remoteId).repoUrl,
        projectId,
      );
      return Promise.resolve({ updated: true });
    },
    list: async ({ accountId }) => {
      this.assertAccount(accountId);
      return (await this.realProjects(accountId)).map((project) => this.view(project));
    },
    get: async ({ accountId, projectId }) => {
      this.assertAccount(accountId);
      if (!this.projects.has(projectId)) await this.realProjects(accountId);
      const project = this.projects.get(projectId);
      if (!project) throw new Refusal("NOT_FOUND", "NOT_FOUND");
      return this.view(project);
    },
    setDefault: ({ accountId, projectId, version, remoteId }) => {
      this.assertAccount(accountId);
      const project = this.settingsAt(projectId, version);
      const target = this.attachedTarget(project, remoteId);
      for (const remote of project.remotes) remote.isDefault = remote === target;
      project.serial += 1;
      return Promise.resolve({ blockers: [], retirement: null });
    },
    updateBranch: ({ accountId, projectId, version, remoteId, defaultBranch }) => {
      this.assertAccount(accountId);
      const project = this.settingsAt(projectId, version);
      const target = this.attachedTarget(project, remoteId);
      const branch = defaultBranch.trim();
      if (!branch) throw new Refusal("BAD_REQUEST", "Invalid default branch.");
      target.defaultBranch = branch;
      project.serial += 1;
      return Promise.resolve({ blockers: [], retirement: null });
    },
    removalPreflight: ({ accountId, projectId, version, remoteId }) => {
      this.assertAccount(accountId);
      const project = this.settingsAt(projectId, version);
      const target = this.removalTarget(project, remoteId);
      const status = target.state === "retiring" ? target.cleanup : null;
      return Promise.resolve({
        retirement: status?.kind === "manual" ? { recovery: null, ...status } : (status ?? null),
        blockers: this.blockers(project, target),
      });
    },
    reverify: ({ accountId, projectId, remoteId, recoveryVersion }) => {
      this.assertAccount(accountId);
      const project = this.requireProject(projectId);
      const remote = this.attachedTarget(project, remoteId);
      if (remote.conflict === recoveryVersion) {
        delete remote.conflict;
        project.serial += 1;
        return Promise.resolve({ status: "verified" as const });
      }
      throw new Refusal(
        "CONFLICT",
        "This conflict changed. Reload the project before verifying again.",
      );
    },
    remove: ({ accountId, projectId, version, remoteId }) => {
      this.assertAccount(accountId);
      const project = this.settingsAt(projectId, version);
      const target = this.removalTarget(project, remoteId);
      const blockers = this.blockers(project, target);
      if (blockers.length) throw new Refusal("PRECONDITION_FAILED", blockers.join(" "));
      target.isDefault = false;
      if (target.cleanup && target.cleanup.kind !== "settled") {
        if (target.state === "attached") project.serial++;
        target.state = "retiring";
        return Promise.resolve({ blockers: [], retirement: target.cleanup });
      }
      target.state = "retired";
      project.serial += 1;
      return Promise.resolve({ blockers: [], retirement: { kind: "settled" as const } });
    },
    coverage: ({ accountId, projectId, repoUrl }) => {
      this.assertAccount(accountId);
      if (this.coverageFails)
        throw new Refusal("INTERNAL_SERVER_ERROR", INTERNAL_SERVER_ERROR_MESSAGE);
      const coordinates = this.canonical(repoUrl);
      return Promise.resolve(this.connectionFor(coordinates.repoUrl, projectId ?? null, false));
    },
    probe: ({ accountId, projectId, repoUrl }) => {
      this.assertAccount(accountId);
      return Promise.resolve(this.preview(repoUrl, projectId ?? null));
    },
    probeOnboarding: async ({ accountId, repoUrl, revision, step, gitToken }) => {
      this.assertAccount(accountId);
      const canonical = this.canonical(repoUrl).repoUrl;
      const choice = await this.firstRun({ accountId, revision, step, gitToken }, canonical);
      return this.onboardingPreview(canonical, choice, gitToken);
    },
    createForAccount: (input) => this.create(input),
    createOnboarding: (input) => this.createOnboarding(input),
    add: ({ accountId, projectId, version, preview, name }) => {
      this.assertAccount(accountId);
      const project = this.settingsAt(projectId, version);
      const confirmed = this.confirmPreview(preview, projectId);
      const rows = project.remotes.filter((remote) => remote.state !== "retired");
      const normalized = name?.trim().toLowerCase();
      if (normalized !== undefined && !/^[a-z0-9][a-z0-9._-]*$/.test(normalized))
        throw new Refusal("BAD_REQUEST", "Invalid remote name.");
      if (rows.length && !normalized) throw new Refusal("BAD_REQUEST", "Enter a remote name.");
      const { repoUrlKey } = repositoryCoordinates(confirmed.repoUrl);
      if (
        rows.some(
          (row) =>
            row.name === normalized ||
            repositoryCoordinates(row.repoUrl).repoUrlKey === repoUrlKey ||
            row.forgeRepoId === confirmed.forgeRepoId,
        )
      )
        throw new Refusal("CONFLICT", "Remote name or repository already in use.");
      // As the server does: a project with no live remote gets `origin`, whatever was sent.
      const remoteId = this.seedRemote(project, {
        name: rows.length && normalized ? normalized : "origin",
        repoUrl: confirmed.repoUrl,
        defaultBranch: confirmed.defaultBranch,
      });
      return Promise.resolve({ remoteId });
    },
  };

  private blockers(project: FixtureProject, target: FixtureRemote): string[] {
    const others = project.remotes.some(
      (remote) => remote !== target && remote.state === "attached",
    );
    return [...(target.isDefault && others ? [DEFAULT_REMOTE_BLOCKER] : []), ...target.blockers];
  }

  private dispatch(procedure: RemoteProcedure, input: JsonValue | undefined): Promise<object> {
    const handler = this.handlers[procedure] as (input: JsonValue | undefined) => Promise<object>;
    return handler(input);
  }

  private async answer(operation: Operation): Promise<Answer> {
    if (operation.path === "directory.integrationCapabilities" && this.memberOnly) {
      const data: RouterOutputs["directory"]["integrationCapabilities"] = { canManage: false };
      return { kind: "result", data };
    }
    if (
      (operation.path === "directory.integrationCapabilities" &&
        this.unavailable === "permission") ||
      (operation.path === SURFACES_PATH && this.unavailable === "surfaces") ||
      (operation.path === "projectRemotes.get" && this.unavailable === "get")
    ) {
      const shape = errorShape(
        "INTERNAL_SERVER_ERROR",
        INTERNAL_SERVER_ERROR_MESSAGE,
        operation.path,
      );
      this.served.push({
        path: operation.path,
        code: shape.data.code,
        message: shape.message,
        status: shape.data.httpStatus,
      });
      return { kind: "error", shape };
    }
    if (operation.path === SURFACES_PATH) {
      const held = this.surfaceHolds.shift();
      const arrived = { ...this.surfaces };
      if (held) {
        held.fault.arrive();
        await held.fault.released;
        if (held.atArrival) return { kind: "result", data: arrived };
      }
      return { kind: "result", data: { ...this.surfaces } };
    }
    const procedure = remoteProcedure(operation.path.slice(REMOTES_PREFIX.length));
    const fault = procedure ? this.faults.get(procedure)?.shift() : undefined;
    let answer: Answer;
    try {
      if (!procedure)
        throw new Refusal("NOT_FOUND", `No procedure found on path "${operation.path}"`);
      if (fault?.kind === "refuse") throw new Refusal(fault.code, fault.message);
      const data = await this.dispatch(procedure, operation.input);
      answer =
        fault?.kind === "afterCommit"
          ? fault.outcome === "abort"
            ? { kind: "abort" }
            : {
                kind: "error",
                shape: errorShape(
                  "INTERNAL_SERVER_ERROR",
                  INTERNAL_SERVER_ERROR_MESSAGE,
                  operation.path,
                ),
              }
          : { kind: "result", data };
    } catch (error) {
      if (error instanceof Refusal)
        answer = { kind: "error", shape: errorShape(error.code, error.message, operation.path) };
      else if (error instanceof RealRefusal)
        answer = {
          kind: "error",
          shape: { ...error.shape, data: { ...error.shape.data, path: operation.path } },
        };
      else throw error;
    }
    if (fault?.kind === "hold") {
      fault.arrive();
      await fault.released;
      if (fault.outcome === "abort") answer = { kind: "abort" };
    }
    if (answer.kind === "error")
      this.served.push({
        path: operation.path,
        code: answer.shape.data.code,
        message: answer.shape.message,
        status: answer.shape.data.httpStatus,
      });
    return answer;
  }

  /** Sends the real subset of a batch to the server, re-indexed, and returns its items. */
  private async forward(
    route: Route,
    parsed: ReturnType<typeof parseOperations>,
    real: readonly Operation[],
  ): Promise<{ items: JsonValue[]; response: Awaited<ReturnType<Route["fetch"]>> }> {
    const url = new URL(parsed.url);
    url.pathname =
      url.pathname.slice(0, url.pathname.indexOf(TRPC_PREFIX) + TRPC_PREFIX.length) +
      real.map((operation) => operation.path).join(",");
    const inputs: JsonObject = {};
    real.forEach((operation, index) => {
      if (operation.wire !== undefined) inputs[String(index)] = operation.wire;
    });
    if (parsed.type === "query") url.searchParams.set("input", JSON.stringify(inputs));
    const response = await route.fetch({
      url: url.toString(),
      ...(parsed.type === "mutation"
        ? { postData: JSON.stringify(inputs) }
        : { maxRetries: READ_RESET_RETRIES }),
      timeout: REAL_CALL_TIMEOUT_MS,
    });
    const body = (await response.json()) as JsonValue;
    if (!Array.isArray(body) || body.length !== real.length)
      throw new Error(`forwarded batch answered ${JSON.stringify(body)}`);
    return { items: body, response };
  }

  private record(operation: Operation, type: CallEntry["type"]): CallEntry {
    this.seq += 1;
    const entry: CallEntry = {
      seq: this.seq,
      path: operation.path,
      type,
      owner: this.owned(operation.path) ? "fixture" : "real",
      input: operation.input,
    };
    this.calls.push(entry);
    return entry;
  }

  /** Attaches what the page received to each operation of an intercepted request. */
  private async settle(response: Response): Promise<void> {
    const request = this.byRequest.get(response.request());
    if (!request) return;
    let body: JsonValue;
    try {
      body = (await response.json()) as JsonValue;
    } catch {
      // A page torn down mid-response leaves no body to read.
      return;
    }
    const items = request.batch ? (Array.isArray(body) ? body : []) : [body];
    request.entries.forEach((entry, index) => {
      entry.outcome = outcomeOf(items[index]);
    });
  }

  private async handle(route: Route): Promise<void> {
    try {
      const parsed = parseOperations(route.request());
      const entries = parsed.operations.map((operation) => this.record(operation, parsed.type));
      this.byRequest.set(route.request(), { batch: parsed.batch, entries });
      if (!parsed.operations.some((operation) => this.owned(operation.path))) {
        await route.fallback();
        return;
      }
      this.pending += 1;
      try {
        await this.answerRequest(route, parsed);
      } finally {
        this.pending -= 1;
      }
    } catch (error) {
      this.failures.push(
        error instanceof Error ? (error.stack ?? error.message) : "non-Error throw",
      );
      await route.abort().catch(() => undefined);
    }
  }

  private async answerRequest(
    route: Route,
    parsed: ReturnType<typeof parseOperations>,
  ): Promise<void> {
    if (!parsed.batch && parsed.operations.length !== 1)
      throw new Error(`unbatched request for ${String(parsed.operations.length)} paths`);
    const real = parsed.operations.filter((operation) => !this.owned(operation.path));
    const [answers, forwarded] = await Promise.all([
      Promise.all(
        parsed.operations.map((operation) =>
          this.owned(operation.path) ? this.answer(operation) : Promise.resolve(null),
        ),
      ),
      real.length > 0 ? this.forward(route, parsed, real) : Promise.resolve(null),
    ]);
    if (answers.some((answer) => answer?.kind === "abort")) {
      this.aborted += 1;
      await route.abort();
      return;
    }
    let next = 0;
    const items = answers.map((answer) => {
      if (answer && answer.kind !== "abort") return envelope(answer);
      const item = forwarded?.items[next];
      next += 1;
      if (item === undefined) throw new Error("forwarded batch lost an item");
      return item;
    });
    const status = batchStatus(items);
    const json = parsed.batch ? items : (items[0] ?? null);
    if (forwarded) await route.fulfill({ response: forwarded.response, status, json });
    else await route.fulfill({ status, json });
  }
}

type SignalGateWindow = typeof window & {
  __signalGate: {
    hold: (projectId: string) => void;
    received: (type: "workflowChanged" | "projectChanged") => Promise<void>;
    release: () => void;
  };
};

/** Install before navigation. Keep the 200 ms resource flush behind a gate,
 * including timers already scheduled at hold time. HTTP batching stays live. */
export async function installSignalGate(page: Page) {
  await page.addInitScript(() => {
    const timeout = window.setTimeout.bind(window);
    let held: string | undefined;
    const queued: (() => void)[] = [];
    const signals = {
      projectChanged: Promise.withResolvers<undefined>(),
      workflowChanged: Promise.withResolvers<undefined>(),
    };
    window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: string[]) => {
      if (delay !== 200 || typeof fn !== "function") return timeout(fn, delay, ...args);
      return timeout(() => {
        if (held) queued.push(() => fn(...args));
        else fn(...args);
      }, delay);
    }) as typeof window.setTimeout;
    window.WebSocket = class extends WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (new URL(this.url).pathname !== "/ws/user") return;
        this.addEventListener("message", (event: MessageEvent<string | Blob | ArrayBuffer>) => {
          if (!held || typeof event.data !== "string" || !event.data.includes(held)) return;
          const { type, projectId } = JSON.parse(event.data) as {
            type?: string;
            projectId?: string;
          };
          if (projectId !== held || (type !== "workflowChanged" && type !== "projectChanged"))
            return;
          // Cross a task boundary so the application's message handler has run.
          timeout(() => {
            signals[type].resolve(undefined);
          }, 0);
        });
      }
    };
    (window as SignalGateWindow).__signalGate = {
      hold: (id) => {
        held = id;
      },
      received: (type) => signals[type].promise,
      release: () => {
        held = undefined;
        for (const run of queued.splice(0)) run();
      },
    };
  });
  return {
    hold: (id: string) =>
      page.evaluate((id) => {
        (window as SignalGateWindow).__signalGate.hold(id);
      }, id),
    received: (type: "workflowChanged" | "projectChanged") =>
      page.evaluate((type) => (window as SignalGateWindow).__signalGate.received(type), type),
    release: () =>
      page.evaluate(() => {
        (window as SignalGateWindow).__signalGate.release();
      }),
  };
}
