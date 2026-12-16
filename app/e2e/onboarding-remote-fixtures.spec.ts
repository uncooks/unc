import { expect, test, type Locator, type Page } from "@playwright/test";
import { z } from "zod";
import { isJsonObject } from "@/lib/json-value";
import { computeLast4, sealedSecretInputSchema } from "@/lib/sealed-secret";
import { REMOTE_SCENARIO_ENV } from "./harness/remote-scenarios";
import { captureBackgroundErrors } from "./helpers/background-errors";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { signInThroughForm } from "./helpers/login";
import { ACCESS_DENIED_MESSAGE, RemoteFixtures, type CallEntry } from "./helpers/remote-fixtures";
import { E2E_INSTANCE_ADMIN_EMAIL, openVerificationLink } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";

/**
 * First-run Git and Project steps on the project remotes contract, answered by
 * `RemoteFixtures`, on a fresh instance of its own (remote scenario
 * `onboarding-fixtures`). Only an instance's first user gets first-run
 * onboarding, so the single case is this instance's first sign-up.
 *
 * The fixture checks every first-run probe and create against the progress
 * the real server saved, and its create goes through the real onboarding
 * create, which completes setup.
 */
test.describe.configure({ mode: "serial" });

/** Deadline for each direct tRPC call this spec makes. */
const API_TIMEOUT_MS = 30_000;
const CASE_TIMEOUT_MS = 300_000;
/** The connect step moves on only after the runtime's socket is up. */
const RUNTIME_CONNECT_TIMEOUT_MS = 30_000;

const PASSWORD = "onboarding-fixtures-password-1";
const ORG_HANDLE = "onboarding-fixtures";
/** Covered by a GitLab bot the fixture grants. */
const NATIVE_URL = "https://gitlab.com/onboarding-fixtures/native-app";
const BOT = {
  kind: "gitlab_bot",
  integrationId: "int_fixture_bot",
  label: "GitLab bot · @onboarding-fixtures-bot",
} as const;
/** Verified with a PAT; no integration covers it. */
const PAT_URL = "https://github.com/onboarding-fixtures/pat-app";
const URL_SECRET = "secret-text";
const CREDENTIAL_URL = `https://user:${URL_SECRET}@github.com/acme/repo`;
const CLEAN_URL = "https://github.com/acme/repo";
/**
 * Each token ends in characters base64url never produces, so its last four
 * cannot turn up by chance inside a sealed envelope.
 */
const TOKENS = {
  refusedFirst: "ghp_onboardingFixtureRefused.~a1",
  corrected: "ghp_onboardingFixtureCorrected.~b2",
  refusedAfterSkip: "ghp_onboardingFixtureRefused.~c3",
  correctedAfterSkip: "ghp_onboardingFixtureCorrected.~d4",
  staged: "ghp_onboardingFixtureStaged.~e5",
} as const;

type TrpcClient = ReturnType<typeof createTrpcClient>;

const probeInput = z
  .object({
    accountId: z.string(),
    repoUrl: z.string(),
    step: z.enum(["git", "project"]),
    revision: z.number(),
    gitToken: sealedSecretInputSchema.optional(),
  })
  .strict();
const saveInput = z.object({
  revision: z.number(),
  step: z.string().optional(),
  draft: z.object({ repoUrl: z.string().optional() }).optional(),
});
const savedProgress = z.object({ revision: z.number() });
const surfacesRead = z.object({ remotes: z.boolean() });

function last4(token: string): string {
  const tail = computeLast4(token);
  if (tail === null) throw new Error("Test tokens must be at least 12 characters");
  return tail;
}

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

async function progressOf(client: TrpcClient) {
  return (await client.bootstrap.status.query(undefined, deadline())).progress;
}

function only<T>(items: readonly T[], what: string): T {
  if (items.length !== 1) throw new Error(`Expected one ${what}, found ${String(items.length)}`);
  const [item] = items;
  if (item === undefined) throw new Error(`Expected one ${what}`);
  return item;
}

/** The answer the page received for `call`, once its body has been read. */
async function answered(call: CallEntry): Promise<NonNullable<CallEntry["outcome"]>> {
  await expect.poll(() => call.outcome?.kind).toBeDefined();
  if (!call.outcome) throw new Error(`${call.path} has no answer`);
  return call.outcome;
}

