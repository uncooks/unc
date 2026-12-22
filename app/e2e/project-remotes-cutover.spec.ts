import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import { z } from "zod";
import { jsonValueSchema, type JsonValue } from "@/lib/json-value";
import { sealedSecretInputSchema } from "@/lib/sealed-secret";
import type { ProviderOperationType } from "@/server/runtime/protocol";
import { REMOTE_SCENARIO_ENV, cutoverCase } from "./harness/remote-scenarios";
import {
  connectFakeRuntime,
  type FakeProviderOpResults,
  type FakeRuntime,
} from "./helpers/fake-runtime";
import { installUserSocketController, type UserSocketController } from "./helpers/ws-reconnect";
import { loginViaApi, signInThroughForm } from "./helpers/login";
import {
  E2E_INSTANCE_ADMIN_EMAIL,
  openVerificationLink,
  readInvitationToken,
  seedAuthUserAndOrg,
} from "./helpers/seed-auth-user";
import { openAccountSettings, openOrgSettings } from "./helpers/sidebar";
import { createForgeWorkflows } from "./helpers/remote-fixtures";
import { createTrpcClient } from "./helpers/trpc-client";

/**
 * Project remotes against the served router, on a fresh instance of its own
 * (remote scenario `cutover`, Git checks on). Only an instance's first user
 * gets first-run onboarding, so the first case is this instance's first
 * sign-up and the later cases build on what it created.
 *
 * The fake runtime answers forge reads from LIVE_REPOSITORIES only. A read of
 * any other repository, or one pinned to another repository ID, fails the run.
 */
test.describe.configure({ mode: "serial" });
const variant = cutoverCase();
const skipGit = variant.startsWith("skip");
test.use({
  viewport: variant.endsWith("mobile") ? { width: 390, height: 844 } : { width: 1280, height: 900 },
});

/** Deadline for each direct tRPC call this spec makes. */
const API_TIMEOUT_MS = 30_000;
const CASE_TIMEOUT_MS = 300_000;
/** The connect step moves on only after the runtime's socket is up. */
const RUNTIME_CONNECT_TIMEOUT_MS = 30_000;

const PASSWORD = "cutover-password-1";
const ORG_HANDLE = "cutover-org";
const ONBOARDING_SLUG = "onboarding-app";
const FORGE_ORIGIN = "https://github.com";
/** R1: the repository first-run onboarding verifies with a PAT. */
const R1 = `${FORGE_ORIGIN}/fixture-pat-owner/onboarding-app`;
/** R2: the second remote, on the same origin as R3. */
const SECOND = "production_platform_infrastructure";
const R2 = `${FORGE_ORIGIN}/fixture-pat-owner/second-remote`;
/** R3: the repository the selected-projects PAT is granted for. */
const R3 = `${FORGE_ORIGIN}/fixture-pat-owner/selected-grant`;
const ONBOARDING_PAT = "ghp_cutoverOnboardingFixture0001";
const SELECTED_PAT = "ghp_cutoverSelectedGrantFixture0002";
const URL_SECRET = "cutover-url-secret-must-not-leave";
const PAT_OWNER = { userId: "4242", login: "fixture-pat-owner", email: null };
const ENVELOPE_PROCEDURES = ["projectRemotes.probeOnboarding", "projectRemotes.createOnboarding"];

interface LiveRepository {
  gitProvider: "github";
  repoId: string;
  defaultBranch: string;
}
const LIVE_REPOSITORIES: ReadonlyMap<string, LiveRepository> = new Map([
  [R1, { gitProvider: "github", repoId: "201", defaultBranch: "main" }],
  [R2, { gitProvider: "github", repoId: "202", defaultBranch: "main" }],
  [R3, { gitProvider: "github", repoId: "203", defaultBranch: "release" }],
]);

/** Pinned (`expectedRepositoryId`) reads and branch checks need these; the fake answers each kind. */
const READ_CAPABILITIES = [
  "repository-bound-reads-v1",
  "repository-editor-reads-v1",
  "repository-bound-branches-v1",
  "settings-branch-proof-v1",
  "git-remote-read-v1",
];

/** Branches that exist on every live repository; any other is missing. */
const KNOWN_BRANCHES: ReadonlySet<string> = new Set(["main", "release", "feature/alpha"]);

/** Every forge read the fake runtime answered, in arrival order. */
const commandLog: {
  op: ProviderOperationType;
  repoUrl: string;
  branch?: string;
  expectedRepositoryId?: string;
}[] = [];
/** Project A of the selected-projects case; the branch case edits its remaining remote. */
let historyPin:
  | { finalTask: string; taskId: string; remoteId: string; integrationId: string }
  | undefined;
let grantedProject: string | null = null;
let runtimeAuth: { id: string; apiKey: string } | undefined;

function liveRepository(
  op: ProviderOperationType,
  repoUrl: string,
  expectedRepositoryId?: string,
  branch?: string,
): LiveRepository & { repoUrl: string } {
  commandLog.push({
    op,
    repoUrl,
    ...(branch === undefined ? {} : { branch }),
    ...(expectedRepositoryId === undefined ? {} : { expectedRepositoryId }),
  });
  const row = LIVE_REPOSITORIES.get(repoUrl);
  if (!row) throw new Error(`ProviderOp.${op} reached an unknown repository: ${repoUrl}`);
  if (expectedRepositoryId !== undefined && expectedRepositoryId !== row.repoId)
    throw new Error(
      `ProviderOp.${op} pinned ${repoUrl} to repository ${expectedRepositoryId}, but it is ${row.repoId}`,
    );
  return { ...row, repoUrl };
}

let denyVerify = true;
const PROVIDER_OPS: FakeProviderOpResults = {
  probe: (command) => {
    const row = liveRepository(command.op.type, command.repoUrl, command.op.expectedRepositoryId);
    return {
      ok: true,
      value: { gitProvider: row.gitProvider, defaultBranch: row.defaultBranch, repoId: row.repoId },
    };
  },
  verifyGitPatRepository: (command) => {
    if (denyVerify) return { ok: true, value: { denied: "write_denied" } };
    const row = liveRepository(command.op.type, command.repoUrl, command.op.expectedRepositoryId);
    return {
      ok: true,
      value: {
        gitProvider: row.gitProvider,
        repoId: row.repoId,
        repoUrl: row.repoUrl,
        owner: PAT_OWNER,
        expiresAt: null,
        membershipExpiresAt: null,
      },
    };
  },
  validateCredentials: (command) => {
    const row = liveRepository(command.op.type, command.repoUrl);
    return { ok: true, value: { login: PAT_OWNER.login, email: null, repoId: row.repoId } };
  },
  branch_rules: (command) => {
    liveRepository(command.op.type, command.repoUrl, command.op.expectedRepositoryId);
    return { ok: true, value: { requiresSignedCommits: false } };
  },
  checkBranch: (command) => {
    // A branch is proven on one exact repository, never on whatever the URL names now.
    if (command.op.expectedRepositoryId === undefined)
      throw new Error(`ProviderOp.checkBranch for ${command.repoUrl} carried no repository pin`);
    liveRepository(
      command.op.type,
      command.repoUrl,
      command.op.expectedRepositoryId,
      command.op.branch,
    );
    return { ok: true, value: { exists: KNOWN_BRANCHES.has(command.op.branch) } };
  },
  deleteWebhook: (command) => {
    const row = liveRepository(command.op.type, command.repoUrl, command.op.expectedRepositoryId);
    if (
      command.op.expectedRepositoryId !== row.repoId ||
      command.op.webhookId !== `fixture-hook-${row.repoId}`
    )
      throw Error("Unexpected hook deletion");
    return { ok: true, value: null };
  },
  registerWebhook: (command) => {
    if (!command.op.expectedRepositoryId) throw new Error("Missing hook repository pin");
    const row = liveRepository(command.op.type, command.repoUrl, command.op.expectedRepositoryId);
    return { ok: true, value: { id: `fixture-hook-${row.repoId}` } };
  },
};

