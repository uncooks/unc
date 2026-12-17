import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import { z } from "zod";
import { jsonValueSchema, type JsonValue } from "@/lib/json-value";
import { sealedSecretInputSchema } from "@/lib/sealed-secret";
import type { ProviderOperationType, providerOperationCapability } from "@/server/runtime/protocol";
import { REMOTE_SCENARIO_ENV } from "./harness/remote-scenarios";
import {
  connectFakeRuntime,
  type FakeProviderOpResults,
  type FakeRuntime,
} from "./helpers/fake-runtime";
import { signInThroughForm } from "./helpers/login";
import { sealForAccount } from "./helpers/sealed-secrets";
import { E2E_INSTANCE_ADMIN_EMAIL, openVerificationLink } from "./helpers/seed-auth-user";
import { openOrgSettings, openProjectSettings } from "./helpers/sidebar";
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
  [R3, { gitProvider: "github", repoId: "203", defaultBranch: "main" }],
]);

/** Pinned (`expectedRepositoryId`) reads and branch checks need these; the fake answers each kind. */
const READ_CAPABILITIES: NonNullable<ReturnType<typeof providerOperationCapability>>[] = [
  "repository-bound-reads-v1",
  "repository-editor-reads-v1",
  "repository-bound-branches-v1",
  "repository-bound-hooks-v1",
];

/** Branches that exist on every live repository; any other is missing. */
const KNOWN_BRANCHES: ReadonlySet<string> = new Set(["main", "release"]);

/** Every forge read the fake runtime answered, in arrival order. */
const commandLog: {
  op: ProviderOperationType;
  repoUrl: string;
  branch?: string;
  expectedRepositoryId?: string;
}[] = [];
/** Project A of the selected-projects case; the branch case edits its remaining remote. */
let grantedProject: string | null = null;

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