/** The revision the last `bootstrap.save` before position `seq` returned. */
async function savedRevisionBefore(fixtures: RemoteFixtures, seq: number): Promise<number> {
  const save = fixtures.callsTo("bootstrap.save").findLast((call) => call.seq < seq);
  if (!save) throw new Error("No bootstrap.save precedes the call");
  const outcome = await answered(save);
  if (outcome.kind !== "result") throw new Error(`bootstrap.save was refused: ${outcome.message}`);
  return savedProgress.parse(outcome.data).revision;
}

function probesAfter(fixtures: RemoteFixtures, after: number) {
  return fixtures
    .callsTo("projectRemotes.probeOnboarding", after)
    .map((call) => ({ call, input: probeInput.parse(call.input) }));
}

test.beforeAll(() => {
  if (process.env[REMOTE_SCENARIO_ENV] !== "onboarding-fixtures")
    throw new Error(
      `${REMOTE_SCENARIO_ENV} must be "onboarding-fixtures": this spec needs its own fresh server.`,
    );
});

let runtime: FakeRuntime | null = null;
test.afterAll(async () => {
  await runtime?.close();
});

test("first-run Git and Project steps on the project remotes contract", async ({
  page,
  request,
}) => {
  test.setTimeout(CASE_TIMEOUT_MS);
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
  const accountId = (await progressOf(client))?.accountId;
  if (!accountId) throw new Error("Onboarding created no organization");
  const fixtures = await RemoteFixtures.install(page, accountId);
  const background = captureBackgroundErrors(page);
  fixtures.grant(NATIVE_URL, BOT);

  await page.getByTestId("settings-runtime-name").fill("Fixture runtime");
  await page.getByTestId("settings-runtime-submit").click();
  const apiKeyField = page.getByTestId("settings-runtime-api-key");
  await expect(apiKeyField).toBeVisible();
  // Holding the first surfaces read keeps the Git form unmounted until the served contract is known.
  const firstSurfaces = fixtures.holdSurfaces();
  runtime = await connectFakeRuntime(client, appBaseURL(), {
    created: {
      id: await page.getByTestId("settings-runtime-id").inputValue(),
      apiKey: await apiKeyField.inputValue(),
    },
    ackCommands: true,
  });

  const gitHeading = page.getByRole("heading", { name: "Connect Git", exact: true });
  const projectHeading = page.getByRole("heading", { name: "Create your first project" });
  await expect(gitHeading).toBeVisible({ timeout: RUNTIME_CONNECT_TIMEOUT_MS });
  const repoUrl = page.getByTestId("onboarding-repo-url");
  // No form exists to take a draft that resolving the contract would discard.
  await firstSurfaces.arrived;
  await expect(page.getByTestId("onboarding-surfaces-loading")).toBeVisible();
  await expect(repoUrl).toHaveCount(0);
  firstSurfaces.release();
  await expect(repoUrl).toBeEditable();
  await expect(page.getByTestId("onboarding-surfaces-loading")).toHaveCount(0);
  const token = page.getByTestId("onboarding-token");
  const stagedToken = page.getByTestId("onboarding-token-replace");
  const gitContinue = page.getByTestId("onboarding-git-continue");
  const switchNamed = (name: string): Locator =>
    page.getByRole("switch", { name, exact: true, includeHidden: true });
  const gitlabSwitch = switchNamed("GitLab bot");
  const patSwitch = switchNamed("Personal access token");
  const accessDenied = page.getByRole("alert").filter({ hasText: ACCESS_DENIED_MESSAGE });
  const backToGit = async () => {
    await page.getByTestId("new-project-back-git").click();
    await expect(gitHeading).toBeVisible();
  };
  /** Requests from the refusal of each refused token on; its last four must not reappear. */
  const refusedTokens: { last4: string; from: number }[] = [];

  /**
   * A PAT the forge refuses, then a corrected one, while every coverage read
   * fails. The retry verifies the saved URL at the revision the flush returned,
   * with only the corrected token.
   */
  const patDenialThenCorrection = async (refused: string, corrected: string) => {
    fixtures.refusePat(last4(refused));
    await token.fill(refused);
    const from = fixtures.mark();
    await gitContinue.click();
    await expect(accessDenied).toBeVisible();
    // The refused token is never offered again.
    await expect(token).toHaveValue("");
    await expect(gitContinue).toBeDisabled();
    refusedTokens.push({ last4: last4(refused), from: fixtures.sentCount });
    const denied = only(probesAfter(fixtures, from), "refused probe");
    expect(denied.input.gitToken?.last4).toBe(last4(refused));
    expect((await answered(denied.call)).kind).toBe("error");
    // The refusal refreshes the URL's coverage before anything else is sent.
    await expect
      .poll(() => fixtures.callsTo("projectRemotes.coverage", denied.call.seq).length)
      .toBeGreaterThan(0);

    await token.fill(corrected);
    await expect(gitContinue).toBeEnabled();
    await gitContinue.click();
    await expect(projectHeading).toBeVisible();
    const probes = probesAfter(fixtures, from);
    expect(probes).toHaveLength(2);
    const retry = probes[1];
    if (!retry) throw new Error("No retry probe");
    // Coverage failed between the refusal and the retry; a PAT does not need it.
    const failedCoverage = fixtures
      .callsTo("projectRemotes.coverage", denied.call.seq)
      .filter((call) => call.seq < retry.call.seq);
    expect(failedCoverage.length).toBeGreaterThan(0);
    for (const call of failedCoverage)
      expect(await answered(call)).toMatchObject({ kind: "error", code: "INTERNAL_SERVER_ERROR" });
    expect(retry.input).toMatchObject({ accountId, repoUrl: PAT_URL, step: "git" });
    expect(retry.input.revision).toBe(await savedRevisionBefore(fixtures, retry.call.seq));
    expect(retry.input.gitToken?.last4).toBe(last4(corrected));
    expect(retry.input.gitToken?.envelope).not.toEqual(denied.input.gitToken?.envelope);
    expect((await answered(retry.call)).kind).toBe("result");
    expect(await progressOf(client)).toMatchObject({
      step: "project",
      sources: { github: false, gitlab: false, pat: true },
      draft: { repoUrl: PAT_URL, source: "pat", connectRepository: true },
    });
  };

  await test.step("1. native access denial waits for fresh coverage, then a retry succeeds", async () => {
    await repoUrl.fill(NATIVE_URL);
    await gitlabSwitch.click();
    await expect(gitlabSwitch).toHaveAttribute("aria-checked", "true");
    await expect(gitContinue).toBeEnabled();
    fixtures.denyNextOnboardingProbe("access");
    const coverage = fixtures.hold("coverage");
    const from = fixtures.mark();
    await gitContinue.click();
    await expect(accessDenied).toBeVisible();
    await coverage.arrived;
    const denied = only(probesAfter(fixtures, from), "refused probe");
    const fresh = only(fixtures.callsTo("projectRemotes.coverage", from), "coverage read");
    expect(fresh.seq).toBeGreaterThan(denied.call.seq);
    // Until a coverage answer newer than the refusal arrives, nothing can retry.
    await expect(gitContinue).toBeDisabled();
    expect(probesAfter(fixtures, from)).toHaveLength(1);
    const released = coverage.release();
    await expect(gitContinue).toBeEnabled();
    expect(probesAfter(fixtures, from)).toHaveLength(1);

    await gitContinue.click();
    await expect(projectHeading).toBeVisible();
    const probes = probesAfter(fixtures, from);
    expect(probes).toHaveLength(2);
    const retry = probes[1];
    if (!retry) throw new Error("No retry probe");
    expect(retry.call.seq).toBeGreaterThan(released);
    expect(retry.input).toMatchObject({ accountId, repoUrl: NATIVE_URL, step: "git" });
    expect(retry.input.gitToken).toBeUndefined();
    expect(retry.input.revision).toBe(await savedRevisionBefore(fixtures, retry.call.seq));
    expect((await answered(retry.call)).kind).toBe("result");
    expect(await progressOf(client)).toMatchObject({
      step: "project",
      sources: { github: false, gitlab: true, pat: false },
      draft: { repoUrl: NATIVE_URL, source: "gitlab", integrationId: BOT.integrationId },
    });
  });

  await test.step("2. a refused PAT, then a corrected one while coverage fails", async () => {
    await backToGit();
    await repoUrl.fill(PAT_URL);
    fixtures.coverageFails = true;
    await patSwitch.click();
    await expect(patSwitch).toHaveAttribute("aria-checked", "true");
    await patDenialThenCorrection(TOKENS.refusedFirst, TOKENS.corrected);
  });

  await test.step("3. the same after Skip and Back, with no repository saved", async () => {
    await backToGit();
    await page.getByTestId("onboarding-git-skip").click();
    await expect(projectHeading).toBeVisible();
    expect(await progressOf(client)).toMatchObject({
      step: "project",
      draft: { connectRepository: false },
    });
    await backToGit();
    expect(await progressOf(client)).toMatchObject({
      step: "git",
      sources: { pat: true },
      draft: { repoUrl: PAT_URL, source: "pat", connectRepository: false },
    });
    await expect(patSwitch).toHaveAttribute("aria-checked", "true");
    // Skip dropped the staged token.
    await expect(stagedToken).toHaveCount(0);
    await patDenialThenCorrection(TOKENS.refusedAfterSkip, TOKENS.correctedAfterSkip);
    fixtures.coverageFails = false;
  });

  await test.step("4. no runtime to reach the repository opens the runtime dialog", async () => {
    await backToGit();
    await expect(stagedToken).toContainText(last4(TOKENS.correctedAfterSkip));
    fixtures.denyNextOnboardingProbe("runtime");
    const from = fixtures.mark();
    await gitContinue.click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog.getByText("Connect a runtime first?")).toBeVisible();
    await expect(dialog).toContainText(
      "Repositories are cloned and checked on a runtime, and yours isn't connected yet. Want to go back and connect it?",
    );
    // The access refusal's copy is not shown.
    await expect(page.getByText(ACCESS_DENIED_MESSAGE)).toHaveCount(0);
    const refused = only(probesAfter(fixtures, from), "refused probe");
    expect(await answered(refused.call)).toMatchObject({
      kind: "error",
      code: "PRECONDITION_FAILED",
    });
    await dialog.getByRole("button", { name: "Not now" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(gitHeading).toBeVisible();
    await expect(patSwitch).toHaveAttribute("aria-checked", "false");
    expect(await progressOf(client)).toMatchObject({
      step: "git",
      sources: { github: false, gitlab: false, pat: false },
    });
  });

  await test.step("5. Continue to Project, Back after a flush, Continue again", async () => {
    await patSwitch.click();
    await expect(patSwitch).toHaveAttribute("aria-checked", "true");
    await token.fill(TOKENS.staged);
    const from = fixtures.mark();
    await gitContinue.click();
    await expect(projectHeading).toBeVisible();
    const first = only(probesAfter(fixtures, from), "probe");

    const description = "Saved before going back";
    await page.getByTestId("new-project-description").fill(description);
    const back = fixtures.mark();
    await backToGit();
    const toGit = only(
      fixtures
        .callsTo("bootstrap.save", back)
        .filter((call) => saveInput.parse(call.input).step === "git"),
      "move back to Git",
    );
    // The move back is bound to the revision the Project draft's flush saved.
    expect(saveInput.parse(toGit.input).revision).toBe(
      await savedRevisionBefore(fixtures, toGit.seq),
    );
    expect((await answered(toGit)).kind).toBe("result");
    expect(await progressOf(client)).toMatchObject({
      step: "git",
      draft: { description, repoUrl: PAT_URL, connectRepository: true },
    });

    await expect(stagedToken).toContainText(last4(TOKENS.staged));
    const again = fixtures.mark();
    await gitContinue.click();
    await expect(projectHeading).toBeVisible();
    const second = only(probesAfter(fixtures, again), "probe");
    expect(second.input.gitToken).toEqual(first.input.gitToken);
    expect(second.input.revision).toBe(await savedRevisionBefore(fixtures, second.call.seq));
    await expect(page.getByTestId("new-project-description")).toHaveValue(description);
  });

  await test.step("6. a credential-bearing URL is sanitized and its secret never sent", async () => {
    await backToGit();
    await repoUrl.fill(CREDENTIAL_URL);
    await expect(gitContinue).toBeEnabled();
    const from = fixtures.mark();
    await gitContinue.click();
    await expect(projectHeading).toBeVisible();
    await expect(page.getByTestId("new-project-slug")).toHaveValue("repo");
    const probe = only(probesAfter(fixtures, from), "probe");
    expect(probe.input).toMatchObject({ repoUrl: CLEAN_URL, step: "git" });
    expect(probe.input.gitToken?.last4).toBe(last4(TOKENS.staged));
    const savedUrls = fixtures
      .callsTo("bootstrap.save", from)
      .flatMap((call) => saveInput.parse(call.input).draft?.repoUrl ?? []);
    expect(savedUrls).toContain(CLEAN_URL);
    for (const saved of savedUrls) expect(saved).toBe(CLEAN_URL);
    expect(await progressOf(client)).toMatchObject({
      step: "project",
      draft: { repoUrl: CLEAN_URL, slug: "repo" },
    });
    expect(fixtures.requestsContaining(URL_SECRET)).toEqual([]);
  });

  await test.step("7. a held-open Git step sends nothing once the surfaces flip off", async () => {
    await backToGit();
    await expect(gitContinue).toBeEnabled();
    // Marks this mount of the form: a remount drops the attribute.
    await repoUrl.evaluate((input) => {
      input.setAttribute("data-e2e-held-open", "");
    });
    fixtures.surfaces = { remotes: false, removal: false, branchEditing: false };
    const from = fixtures.mark();
    await gitContinue.click();
    // The page remounts the step on the path the server now serves.
    await expect(page.locator("[data-e2e-held-open]")).toHaveCount(0);
    await expect(repoUrl).toHaveValue(CLEAN_URL);
    // The first read after the click is the fence the submit forces.
    const [fenced] = fixtures.callsTo("remoteCutover.surfaces", from);
    if (!fenced) throw new Error("Submit read no surfaces");
    const read = await answered(fenced);
    expect(read.kind === "result" ? surfacesRead.parse(read.data) : read).toEqual({
      remotes: false,
    });
    // The remounted form reads legacy coverage, so it is on the legacy path.
    await expect
      .poll(() => fixtures.callsTo("project.repositoryCoverage", from).length)
      .toBeGreaterThan(0);
    expect(probesAfter(fixtures, from)).toEqual([]);
    expect(fixtures.callsTo("project.probeRepository", from)).toEqual([]);
    expect(fixtures.callsTo("project.createForAccount", from)).toEqual([]);
    const writes = fixtures.calls.filter((call) => call.seq > from && call.type === "mutation");
    expect(writes.filter((call) => call.path !== "bootstrap.save")).toEqual([]);
    await expect(gitHeading).toBeVisible();
  });

  let slug = "";
  await test.step("8. Skip, then Create completes setup once without a repository", async () => {
    fixtures.surfaces = { remotes: true, removal: true, branchEditing: true };
    const reload = fixtures.mark();
    await page.reload();
    await expect(gitHeading).toBeVisible();
    // Remotes coverage is read only by a form opened on the remotes path.
    await expect
      .poll(() => fixtures.callsTo("projectRemotes.coverage", reload).length)
      .toBeGreaterThan(0);
    await page.getByTestId("onboarding-git-skip").click();
    await expect(projectHeading).toBeVisible();
    expect(await progressOf(client)).toMatchObject({
      step: "project",
      draft: { connectRepository: false },
    });
    slug = await page.getByTestId("new-project-slug").inputValue();
    expect(slug).toBe("repo");

    const from = fixtures.mark();
    await page.getByTestId("new-project-save").click();
    await expect
      .poll(() => fixtures.callsTo("projectRemotes.createOnboarding", from).length)
      .toBe(1);
    const create = only(fixtures.callsTo("projectRemotes.createOnboarding", from), "create");
    if (create.input === undefined || !isJsonObject(create.input))
      throw new Error("createOnboarding sent no input");
    expect(create.input).toMatchObject({ accountId, slug });
    expect(Object.keys(create.input)).not.toContain("preview");
    expect(Object.keys(create.input)).not.toContain("gitToken");
    const created = await answered(create);
    expect(created).toMatchObject({ kind: "result", data: { slug, accountId } });
    expect(probesAfter(fixtures, from)).toEqual([]);
    expect(fixtures.callsTo("project.createForAccount", from)).toEqual([]);

    const status = await client.bootstrap.status.query(undefined, deadline());
    expect(status.isFirstRun).toBe(false);
    expect(status.progress).toBeNull();
    const projects = await client.project.listForAccount.query({ accountId }, deadline());
    expect(projects.map((project) => project.slug)).toEqual([slug]);
    expect(created.kind === "result" ? created.data : null).toMatchObject({
      id: projects[0]?.id,
    });
    expect(fixtures.remotesOf(projects[0]?.id ?? "")).toEqual([]);
    expect(fixtures.callsTo("projectRemotes.createOnboarding")).toHaveLength(1);
  });

  for (const refused of refusedTokens)
    expect(fixtures.requestsContaining(refused.last4, refused.from)).toEqual([]);
  for (const plaintext of Object.values(TOKENS))
    expect(fixtures.requestsContaining(plaintext)).toEqual([]);
  expect(fixtures.requestsContaining(URL_SECRET)).toEqual([]);
  expect(fixtures.failures).toEqual([]);
  await background.expectAllowed(fixtures.expectedDiagnostics());
  background.dispose();

  await test.step("8. Create lands on the new project", async () => {
    await expect(page).toHaveURL(new RegExp(`/${ORG_HANDLE}/${slug}$`));
  });
});