/** The forge reads answered for `repoUrl` since log position `since`. */
function forgeOps(repoUrl: string, since = 0): ProviderOperationType[] {
  return commandLog
    .slice(since)
    .filter((entry) => entry.repoUrl === repoUrl)
    .map((entry) => entry.op);
}

type TrpcClient = ReturnType<typeof createTrpcClient>;

function appBaseURL(): string {
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error("Playwright baseURL is not set");
  return baseURL;
}

function deadline() {
  return { signal: AbortSignal.timeout(API_TIMEOUT_MS) };
}

async function signedInClient(page: Page): Promise<TrpcClient> {
  const cookies = await page.context().cookies();
  return createTrpcClient(appBaseURL(), cookies.map((c) => `${c.name}=${c.value}`).join("; "));
}

interface SentRequest {
  url: string;
  body: string;
  procedures: string[];
}
interface ProcedureCall {
  procedure: string;
  input: JsonValue;
}
const TRPC_PREFIX = "/api/trpc/";
const trpcBatchSchema = z.record(z.string(), jsonValueSchema);

function trpcProcedures(url: string): string[] {
  const { pathname } = new URL(url);
  return pathname.startsWith(TRPC_PREFIX)
    ? decodeURIComponent(pathname.slice(TRPC_PREFIX.length)).split(",")
    : [];
}

function toSent(request: Request): SentRequest {
  return {
    url: request.url(),
    body: request.postData() ?? "",
    procedures: trpcProcedures(request.url()),
  };
}

/** A passive log of every request the page sends; nothing is intercepted. */
function recordRequests(page: Page): SentRequest[] {
  const sent: SentRequest[] = [];
  page.on("request", (request) => {
    sent.push(toSent(request));
  });
  return sent;
}

function parseJson(raw: string): JsonValue {
  try {
    return jsonValueSchema.parse(JSON.parse(raw));
  } catch {
    return raw;
  }
}

/**
 * Each tRPC procedure in a request with its own serialized input. A body that
 * is not JSON is attributed whole to every procedure in the request.
 */
function procedureCalls(request: SentRequest): ProcedureCall[] {
  if (request.procedures.length === 0) return [];
  const url = new URL(request.url);
  const raw = request.body !== "" ? request.body : (url.searchParams.get("input") ?? "null");
  const input = parseJson(raw);
  if (typeof input === "string" || url.searchParams.get("batch") !== "1")
    return request.procedures.map((procedure) => ({ procedure, input }));
  const batch = trpcBatchSchema.parse(input);
  return request.procedures.map((procedure, index) => ({
    procedure,
    input: batch[String(index)] ?? null,
  }));
}

/** The serialized input `request` carried for `procedure`. */
function sentInput(request: Request, procedure: string): JsonValue {
  const call = procedureCalls(toSent(request)).find((entry) => entry.procedure === procedure);
  if (!call) throw new Error(`${procedure} is not in ${request.url()}`);
  return call.input;
}

function waitForProcedure(page: Page, procedure: string): Promise<Request> {
  return page.waitForRequest((request) => trpcProcedures(request.url()).includes(procedure));
}

function carries(request: SentRequest, secret: string): boolean {
  return request.url.includes(secret) || request.body.includes(secret);
}

function browserStorage(page: Page): Promise<string> {
  return page.evaluate(() =>
    JSON.stringify({
      local: Object.entries(localStorage),
      session: Object.entries(sessionStorage),
    }),
  );
}

function toast(page: Page, text: string): Locator {
  return page.locator("[data-sonner-toast]").filter({ hasText: text });
}

const onboardingProbeCall = z.object({
  json: z.object({
    repoUrl: z.string(),
    step: z.enum(["git", "project"]),
    gitToken: sealedSecretInputSchema,
  }),
});
const onboardingCreateCall = z.object({
  json: z.object({
    slug: z.string(),
    gitToken: sealedSecretInputSchema,
    preview: z.object({
      repoUrl: z.string(),
      forgeRepoId: z.string(),
      defaultBranch: z.string(),
    }),
  }),
});

interface Journey {
  accountId: string;
  projectId: string;
  onboardingPatId: string;
}
let journey: Journey | null = null;
let runtime: FakeRuntime | null = null;

function requireJourney(): { journey: Journey; runtime: FakeRuntime } {
  if (!journey || !runtime) throw new Error("First-run onboarding did not complete");
  return { journey, runtime };
}

interface ExpectedRemote {
  name: string;
  repoUrl: string;
  forgeRepoId: string;
  isDefault: boolean;
}

/** The project's attached remotes as the server reports them, each on `integrationId`. */
async function expectAttached(
  client: TrpcClient,
  owner: { accountId: string; projectId: string },
  expected: ExpectedRemote[],
  integrationId: string,
) {
  const view = await client.projectRemotes.get.query(owner, deadline());
  const attached = view.remotes
    .filter((remote) => remote.state === "attached")
    .toSorted((a, b) => a.name.localeCompare(b.name));
  expect(
    attached.map(({ name, repoUrl, forgeRepoId, isDefault }) => ({
      name,
      repoUrl,
      forgeRepoId,
      isDefault,
    })),
  ).toEqual(expected);
  for (const remote of attached)
    expect(remote.connection).toMatchObject({ kind: "pat", integrationId, ready: true });
  return view;
}

async function openRemotes(page: Page, projectId: string): Promise<Locator> {
  await page.goto(`/home?projectId=${projectId}&settings=general`);
  const section = page.getByTestId("project-remotes-section");
  await expect(section).toBeVisible();
  return section;
}

async function orgSettings(page: Page, tab: "projects" | "settings") {
  await page.goto("/home");
  if (!variant.endsWith("mobile")) return openOrgSettings(page, ORG_HANDLE, tab);
  await page.getByRole("button", { name: /^Open navigation/ }).click();
  await openOrgSettings(page, ORG_HANDLE);
  if (tab === "settings") {
    await page.getByRole("combobox", { name: "Settings section" }).click();
    await page.getByRole("option", { name: "Settings", exact: true }).click();
  }
}

const SURVIVING_ORG = "surviving-org";

async function openOrganizations(page: Page) {
  await page.goto("/home");
  if (variant.endsWith("mobile")) {
    await page.getByRole("button", { name: /^Open navigation/ }).click();
    await openAccountSettings(page);
    await page.getByRole("combobox", { name: "Settings section" }).click();
    await page.getByRole("option", { name: "Organizations", exact: true }).click();
  } else await openAccountSettings(page, "organizations");
  const organizations = page.getByTestId("account-org-row");
  // The pane header renders even if the list is loading or failed.
  await expect(organizations.filter({ hasText: SURVIVING_ORG })).toBeVisible();
  return organizations.filter({ hasText: ORG_HANDLE });
}