let denyCleanup = true;
const PROVIDER_OPS: FakeProviderOpResults = {
  probe: (command) => {
    const row = liveRepository(command.op.type, command.repoUrl, command.op.expectedRepositoryId);
    return {
      ok: true,
      value: { gitProvider: row.gitProvider, defaultBranch: row.defaultBranch, repoId: row.repoId },
    };
  },
  verifyGitPatRepository: (command) => {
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
      row.repoUrl !== R3 ||
      command.op.expectedRepositoryId !== "203" ||
      command.op.webhookId !== "fixture-hook-203"
    )
      throw new Error("Unexpected hook deletion");
    return denyCleanup
      ? {
          ok: false,
          error: { class: "forbidden", httpStatus: 403, message: "Registrar unavailable" },
        }
      : {
          ok: false,
          error: { class: "invalid", message: "HOOK_CALLBACK_MISMATCH", unsent: true },
        };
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

/** Nothing here means anything unless the real router serves remotes and removal. */
async function requireServedRemotes(client: TrpcClient): Promise<void> {
  const surfaces = await client.remoteCutover.surfaces.query(undefined, deadline());
  if (!surfaces.remotes || !surfaces.removal || !surfaces.hooks || !surfaces.forge)
    throw new Error(
      `This spec needs the projectRemotes router served with removal, but remoteCutover.surfaces reported ${JSON.stringify(surfaces)}.`,
    );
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
  await openProjectSettings(page, projectId, "general");
  const section = page.getByTestId("project-remotes-section");
  await expect(section).toBeVisible();
  return section;
}

/** A reload drops every cached view, so what shows next is what the server kept. */
async function reloadRemotes(page: Page, projectId: string): Promise<Locator> {
  await page.reload();
  return openRemotes(page, projectId);
}

async function openNewProject(page: Page): Promise<void> {
  await page.reload();
  await openOrgSettings(page, ORG_HANDLE, "projects");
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

test("first-run onboarding verifies a PAT repository and completes once", async ({
  page,
  request,
}) => {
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
  await requireServedRemotes(client);
  const accountId = (await client.bootstrap.status.query(undefined, deadline())).progress
    ?.accountId;
  if (!accountId) throw new Error("Onboarding created no organization");

  await page.getByTestId("settings-runtime-name").fill("Cutover runtime");
  await page.getByTestId("settings-runtime-submit").click();
  const apiKeyField = page.getByTestId("settings-runtime-api-key");
  await expect(apiKeyField).toBeVisible();
  const created = {
    id: await page.getByTestId("settings-runtime-id").inputValue(),
    apiKey: await apiKeyField.inputValue(),
  };
  runtime = await connectFakeRuntime(client, appBaseURL(), {
    created,
    ackCommands: true,
    capabilities: READ_CAPABILITIES,
    results: { ProviderOp: PROVIDER_OPS },
  });
  await expect(page.getByRole("heading", { name: "Connect Git", exact: true })).toBeVisible({
    timeout: RUNTIME_CONNECT_TIMEOUT_MS,
  });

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
  await page.getByTestId("onboarding-token").fill(ONBOARDING_PAT);
  const gitContinue = page.getByTestId("onboarding-git-continue");
  await expect(gitContinue).toBeEnabled();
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

  journey = { accountId, projectId };
});

test("onboarding verification reached the runtime: the Git bypass is off", () => {
  const { runtime: fake } = requireJourney();
  expect(forgeOps(R1)).toEqual(expect.arrayContaining(["probe", "verifyGitPatRepository"]));
  expect(commandLog.every((entry) => LIVE_REPOSITORIES.has(entry.repoUrl))).toBe(true);
  expect(JSON.stringify(fake.commands())).not.toContain(ONBOARDING_PAT);
});

test("a selected-projects PAT covers its granted project only", async ({ page }) => {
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
  const { integrationId: selectedPatId } = await client.accountGitPat.create.mutate(
    {
      accountId,
      gitProvider: "github",
      repoUrls: [R3, R2],
      token: await sealForAccount(client, accountId, SELECTED_PAT, FORGE_ORIGIN),
      access: { mode: "selected_projects", projectIds: [projectA] },
    },
    deadline(),
  );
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
  section = await reloadRemotes(page, projectA);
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
  await repository.getByTestId("project-remote-name").fill("second");
  await repository.getByTestId("project-remote-url-input").fill(R2);
  await expect(repository.getByTestId("project-remote-coverage")).toBeVisible();
  const addMark = commandLog.length;
  await repository.getByTestId("project-remote-submit").click();
  await expect(toast(page, "Remote added")).toBeVisible();
  expect(forgeOps(R2, addMark)).toEqual(
    expect.arrayContaining(["probe", "verifyGitPatRepository"]),
  );
  await expect(section.getByTestId("project-remote-row-second")).toBeVisible();
  section = await reloadRemotes(page, projectA);
  await expect(section.getByTestId("project-remote-row-origin")).toContainText("Default");
  await expect(section.getByTestId("project-remote-set-default-origin")).toHaveCount(0);
  await expect(section.getByTestId("project-remote-set-default-second")).toBeVisible();
  await expectAttached(
    client,
    owner,
    [
      { name: "origin", repoUrl: R3, forgeRepoId: "203", isDefault: true },
      { name: "second", repoUrl: R2, forgeRepoId: "202", isDefault: false },
    ],
    selectedPatId,
  );

  // Make R2 the default.
  await section.getByTestId("project-remote-set-default-second").click();
  await expect(section.getByTestId("project-remote-set-default-second")).toHaveCount(0);
  await expect(section.getByTestId("project-remote-set-default-origin")).toBeVisible();
  section = await reloadRemotes(page, projectA);
  await expect(section.getByTestId("project-remote-row-second")).toContainText("Default");
  await expect(section.getByTestId("project-remote-set-default-second")).toHaveCount(0);
  await expect(section.getByTestId("project-remote-set-default-origin")).toBeVisible();
  const twoRemotes = await expectAttached(
    client,
    owner,
    [
      { name: "origin", repoUrl: R3, forgeRepoId: "203", isDefault: false },
      { name: "second", repoUrl: R2, forgeRepoId: "202", isDefault: true },
    ],
    selectedPatId,
  );
  expect(twoRemotes.defaultRemoteId).toBe(
    twoRemotes.remotes.find((remote) => remote.name === "second")?.id,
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
  const second = twoRemotes.remotes.find((row) => row.name === "second");
  if (!origin || !second) throw new Error("Missing selected attachments");
  const target = { ...owner, remoteId: origin.id };
  const sibling = { ...owner, remoteId: second.id };
  const api = client.projectRemotes;
  for (const ref of [target, sibling])
    await expect
      .poll(async () => (await api.hookStatus.query(ref, deadline())).source, {
        timeout: API_TIMEOUT_MS,
      })
      .toBe("remote");
  await expect(section.getByTestId("project-remote-remove-origin")).toBeEnabled();

  // Remove R3 after a clean preflight.
  await section.getByTestId("project-remote-remove-origin").click();
  const dialog = page.getByTestId("project-remote-remove-dialog");
  const removeSubmit = dialog.getByTestId("project-remote-remove-submit");
  await expect(removeSubmit).toBeEnabled();
  await expect(dialog.getByTestId("project-remote-remove-blockers")).toHaveCount(0);
  await removeSubmit.click();
  await expect(dialog).toBeHidden();
  const retirement = section.getByTestId("project-remote-retirement");
  async function review(code: string, ready?: "canRetry" | "canAcknowledge") {
    await expect
      .poll(
        async () => {
          const { version } = await api.hookStatus.query(target, deadline());
          const result = await api.removalPreflight.query({ ...target, version }, deadline());
          const status = result.retirement;
          if (status?.kind !== "manual") return null;
          if (ready && !("recovery" in status && status.recovery?.[ready])) return null;
          return status.block.code;
        },
        { timeout: CASE_TIMEOUT_MS / 3 },
      )
      .toBe(code);
    await retirement.getByRole("button", { name: "Check again" }).click();
  }
  await review("credential_unavailable");
  denyCleanup = false;
  await grantTo([projectA, projectB]);
  await review("credential_unavailable", "canRetry");
  await retirement.getByRole("button", { name: "Retry with original registrar" }).click();
  await review("callback_changed", "canAcknowledge");
  await expect(retirement).toContainText("fixture-hook-203");
  await retirement.getByRole("button", { name: "Verify manually" }).click();
  await retirement
    .getByLabel("Verification evidence")
    .fill("Fixture owner verified removal of hook 203");
  await retirement.getByRole("button", { name: "Acknowledge cleanup" }).click();
  await retirement.getByRole("button", { name: "Finish removal" }).click();
  expect((await api.hookStatus.query(sibling, deadline())).source).toBe("remote");
  await grantTo([projectA]);
  await expect(section.getByTestId("project-remote-single")).toBeVisible();
  await expect(section.getByTestId("project-remote-url")).toHaveText(R2);
  section = await reloadRemotes(page, projectA);
  await expect(section.getByTestId("project-remote-url")).toHaveText(R2);
  await expect(section.getByTestId("project-remote-row-origin")).toHaveCount(0);
  await expectAttached(
    client,
    owner,
    [{ name: "second", repoUrl: R2, forgeRepoId: "202", isDefault: true }],
    selectedPatId,
  );

  // R3 exactly, outside the grant: B's Attach and New project are both blocked.
  const blockedMark = commandLog.length;
  section = await reloadRemotes(page, projectB);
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
  await createForgeWorkflows(client, projectA);
  const { status, options } = await api.forgeAutomation.query(sibling, deadline());
  const runtime = options.runtimes[0];
  const implement = options.workflows.find((w) => !w.isCollabWorkflow);
  const converse = options.workflows.find((w) => w.isCollabWorkflow);
  const member = options.members[0];
  if (!status.authorityVersion || !runtime || !implement || !converse || !member)
    throw new Error("Missing connection or seeded automation options");
  await api.connectForgeAutomation.mutate(
    {
      ...sibling,
      expectedEpoch: status.epoch,
      expectedAuthorityVersion: status.authorityVersion,
      runtimeId: runtime.id,
      implementWorkflowId: implement.id,
      converseWorkflowId: converse.id,
      runAsUserId: member.id,
    },
    deadline(),
  );
  const active = (await api.forgeAutomation.query(sibling, deadline())).status;
  if (!active.authorityVersion) throw new Error("Activation unavailable");
  await api.setForgeRoutingDefault.mutate(
    { ...sibling, expectedEpoch: active.epoch, expectedAuthorityVersion: active.authorityVersion },
    deadline(),
  );
  expect((await api.forgeAutomation.query(sibling, deadline())).status.routingDefault).toEqual({
    savedProjectId: projectA,
    eligible: true,
  });
  await grantTo([projectB]);
  const suspended = (await api.forgeAutomation.query(sibling, deadline())).status;
  expect(suspended.state).toBe("suspended");
  await api.disconnectForgeAutomation.mutate(
    { ...sibling, expectedEpoch: suspended.epoch },
    deadline(),
  );
  expect((await api.forgeAutomation.query(sibling, deadline())).status.choices).toBeNull();
  await grantTo([projectA]);
  expect(
    await client.projectRemotes.get.query({ accountId, projectId: projectB }, deadline()),
  ).toMatchObject({ remotes: [] });
  expect(
    (await client.project.listForAccount.query({ accountId }, deadline()))
      .map((project) => project.slug)
      .toSorted(),
  ).toEqual(["grant-a", "grant-b", ONBOARDING_SLUG]);
  expect(JSON.stringify(fake.commands())).not.toContain(SELECTED_PAT);
});

test("a default branch change is proven on the exact remote and persists", async ({ page }) => {
  test.setTimeout(CASE_TIMEOUT_MS);
  const {
    journey: { accountId },
  } = requireJourney();
  if (!grantedProject) throw new Error("The selected-projects case did not create project A");
  await page.goto("/login");
  await signInThroughForm(page, { email: E2E_INSTANCE_ADMIN_EMAIL, password: PASSWORD });
  await page.waitForURL(/\/home$/);
  const client = await signedInClient(page);
  const surfaces = await client.remoteCutover.surfaces.query(undefined, deadline());
  if (!surfaces.branchEditing)
    throw new Error(
      `updateBranch is not served: remoteCutover.surfaces reported ${JSON.stringify(surfaces)}.`,
    );
  const owner = { accountId, projectId: grantedProject };
  const before = await client.projectRemotes.get.query(owner, deadline());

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
  section = await reloadRemotes(page, grantedProject);
  await expect(section.getByTestId("project-remote-branch-input")).toHaveValue("release");
  const after = await client.projectRemotes.get.query(owner, deadline());
  expect(after.version).not.toBe(before.version);
  expect(after.remotes.filter((remote) => remote.state === "attached")).toMatchObject([
    { name: "second", repoUrl: R2, forgeRepoId: "202", defaultBranch: "release", isDefault: true },
  ]);
});