async function deletionScreens(page: Page, client: TrpcClient, accountId: string, first: string) {
  const disposable = await createRepoLessProject(page, client, accountId, "disposable");
  for (const accountDeletion of [false, true]) {
    const projectId = accountDeletion ? first : disposable;
    const target = accountDeletion
      ? { accountId, accountDeletion: true as const }
      : { accountId, projectId };
    const { leaseId } = await client.e2e.holdProjectDispatchLease.mutate({
      accountId,
      projectId,
      leaseMs: 600000,
    });
    const requests = recordRequests(page);
    if (accountDeletion) {
      expect(await client.e2e.runProjectDeletionCompletion.mutate(target)).toEqual({
        ran: false,
        deleted: false,
      });
      await client.account.create.mutate({ slug: SURVIVING_ORG });
      await orgSettings(page, "settings");
      await page.getByTestId("org-delete-start").click();
      await page.getByTestId("org-delete-confirm-input").fill(ORG_HANDLE);
      await page.getByTestId("org-delete-submit").click();
      await expect(toast(page, "Organization is being deleted")).toBeVisible();
      const organization = await openOrganizations(page);
      await expect(organization.getByTestId("account-org-deleting")).toHaveText("Deleting…");
    } else {
      await orgSettings(page, "projects");
      await page.getByTestId(`org-project-delete-${projectId}`).click();
      await page.getByTestId("org-project-delete-confirm").click();
      await expect(page.getByTestId(`org-project-deleting-${projectId}`)).toHaveText("Deleting…");
    }
    await client.e2e.releaseProjectDispatchLease.mutate({ ...target, projectId, leaseId });
    expect(await client.e2e.runProjectDeletionCompletion.mutate(target)).toEqual({
      ran: true,
      deleted: true,
    });
    expect(
      requests
        .flatMap(procedureCalls)
        .filter(
          (c) => c.procedure === (accountDeletion ? "account.delete" : "project.deleteForAccount"),
        ),
    ).toHaveLength(1);
    if (accountDeletion) {
      await expect(await openOrganizations(page)).toHaveCount(0);
      expect((await client.account.listMine.query()).map((row) => row.id)).not.toContain(accountId);
    } else {
      await orgSettings(page, "projects");
      await expect(page.getByTestId(`org-project-row-${first}`)).toBeVisible();
      await expect(page.getByTestId(`org-project-row-${projectId}`)).toHaveCount(0);
    }
  }
}

async function blockedRemoval(page: Page, name: string, reason: RegExp) {
  await page.getByTestId(`project-remote-remove-${name}`).click();
  await expect(page.getByTestId("project-remote-remove-blockers")).toContainText(reason);
  await expect(page.getByTestId("project-remote-remove-submit")).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("project-remote-remove-dialog")).toBeHidden();
}

async function removeRemote(
  page: Page,
  client: TrpcClient,
  ref: { accountId: string; projectId: string; remoteId: string },
  name: string,
  socket?: UserSocketController,
) {
  await client.e2e.runRemoteCleanup.mutate({ ...ref, phase: "registered" });
  // Cancellation commits before its terminal effects drain. The dialog checks once on open.
  const version = (
    await client.projectRemotes.get.query({ accountId: ref.accountId, projectId: ref.projectId })
  ).version;
  await expect
    .poll(
      async () =>
        (await client.projectRemotes.removalPreflight.query({ ...ref, version })).blockers,
    )
    .toEqual([]);
  await page.getByTestId(`project-remote-remove-${name}`).click();
  await page.getByTestId("project-remote-remove-submit").click();
  await expect(page.getByTestId("project-remote-remove-dialog")).toBeHidden();
  const retirement = page.getByTestId("project-remote-retirement");
  await expect(retirement).toBeVisible();
  // A miss must leave the real work immediately claimable.
  await expect(
    client.e2e.runRemoteCleanup.mutate({ ...ref, remoteId: "absent", phase: "retiring" }),
  ).rejects.toThrow("Expected retiring hook");
  if (socket) {
    await expect(retirement).toContainText("Hook cleanup pending");
    const resume = Promise.withResolvers<undefined>();
    await socket.disconnect(resume.promise);
    try {
      await client.e2e.runRemoteCleanup.mutate({ ...ref, phase: "retiring" });
      await expect(retirement).toContainText("Hook cleanup pending");
    } finally {
      resume.resolve(undefined);
    }
    const mark = commandLog.length;
    const recovery = recordRequests(page);
    await socket.waitForAutoReconnect();
    await expect(retirement).toContainText("Hook cleanup complete.");
    const reads = recovery.flatMap((r) => r.procedures);
    expect(reads).toContain("projectRemotes.removalPreflight");
    expect(reads).not.toContain("projectRemotes.remove");
    expect(commandLog.slice(mark)).toEqual([]);
  } else {
    await client.e2e.runRemoteCleanup.mutate({ ...ref, phase: "retiring" });
    await retirement.getByRole("button", { name: "Check again" }).click();
  }
  await expect(retirement).toContainText("Hook cleanup complete.");
  await retirement.getByRole("button", { name: "Finish removal" }).click();
  await expect(retirement).toBeHidden();
}

async function openNewProject(page: Page): Promise<void> {
  await orgSettings(page, "projects");
  await page.getByTestId("org-add-project").click();
}

/** New project with Connect a repository off; returns its ID. */
async function createRepoLessProject(
  page: Page,
  client: TrpcClient,
  accountId: string,
  slug: string,
): Promise<string> {
  await openNewProject(page);
  const connect = page.getByTestId("new-project-connect-repository");
  await expect(connect).toBeChecked();
  await connect.click();
  await expect(connect).not.toBeChecked();
  await expect(page.getByTestId("new-project-repo")).toHaveCount(0);
  await page.getByTestId("new-project-slug").fill(slug);
  await page.getByTestId("new-project-save").click();
  await expect(toast(page, "Project created")).toBeVisible();
  const row = page.locator('[data-testid^="org-project-row-"]').filter({ hasText: slug });
  await expect(row).toBeVisible();
  const projectId = (await row.getAttribute("data-testid"))?.replace("org-project-row-", "");
  if (!projectId) throw new Error(`New project ${slug} has no row`);
  await page.keyboard.press("Escape");
  const view = await client.projectRemotes.get.query({ accountId, projectId }, deadline());
  expect(view.remotes).toEqual([]);
  return projectId;
}

test.beforeAll(() => {
  if (process.env[REMOTE_SCENARIO_ENV] !== "cutover")
    throw new Error(
      `${REMOTE_SCENARIO_ENV} must be "cutover": this spec needs its own fresh server.`,
    );
  if (process.env.UNC_E2E_REAL_GIT !== "1")
    throw new Error("UNC_E2E_REAL_GIT must be 1: this spec proves real forge reads.");
});

test.afterAll(async () => {
  // Fails the run when any forge read hit an unknown or mismatched repository.
  await runtime?.close();
});

test(`first-run ${variant} completes once`, async ({ page, request }) => {
  test.setTimeout(CASE_TIMEOUT_MS);
  const sent = recordRequests(page);
  const anonymous = createTrpcClient(appBaseURL());
  expect((await anonymous.bootstrap.status.query(undefined, deadline())).isFirstRun).toBe(true);

  await page.goto("/onboarding");
  await expect(page.getByTestId("onboarding-email")).toBeEditable();
  await page.getByTestId("onboarding-email").fill(E2E_INSTANCE_ADMIN_EMAIL);
  await page.getByTestId("onboarding-password").fill(PASSWORD);
  await page.getByTestId("onboarding-register-submit").click();
  await expect(page.getByTestId("onboarding-verification-sent")).toBeVisible();
  await openVerificationLink(request, E2E_INSTANCE_ADMIN_EMAIL);
  await page.goto("/login");
  await signInThroughForm(page, { email: E2E_INSTANCE_ADMIN_EMAIL, password: PASSWORD });
  await expect(page).toHaveURL(/\/onboarding$/);
  await expect(page.getByTestId("onboarding-org-handle")).toBeEditable();
  await page.getByTestId("onboarding-org-handle").fill(ORG_HANDLE);
  await page.getByTestId("onboarding-register-submit").click();
  await expect(page.getByRole("heading", { name: "Create a runtime" })).toBeVisible();

  const client = await signedInClient(page);
  const accountId = (await client.bootstrap.status.query(undefined, deadline())).progress
    ?.accountId;
  if (!accountId) throw new Error("Onboarding created no organization");

  await page.getByTestId("settings-runtime-name").fill("Cutover runtime");
  await page.getByTestId("settings-runtime-submit").click();
  const apiKeyField = page.getByTestId("settings-runtime-api-key");
  await expect(apiKeyField).toBeVisible();
  runtimeAuth = {
    id: await page.getByTestId("settings-runtime-id").inputValue(),
    apiKey: await apiKeyField.inputValue(),
  };
  runtime = await connectFakeRuntime(client, appBaseURL(), {
    created: runtimeAuth,
    ackCommands: true,
    capabilities: READ_CAPABILITIES,
    results: { ProviderOp: PROVIDER_OPS },
  });
  await expect(page.getByRole("heading", { name: "Connect Git", exact: true })).toBeVisible({
    timeout: RUNTIME_CONNECT_TIMEOUT_MS,
  });

  if (skipGit) {
    await page.getByTestId("onboarding-git-skip").click();
    await page.getByTestId("new-project-slug").fill("no-git");
    await page.getByTestId("new-project-save").click();
    await expect(page).toHaveURL(new RegExp(`/${ORG_HANDLE}/no-git$`));
    expect((await client.bootstrap.status.query()).progress).toBeNull();
    expect(await client.projectRemotes.list.query({ accountId })).toMatchObject([{ remotes: [] }]);
    expect(await client.accountGitPat.list.query({ accountId })).toEqual([]);
    expect(commandLog).toEqual([]);
    const [first] = await client.project.listForAccount.query({ accountId });
    if (!first) throw Error("Missing first project");
    await deletionScreens(page, client, accountId, first.id);
    return;
  }
  // The pasted credential never leaves the browser; R1 is what the form keeps.
  await page
    .getByTestId("onboarding-repo-url")
    .fill(`https://fixture-pat-owner:${URL_SECRET}@github.com/fixture-pat-owner/onboarding-app`);
  const patSwitch = page.getByRole("switch", {
    name: "Personal access token",
    exact: true,
    includeHidden: true,
  });
  await patSwitch.click();
  await expect(patSwitch).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("onboarding-token").fill(ONBOARDING_PAT + "denied");
  const gitContinue = page.getByTestId("onboarding-git-continue");
  await expect(gitContinue).toBeEnabled();
  const refused = page.waitForResponse((r) => r.url().includes("projectRemotes.probeOnboarding"));
  await gitContinue.click();
  expect((await refused).ok()).toBe(false);
  await expect(page.getByTestId("onboarding-token")).toHaveValue("");
  await page.getByTestId("onboarding-token").fill(ONBOARDING_PAT);
  await expect(gitContinue).toBeEnabled();
  expect((await client.bootstrap.status.query()).progress?.step).toBe("git");
  expect(await client.projectRemotes.list.query({ accountId })).toEqual([]);
  denyVerify = false;
  const gitProbeSent = waitForProcedure(page, "projectRemotes.probeOnboarding");
  await gitContinue.click();
  const gitProbe = onboardingProbeCall.parse(
    sentInput(await gitProbeSent, "projectRemotes.probeOnboarding"),
  ).json;
  expect(gitProbe).toMatchObject({
    repoUrl: R1,
    step: "git",
    gitToken: { last4: ONBOARDING_PAT.slice(-4) },
  });
  expect(gitProbe.gitToken.envelope.bind).toMatchObject({
    purpose: "git-token",
    target: FORGE_ORIGIN,
  });
  const envelopeCt = gitProbe.gitToken.envelope.ct;
  await expect(page.getByRole("heading", { name: "Create your first project" })).toBeVisible();
  await expect(page.getByTestId("new-project-slug")).toHaveValue(ONBOARDING_SLUG);

  const progress = (await client.bootstrap.status.query(undefined, deadline())).progress;
  expect(progress?.draft).toMatchObject({
    repoUrl: R1,
    connectRepository: true,
    slug: ONBOARDING_SLUG,
    source: "pat",
  });
  const draft = JSON.stringify(progress?.draft);
  const stagedStorage = await browserStorage(page);
  for (const secret of [ONBOARDING_PAT, envelopeCt, URL_SECRET]) {
    expect(draft).not.toContain(secret);
    expect(stagedStorage).not.toContain(secret);
  }
  expect(draft).not.toContain("envelope");

  const createSent = waitForProcedure(page, "projectRemotes.createOnboarding");
  await page.getByTestId("new-project-save").click();
  const createInput = onboardingCreateCall.parse(
    sentInput(await createSent, "projectRemotes.createOnboarding"),
  ).json;
  expect(createInput).toMatchObject({
    slug: ONBOARDING_SLUG,
    preview: { repoUrl: R1, forgeRepoId: "201", defaultBranch: "main" },
  });
  expect(createInput.gitToken).toEqual(gitProbe.gitToken);
  await expect(page).toHaveURL(new RegExp(`/${ORG_HANDLE}/${ONBOARDING_SLUG}$`));

  // Completed exactly once.
  const status = await client.bootstrap.status.query(undefined, deadline());
  expect(status.isFirstRun).toBe(false);
  expect(status.progress).toBeNull();
  const calls = sent.flatMap(procedureCalls);
  expect(calls.filter((call) => call.procedure === "projectRemotes.createOnboarding")).toHaveLength(
    1,
  );
  const projects = await client.project.listForAccount.query({ accountId }, deadline());
  expect(projects.map((project) => project.slug)).toEqual([ONBOARDING_SLUG]);
  const projectId = projects[0]?.id;
  if (!projectId) throw new Error("Onboarding created no project");

  // The origin remote, on the onboarding PAT granted to this project.
  const pats = await client.accountGitPat.list.query({ accountId }, deadline());
  expect(pats).toHaveLength(1);
  const patId = pats[0]?.id;
  if (!patId) throw new Error("Onboarding stored no account PAT");
  const view = await expectAttached(
    client,
    { accountId, projectId },
    [{ name: "origin", repoUrl: R1, forgeRepoId: "201", isDefault: true }],
    patId,
  );
  const origin = view.remotes.find((remote) => remote.name === "origin");
  if (!origin) throw new Error("Onboarding attached no origin remote");
  expect(origin).toMatchObject({
    gitProvider: "github",
    origin: FORGE_ORIGIN,
    defaultBranch: "main",
  });
  expect(view.defaultRemoteId).toBe(origin.id);
  const stored = await client.accountGitPat.get.query(
    { accountId, integrationId: patId },
    deadline(),
  );
  expect(stored).toMatchObject({
    gitProvider: "github",
    origin: FORGE_ORIGIN,
    owner: { login: PAT_OWNER.login },
    secretLast4: ONBOARDING_PAT.slice(-4),
    accessMode: "selected_projects",
    grantedProjectIds: [projectId],
  });
  expect(stored.coverage.map(({ repoUrl, forgeRepoId }) => ({ repoUrl, forgeRepoId }))).toEqual([
    { repoUrl: R1, forgeRepoId: "201" },
  ]);
  expect(await client.accountGitPat.listForProject.query({ projectId }, deadline())).toEqual([
    { id: patId, gitProvider: "github", remoteIds: [origin.id] },
  ]);

  // The token left the browser only sealed, and only to the two procedures that take it.
  for (const secret of [ONBOARDING_PAT, URL_SECRET])
    expect(sent.filter((sentRequest) => carries(sentRequest, secret))).toEqual([]);
  expect(
    sent.filter(
      (sentRequest) => sentRequest.procedures.length === 0 && carries(sentRequest, envelopeCt),
    ),
  ).toEqual([]);
  expect(
    new Set(
      calls
        .filter((call) => JSON.stringify(call.input).includes(envelopeCt))
        .map((call) => call.procedure),
    ),
  ).toEqual(new Set(ENVELOPE_PROCEDURES));
  const finalStorage = await browserStorage(page);
  for (const secret of [ONBOARDING_PAT, envelopeCt, URL_SECRET])
    expect(finalStorage).not.toContain(secret);

  journey = { accountId, projectId, onboardingPatId: patId };
});

test("onboarding verification reached the runtime: the Git bypass is off", () => {
  test.skip(skipGit, "PAT journey only");
  const { runtime: fake } = requireJourney();
  expect(forgeOps(R1)).toEqual(expect.arrayContaining(["probe", "verifyGitPatRepository"]));
  expect(commandLog.every((entry) => LIVE_REPOSITORIES.has(entry.repoUrl))).toBe(true);
  expect(JSON.stringify(fake.commands())).not.toContain(ONBOARDING_PAT);
});

test("Selected PAT coverage, task pins, Forge and removal blockers", async ({ page }) => {
  test.skip(skipGit, "PAT journey only");
  test.setTimeout(CASE_TIMEOUT_MS);
  const {
    journey: { accountId },
    runtime: fake,
  } = requireJourney();
  await page.goto("/login");
  await signInThroughForm(page, { email: E2E_INSTANCE_ADMIN_EMAIL, password: PASSWORD });
  await page.waitForURL(/\/home$/);
  const client = await signedInClient(page);

  const projectA = await createRepoLessProject(page, client, accountId, "grant-a");
  grantedProject = projectA;
  const projectB = await createRepoLessProject(page, client, accountId, "grant-b");

  const grantMark = commandLog.length;
  const existing = await client.accountGitPat.list.query({ accountId });
  await openNewProject(page);
  await page.getByTestId("new-project-repo").fill(R3);
  await expect(page.getByTestId("new-project-coverage-blocked")).toBeVisible();
  await page.getByTestId("new-project-coverage-open-integrations").click();
  await page.getByTestId("settings-add-integration").click();
  await page.getByTestId("settings-add-git-pat").click();
  const patForm = page.getByTestId("settings-git-pat-form");
  await patForm.getByTestId("settings-git-pat-token").fill(SELECTED_PAT);
  const urls = patForm.getByTestId("settings-git-pat-repo-url");
  await urls.first().fill(R3);
  await patForm.getByTestId("settings-git-pat-add-repo").click();
  await urls.nth(1).fill(R2);
  await patForm.getByTestId("settings-git-pat-verify").click();
  await expect(patForm.getByTestId("settings-git-pat-verified")).toContainText(PAT_OWNER.login);
  await patForm.getByText("grant-a", { exact: true }).click();
  await expect(patForm.getByTestId("settings-git-pat-add-count")).toContainText("1 of");
  await patForm.getByTestId("settings-git-pat-submit").click();
  await expect(patForm).toBeHidden();
  const added = (await client.accountGitPat.list.query({ accountId })).filter(
    (pat) => !existing.some((row) => row.id === pat.id),
  );
  expect(added).toHaveLength(1);
  const selectedPat = added[0];
  if (!selectedPat) throw Error("Missing PAT");
  const selectedPatId = selectedPat.id;
  expect(forgeOps(R3, grantMark)).toContain("verifyGitPatRepository");
  expect(forgeOps(R2, grantMark)).toContain("verifyGitPatRepository");
  expect(
    await client.accountGitPat.get.query({ accountId, integrationId: selectedPatId }, deadline()),
  ).toMatchObject({ accessMode: "selected_projects", grantedProjectIds: [projectA] });

  // The grant, not the repository, decides coverage.
  const coverage = (projectId?: string) =>
    client.projectRemotes.coverage.query(
      { accountId, repoUrl: R3, ...(projectId ? { projectId } : {}) },
      deadline(),
    );
  expect(await coverage(projectA)).toMatchObject({
    kind: "pat",
    integrationId: selectedPatId,
    ready: true,
  });
  for (const outside of [await coverage(projectB), await coverage()]) {
    expect(outside.ready).toBe(false);
    expect(outside.integrationId).not.toBe(selectedPatId);
  }
  const owner = { accountId, projectId: projectA };

  // Attach R3 to A.
  let section = await openRemotes(page, projectA);
  await expect(section.getByTestId("project-repo-less-note")).toBeVisible();
  await section.getByTestId("project-remote-attach-open").click();
  const attachForm = page.getByTestId("project-remote-form");
  await expect(attachForm.getByTestId("project-remote-name")).toHaveCount(0);
  await attachForm.getByTestId("project-remote-url-input").fill(R3);
  await expect(attachForm.getByTestId("project-remote-coverage")).toBeVisible();
  const attachMark = commandLog.length;
  await attachForm.getByTestId("project-remote-submit").click();
  await expect(toast(page, "Repository attached")).toBeVisible();
  expect(forgeOps(R3, attachMark)).toEqual(
    expect.arrayContaining(["probe", "verifyGitPatRepository"]),
  );
  await expect(section.getByTestId("project-remote-url")).toHaveText(R3);
  section = await openRemotes(page, projectA);
  await expect(section.getByTestId("project-remote-url")).toHaveText(R3);
  await expectAttached(
    client,
    owner,
    [{ name: "origin", repoUrl: R3, forgeRepoId: "203", isDefault: true }],
    selectedPatId,
  );

  // Add R2 as a second remote.
  await section.getByTestId("project-remote-edit").click();
  const repository = page.getByTestId("project-remote-repository");
  await expect(repository.getByTestId("project-remote-row-origin")).toBeVisible();
  await repository.getByTestId("project-remote-name").fill(SECOND);
  await repository.getByTestId("project-remote-url-input").fill(R2);
  await expect(repository.getByTestId("project-remote-coverage")).toBeVisible();
  const addMark = commandLog.length;
  await repository.getByTestId("project-remote-submit").click();
  await expect(toast(page, "Remote added")).toBeVisible();
  expect(forgeOps(R2, addMark)).toEqual(
    expect.arrayContaining(["probe", "verifyGitPatRepository"]),
  );
  await expect(section.getByTestId(`project-remote-row-${SECOND}`)).toBeVisible();
  section = await openRemotes(page, projectA);
  await expect(section.getByTestId("project-remote-row-origin")).toContainText("Default");
  await expect(section.getByTestId("project-remote-set-default-origin")).toHaveCount(0);
  await expect(section.getByTestId(`project-remote-set-default-${SECOND}`)).toBeVisible();
  const viewport = page.viewportSize();
  if (!viewport) throw Error("Missing viewport");
  await page.setViewportSize({ width: 640, height: 900 });
  const row = section.getByTestId(`project-remote-row-${SECOND}`);
  const name = row.getByText(SECOND, { exact: true });
  await expect(name).toBeVisible();
  const nameBox = await name.boundingBox();
  const actionBox = await row.getByRole("button", { name: "Set default" }).boundingBox();
  if (!nameBox || !actionBox) throw Error("Missing repository row");
  expect(
    nameBox.x + nameBox.width <= actionBox.x || nameBox.y + nameBox.height <= actionBox.y,
  ).toBe(true);
  await page.setViewportSize(viewport);
  await expectAttached(
    client,
    owner,
    [
      { name: "origin", repoUrl: R3, forgeRepoId: "203", isDefault: true },
      { name: SECOND, repoUrl: R2, forgeRepoId: "202", isDefault: false },
    ],
    selectedPatId,
  );

  await blockedRemoval(page, "origin", /another default/);
  await createForgeWorkflows(client, projectA);
  const api = client.projectRemotes;
  const initial = await api.get.query(owner);
  if (!initial.defaultRemoteId) throw Error("No default");
  const { options } = await api.forgeAutomation.query({
    ...owner,
    remoteId: initial.defaultRemoteId,
  });
  const workflow = options.workflows.find((w) => !w.isCollabWorkflow);
  if (!workflow) throw Error("Missing code workflow");
  const draft = async (slug: string) =>
    (
      await client.task.create.mutate({
        projectId: projectA,
        workflowId: workflow.id,
        slug,
        title: slug,
        content: slug,
        requirePlanApproval: false,
        deliverable: "code",
      })
    ).id;
  const prior = await draft("old-pin");
  const setup = (taskId: string) =>
    client.task.repositorySetup.query({ projectId: projectA, taskId });
  expect(await setup(prior)).toMatchObject({
    remoteId: initial.defaultRemoteId,
    baseBranch: "release",
  });
  // Make R2 the default.
  await section.getByTestId(`project-remote-set-default-${SECOND}`).click();
  await expect(section.getByTestId(`project-remote-set-default-${SECOND}`)).toHaveCount(0);
  await expect(section.getByTestId("project-remote-set-default-origin")).toBeVisible();
  section = await openRemotes(page, projectA);
  await expect(section.getByTestId(`project-remote-row-${SECOND}`)).toContainText("Default");
  await expect(section.getByTestId(`project-remote-set-default-${SECOND}`)).toHaveCount(0);
  await expect(section.getByTestId("project-remote-set-default-origin")).toBeVisible();
  const twoRemotes = await expectAttached(
    client,
    owner,
    [
      { name: "origin", repoUrl: R3, forgeRepoId: "203", isDefault: false },
      { name: SECOND, repoUrl: R2, forgeRepoId: "202", isDefault: true },
    ],
    selectedPatId,
  );
  expect(twoRemotes.defaultRemoteId).toBe(
    twoRemotes.remotes.find((remote) => remote.name === SECOND)?.id,
  );

  async function grantTo(projectIds: string[]) {
    const { lifecycleRevision, accessRevision } = await client.accountGitPat.get.query(
      { accountId, integrationId: selectedPatId },
      deadline(),
    );
    await client.accountGitPat.setAccess.mutate(
      {
        accountId,
        integrationId: selectedPatId,
        lifecycleRevision,
        accessRevision,
        access: { mode: "selected_projects", projectIds },
      },
      deadline(),
    );
  }
  const origin = twoRemotes.remotes.find((row) => row.name === "origin");
  const second = twoRemotes.remotes.find((row) => row.name === SECOND);
  if (!origin || !second) throw new Error("Missing selected attachments");
  const target = { ...owner, remoteId: origin.id };
  const sibling = { ...owner, remoteId: second.id };
  const newTask = await draft("new-pin");
  expect(await setup(newTask)).toMatchObject({ remoteId: second.id, baseBranch: "main" });
  const rest = page.getByTestId("task-setup-base-branch");
  await page.goto(`/api/go/task/${prior}`);
  await expect(rest).toHaveText("origin/release");
  await page.goto(`/api/go/task/${newTask}`);
  await expect(rest).toHaveText(`${SECOND}/main`);
  await rest.click();
  const branch = page.getByTestId("task-setup-base-pair").getByTestId("task-setup-base-branch");
  await branch.fill("editing");
  await page.getByTestId("task-setup-base-remote").click();
  await page.getByRole("option", { name: "origin", exact: true }).click();
  await expect(branch).toHaveValue("release");
  const mark = commandLog.length;
  await branch.fill("feature/alpha");
  await branch.press("Enter");
  await expect
    .poll(() => setup(newTask))
    .toMatchObject({ remoteId: origin.id, baseBranch: "feature/alpha" });
  await page.reload();
  await expect(rest).toHaveText("origin/feature/alpha");
  await expect
    .poll(() => commandLog.slice(mark))
    .toContainEqual({
      op: "checkBranch",
      repoUrl: R3,
      branch: "feature/alpha",
      expectedRepositoryId: "203",
    });
  section = await openRemotes(page, projectA);
  await blockedRemoval(page, "origin", /resumable tasks/);
  for (const taskId of [prior, newTask])
    await client.e2e.cancelOpenTask.mutate({ projectId: projectA, taskId });
  section = await openRemotes(page, projectA);
  await section.getByTestId(`project-remote-manage-${SECOND}`).click();
  await page.getByTestId("forge-automation-configure").click();
  const editor = page.getByTestId("forge-automation-form");
  for (const key of ["runtime", "implementWorkflow", "converseWorkflow", "runAs"]) {
    await editor.getByTestId("forge-" + key).click();
    await page.getByRole("option").first().click();
    await expect(page.getByRole("option")).toHaveCount(0);
  }
  await editor.getByRole("button", { name: "Connect", exact: true }).click();
  const panel = page.getByTestId("project-remote-manage");
  await expect(panel).toContainText("Reconnect");
  expect((await api.forgeAutomation.query(target)).status.choices).toBeNull();
  await openRemotes(page, projectA);
  await blockedRemoval(page, SECOND, /Disconnect Forge/);
  await grantTo([projectB]);
  expect((await api.forgeAutomation.query(sibling)).status.state).toBe("suspended");
  section = await openRemotes(page, projectA);
  await blockedRemoval(page, SECOND, /Disconnect Forge/);
  await grantTo([projectA]);
  // This fresh connection enables hook writes after the Selected PAT's grant
  // is restored. The cleanup must use the exact registrar revision that installed each hook.
  if (!runtimeAuth) throw new Error("Missing onboarding runtime credentials");
  await fake.close();
  runtime = await connectFakeRuntime(client, appBaseURL(), {
    created: runtimeAuth,
    ackCommands: true,
    capabilities: [...READ_CAPABILITIES, "repository-bound-hooks-v1"],
    results: { ProviderOp: PROVIDER_OPS },
  });
  for (const ref of [target, sibling]) {
    await api.registerHook.mutate({ ...ref, version: (await api.get.query(owner)).version });
    await expect.poll(async () => (await api.hookStatus.query(ref)).source).toBe("remote");
  }
  section = await openRemotes(page, projectA);
  await section.getByTestId(`project-remote-manage-${SECOND}`).click();
  await panel.getByRole("button", { name: "Set Forge destination" }).click();
  await expect(panel).toContainText("this project · eligible");
  await panel.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect
    .poll(async () => (await api.forgeAutomation.query(sibling)).status.choices)
    .toBeNull();

  section = await openRemotes(page, projectA);
  const retirementMark = commandLog.length;
  await removeRemote(page, client, target, "origin");
  expect(commandLog.slice(retirementMark).filter(({ op }) => op === "deleteWebhook")).toEqual([
    { op: "deleteWebhook", repoUrl: R3, expectedRepositoryId: "203" },
  ]);
  expect((await api.hookStatus.query(sibling, deadline())).source).toBe("remote");
  await expect(section.getByTestId("project-remote-single")).toBeVisible();
  await expect(section.getByTestId("project-remote-url")).toHaveText(R2);
  section = await openRemotes(page, projectA);
  await expect(section.getByTestId("project-remote-url")).toHaveText(R2);
  await expect(section.getByTestId("project-remote-row-origin")).toHaveCount(0);
  await expectAttached(
    client,
    owner,
    [{ name: SECOND, repoUrl: R2, forgeRepoId: "202", isDefault: true }],
    selectedPatId,
  );

  // R3 exactly, outside the grant: B's Attach and New project are both blocked.
  const blockedMark = commandLog.length;
  section = await openRemotes(page, projectB);
  await section.getByTestId("project-remote-attach-open").click();
  const blockedForm = page.getByTestId("project-remote-form");
  await blockedForm.getByTestId("project-remote-url-input").fill(R3);
  await expect(blockedForm.getByTestId("project-remote-coverage-blocked")).toBeVisible();
  await expect(blockedForm.getByTestId("project-remote-coverage")).toHaveCount(0);
  await expect(blockedForm.getByTestId("project-remote-submit")).toBeDisabled();

  await openNewProject(page);
  await expect(page.getByTestId("new-project-connect-repository")).toBeChecked();
  await page.getByTestId("new-project-slug").fill("grant-c");
  await page.getByTestId("new-project-repo").fill(R3);
  await expect(page.getByTestId("new-project-coverage-blocked")).toBeVisible();
  await expect(page.getByTestId("new-project-coverage")).toHaveCount(0);
  await expect(page.getByTestId("new-project-save")).toBeDisabled();

  expect(forgeOps(R3, blockedMark)).toEqual([]);
  section = await openRemotes(page, projectA);
  await section.getByTestId("settings-connection-open").click();
  const integration = page.getByTestId(`settings-integration-row-${selectedPatId}`);
  await expect(integration).toHaveAttribute("data-highlighted", "true");
  await integration.click();
  for (const repo of [R2, R3])
    await expect(page.getByTestId("settings-git-pat-coverage")).toContainText(repo);
  const impact = page.getByTestId("settings-git-pat-impact");
  await expect(impact).toContainText("grant-a");
  await expect(impact).toContainText(R2);
  await expect(impact).not.toContainText(R3);
  const finalTask = await draft("last-pin");
  expect(await setup(finalTask)).toMatchObject({ remoteId: second.id, baseBranch: "main" });
  await client.e2e.setTaskStatePreset.mutate({
    projectId: projectA,
    taskId: finalTask,
    preset: "executing",
  });
  historyPin = { finalTask, taskId: newTask, remoteId: origin.id, integrationId: selectedPatId };
  expect(JSON.stringify(fake.commands())).not.toContain(SELECTED_PAT);
  expect(JSON.stringify(runtime.commands())).not.toContain(SELECTED_PAT);
});

test("edit branch, remove the last remote and create with All coverage", async ({ page }) => {
  test.skip(skipGit, "PAT journey only");
  test.setTimeout(CASE_TIMEOUT_MS);
  const {
    journey: { accountId },
  } = requireJourney();
  if (!grantedProject) throw new Error("The selected-projects case did not create project A");
  await page.goto("/login");
  await signInThroughForm(page, { email: E2E_INSTANCE_ADMIN_EMAIL, password: PASSWORD });
  await page.waitForURL(/\/home$/);
  const client = await signedInClient(page);
  const owner = { accountId, projectId: grantedProject };
  const before = await client.projectRemotes.get.query(owner, deadline());

  const socket = await installUserSocketController(page);
  let section = await openRemotes(page, grantedProject);
  const branch = section.getByTestId("project-remote-branch-input");
  await expect(branch).toHaveValue("main");
  const branchMark = commandLog.length;
  await branch.fill("release");
  await branch.press("Enter");
  await expect(branch).toHaveValue("release");
  // The reload below shows only what the server kept, so wait for the save to land first.
  await expect
    .poll(
      async () =>
        (await client.projectRemotes.get.query(owner, deadline())).remotes.find(
          (remote) => remote.state === "attached" && remote.repoUrl === R2,
        )?.defaultBranch,
    )
    .toBe("release");
  expect(commandLog.slice(branchMark).filter((entry) => entry.op === "checkBranch")).toEqual([
    { op: "checkBranch", repoUrl: R2, branch: "release", expectedRepositoryId: "202" },
  ]);
  section = await openRemotes(page, grantedProject);
  await expect(section.getByTestId("project-remote-branch-input")).toHaveValue("release");
  const after = await client.projectRemotes.get.query(owner, deadline());
  expect(after.version).not.toBe(before.version);
  expect(after.remotes.filter((remote) => remote.state === "attached")).toMatchObject([
    {
      name: SECOND,
      repoUrl: R2,
      forgeRepoId: "202",
      defaultBranch: "release",
      isDefault: true,
    },
  ]);
  await section.getByTestId("project-remote-edit").click();
  if (!before.defaultRemoteId) throw Error("Missing final default");
  if (!historyPin) throw Error("Missing pin");
  await blockedRemoval(page, SECOND, /resumable tasks/);
  await client.e2e.cancelOpenTask.mutate({
    projectId: grantedProject,
    taskId: historyPin.finalTask,
  });
  const retirementMark = commandLog.length;
  await removeRemote(page, client, { ...owner, remoteId: before.defaultRemoteId }, SECOND, socket);
  expect(commandLog.slice(retirementMark).filter(({ op }) => op === "deleteWebhook")).toEqual([
    { op: "deleteWebhook", repoUrl: R2, expectedRepositoryId: "202" },
  ]);
  await expect(
    (await openRemotes(page, grantedProject)).getByTestId("project-repo-less-note"),
  ).toBeVisible();
  await page.goto(`/api/go/task/${historyPin.finalTask}`);
  await expect(page.getByLabel("Task title", { exact: true }).first()).toHaveValue("last-pin");
  expect(
    await client.task.repositorySetup.query({
      projectId: grantedProject,
      taskId: historyPin.finalTask,
    }),
  ).toMatchObject({ remoteId: before.defaultRemoteId, baseBranch: "main" });
  expect(
    await client.task.repositorySetup.query({
      projectId: grantedProject,
      taskId: historyPin.taskId,
    }),
  ).toMatchObject({ remoteId: historyPin.remoteId, baseBranch: "feature/alpha" });
  const selectedPatId = historyPin.integrationId;
  await openNewProject(page);
  await page.getByTestId("new-project-repo").fill(R3);
  await expect(page.getByTestId("new-project-coverage-blocked")).toBeVisible();
  await page.getByTestId("new-project-coverage-open-integrations").click();
  await page.getByTestId(`settings-integration-row-${selectedPatId}`).click();
  await page
    .getByTestId("settings-git_pat-project-access")
    .getByText("All projects", { exact: true })
    .click();
  await expect
    .poll(
      async () =>
        (await client.accountGitPat.get.query({ accountId, integrationId: selectedPatId }))
          .accessMode,
    )
    .toBe("all_projects");
  await openNewProject(page);
  await page.getByTestId("new-project-repo").fill(R3);
  await page.getByTestId("new-project-slug").fill("covered");
  await expect(page.getByTestId("new-project-coverage")).toBeVisible();
  await expect(page.getByTestId("new-project-token")).toHaveCount(0);
  await page.getByTestId("new-project-save").click();
  await expect(toast(page, "Project created")).toBeVisible();
  const covered = (await client.project.listForAccount.query({ accountId })).find(
    (p) => p.slug === "covered",
  );
  if (!covered) throw Error("Missing connected project");
  await expectAttached(
    client,
    { accountId, projectId: covered.id },
    [{ name: "origin", repoUrl: R3, forgeRepoId: "203", isDefault: true }],
    selectedPatId,
  );
});

/** Count only the subscribed socket that belongs to this page load. */
function watchAccess(page: Page) {
  let generation = 0,
    subscribed = 0;
  const changes: JsonValue[] = [];
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname !== "/ws/user") return;
    const id = ++generation;
    socket.on("framereceived", ({ payload }) => {
      const value = parseJson(String(payload));
      if (!value || typeof value !== "object" || Array.isArray(value)) return;
      if (value.type === "noticesChanged") subscribed = id;
      if (value.type === "repositoryCoverageChanged") changes.push(value);
    });
    socket.on("close", () => {
      if (subscribed === id) subscribed = 0;
    });
  });
  return async () => {
    await expect.poll(() => subscribed > 0 && subscribed === generation).toBe(true);
    const start = generation;
    await page.evaluate(() => {
      document.documentElement.dataset.focusChanges = "0";
      const changed = () => {
        document.documentElement.dataset.focusChanges = "1";
      };
      window.addEventListener("focus", changed);
      window.addEventListener("blur", changed);
      document.addEventListener("visibilitychange", changed);
    });
    return async (accountId: string, patId: string, count: number) => {
      expect(generation).toBe(start);
      expect(subscribed).toBe(start);
      await expect
        .poll(() => changes)
        .toEqual(
          Array.from({ length: count }, () => ({
            type: "repositoryCoverageChanged",
            accountId,
            patId,
          })),
        );
      expect(await page.evaluate(() => document.documentElement.dataset.focusChanges)).toBe("0");
    };
  };
}

test("a second admin changes access and deletes a granted project while readers stay open", async ({
  page,
  browser,
}) => {
  test.skip(variant !== "pat-desktop", "requires the completed desktop PAT journey");
  test.setTimeout(CASE_TIMEOUT_MS);
  if (!historyPin || !grantedProject) throw new Error("Missing grant fixture");
  const {
    journey: { accountId, onboardingPatId },
  } = requireJourney();
  const integrationId = historyPin.integrationId;
  const target = { accountId, integrationId };
  await loginViaApi(page, { email: E2E_INSTANCE_ADMIN_EMAIL, password: PASSWORD });
  const reader = await signedInClient(page);
  const writerPage = await browser.newPage({ baseURL: appBaseURL() });
  const admin = await seedAuthUserAndOrg(writerPage.request, {
    email: "grant-admin@e2e.example.com",
    password: PASSWORD,
    handle: "grant-admin",
    organizationHandle: "grant-admin-org",
  });
  await reader.invitation.create.mutate(
    { accountId, identifier: admin.email, role: "admin" },
    deadline(),
  );
  await loginViaApi(writerPage, admin);
  const writer = await signedInClient(writerPage);
  await writer.invitation.accept.mutate(
    { token: await readInvitationToken(admin.email) },
    deadline(),
  );
  expect(await writer.account.listMine.query(undefined, deadline())).toContainEqual(
    expect.objectContaining({ id: accountId, role: "admin" }),
  );
  const readerUser = await reader.user.getSelf.query(undefined, deadline());
  const writerUser = await writer.user.getSelf.query(undefined, deadline());
  if (!readerUser || !writerUser) throw new Error("Missing signed-in admin");
  expect(writerUser.id).not.toBe(readerUser.id);
  await writerPage.close();
  const detail = await page.context().newPage();
  const list = await page.context().newPage();
  const unrelated = await page.context().newPage();
  const readers = [page, detail, list, unrelated];
  const ready = readers.map(watchAccess);
  const requests = readers.map(recordRequests);
  const row = "settings-integration-row-" + integrationId;
  for (const settings of [detail, list, unrelated]) {
    await settings.goto("/home");
    await openOrgSettings(settings, ORG_HANDLE, "integrations");
    await expect(settings.getByTestId(row)).toBeVisible();
  }
  await unrelated.getByTestId(`settings-integration-row-${onboardingPatId}`).click();
  const otherGrant = unrelated
    .getByTestId("settings-git_pat-project-access")
    .getByRole("checkbox", { name: ONBOARDING_SLUG });
  await expect(otherGrant).toBeChecked();
  await detail.getByTestId(row).click();
  const access = detail.getByTestId("settings-git_pat-project-access");
  await expect(access.getByText("All projects", { exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await openNewProject(page);
  await page.getByTestId("new-project-repo").fill(R3);
  await expect(page.getByTestId("new-project-coverage")).toBeVisible();
  await page.getByTestId("new-project-repo").focus();
  const verify = await Promise.all(ready.map((start) => start()));
  const mark = commandLog.length;
  const baseline = async () => {
    const { lifecycleRevision, accessRevision } = await writer.accountGitPat.get.query(
      target,
      deadline(),
    );
    return { ...target, lifecycleRevision, accessRevision };
  };
  const narrow = async (projectIds: string[]) =>
    writer.accountGitPat.setAccess.mutate(
      { ...(await baseline()), access: { mode: "selected_projects", projectIds } },
      deadline(),
    );
  const projects = await writer.project.listForAccount.query({ accountId }, deadline());
  const disposable = projects.find((p) => p.slug === "grant-b");
  const covered = projects.find((p) => p.slug === "covered");
  if (!disposable || !covered) throw new Error("Missing grant fixtures");
  await narrow([grantedProject, disposable.id]);
  await expect(page.getByTestId("new-project-coverage-blocked")).toBeVisible();
  await expect(page.getByTestId("new-project-coverage")).toHaveCount(0);
  await expect(page.getByTestId("new-project-repo")).toBeFocused();
  await expect(access.getByRole("checkbox", { name: "grant-a" })).toBeChecked();
  const disposableGrant = access.getByRole("checkbox", { name: "grant-b" });
  await expect(disposableGrant).toBeChecked();
  await expect(access.getByRole("checkbox", { name: "covered" })).not.toBeChecked();
  for (const check of verify) await check(accountId, integrationId, 1);

  // Hold deletion between its two commits so the unavailable grant is observable.
  const deletion = { accountId, projectId: disposable.id };
  const { leaseId } = await writer.e2e.holdProjectDispatchLease.mutate(
    { ...deletion, leaseMs: 600000 },
    deadline(),
  );
  const otherReads = recordRequests(unrelated);
  const expectUnrelatedUnchanged = async () => {
    await expect(otherGrant).toBeChecked();
    await expect(unrelated.getByTestId("settings-git-pat-unavailable-grants")).toHaveCount(0);
    expect(otherReads.flatMap((r) => r.procedures)).not.toContain("accountGitPat.get");
  };
  expect(
    await writer.project.deleteForAccount.mutate({ accountId, id: disposable.id }, deadline()),
  ).toEqual({ status: "deleting" });
  const unavailable = detail.getByTestId("settings-git-pat-unavailable-grants");
  await expect(unavailable).toContainText("grant-b");
  await expect(detail.getByTestId("settings-git-pat-edit")).toBeDisabled();
  await expectUnrelatedUnchanged();
  await writer.e2e.releaseProjectDispatchLease.mutate({ ...deletion, leaseId }, deadline());
  expect(await writer.e2e.runProjectDeletionCompletion.mutate(deletion, deadline())).toEqual({
    ran: true,
    deleted: true,
  });
  await expect(unavailable).toHaveCount(0);
  await expect(disposableGrant).toHaveCount(0);
  await expect(access.getByRole("checkbox", { name: "grant-a" })).toBeChecked();
  await expect(detail.getByTestId("settings-git-pat-edit")).toBeEnabled();
  await expectUnrelatedUnchanged();
  for (const check of verify) await check(accountId, integrationId, 1);

  await detail.getByTestId("settings-git-pat-edit").click();
  const draft = detail.getByTestId("settings-git-pat-repo-url").first();
  await draft.fill(R1);
  const held = Promise.withResolvers<undefined>(),
    release = Promise.withResolvers<undefined>(),
    returned = Promise.withResolvers<undefined>();
  await detail.route(
    (url) => trpcProcedures(url.href).includes("accountGitPat.get"),
    async (route) => {
      const response = await route.fetch();
      held.resolve(undefined);
      await release.promise;
      await route.fulfill({ response });
      returned.resolve(undefined);
    },
    { times: 1 },
  );
  await narrow([grantedProject, covered.id]);
  await held.promise;
  await expect(draft).toHaveValue(R1);
  await detail.getByTestId("settings-git-pat-edit-submit").click();
  await expect(detail.getByTestId("settings-git-pat-stale")).toBeVisible();
  await expect(draft).toHaveValue(R1);
  await writer.accountGitPat.remove.mutate(await baseline(), deadline());
  await expect(list.getByTestId(row)).toHaveCount(0);
  // Identical queries are serialized on the wire. Let the response from
  // before removal arrive after every reader has received the removal hint.
  for (const check of verify) await check(accountId, integrationId, 3);
  release.resolve(undefined);
  await returned.promise;
  // The detail stays mounted behind its repository editor. Neither keeps the token.
  await expect(detail.getByTestId("settings-git-pat-unavailable")).toHaveCount(2);
  await expect(
    detail.getByTestId("settings-subview-content").getByTestId("settings-git-pat-unavailable"),
  ).toBeVisible();
  await expect(detail.getByTestId("settings-git-pat-coverage")).toHaveCount(0);
  const calls = requests.flat(1).flatMap((r) => r.procedures);
  expect(calls).not.toContain("accountGitPat.editRepositories");
  expect(calls).not.toContain("projectRemotes.probe");
  expect(commandLog.slice(mark).filter(({ op }) => op !== "registerWebhook")).toEqual([]);
});
