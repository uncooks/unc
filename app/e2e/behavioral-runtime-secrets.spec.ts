import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { assertNoSecrets, decodedStrings, scanSessionExport } from "./helpers/secret-export";
import { z } from "zod";
import {
  awaitsRelease,
  commits,
  editsFiles,
  responds,
  runsCommands,
  script,
  submitsPlan,
  submitsResult,
} from "./helpers/agent-script";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { storedSealedEnvelope } from "./helpers/sealed-secrets";
import { createGitLabWebhooks } from "./helpers/gitlab-webhooks";
import { behavioralState } from "./helpers/behavioral-state";
import {
  attachRepositoryWithToken,
  enterMcpBearer,
  enterRuntimeEnvironment,
} from "./helpers/secret-entry";

const GIT_TOKEN = "loopback-fixture-token";
const MCP_BEARER = "synthetic-behavioral-mcp-bearer-32ce7f09";
const ENV_NAME = "UNC_SYNTHETIC_SEALED_SECRET";
const ENV_VALUE = 'synthetic-runtime-env-42bd9a71\nsecond-line-"quoted"-9f03';
const SENTINELS = [GIT_TOKEN, MCP_BEARER, ENV_VALUE];

test("SEC-01: Git and environment credentials stay out of downloaded sessions", async ({
  page,
}, info) => {
  test.setTimeout(600_000);
  let organizationHandle = "";
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      allowPrivateUpstreams: true,
      upstreamCaBundle: process.env.NODE_EXTRA_CA_CERTS,
      adapters: ["opencode", "claude"],
      scenario: (unique) => {
        const scenario = behavioralScenario(unique);
        organizationHandle = scenario.user.organizationHandle;
        const coordinator = scenario.roles[0];
        if (!coordinator) throw new Error("Missing coordinator role");
        coordinator.adapter = "claude";
        coordinator.model = "sonnet";
        const task = scenario.tasks[0];
        if (!task) throw new Error("Missing task");
        task.requirePlanApproval = false;
        task.deliverable = "answer";
        task.validationEffort = "off";
        return scenario;
      },
    },
    async (fixture) => {
      const provider = fixture.provider;
      if (!provider) throw new Error("Missing fake GitLab");
      const client = fixture.seeded.client;
      const state = behavioralState(fixture);
      await test.step("SEC-01-Choose-Project", async () => {
        expect(
          (await client.project.get.query({ id: fixture.seeded.projectId })).repoUrl,
        ).toBeNull();
        expect(
          (await client.e2e.inspectSecrets.query({ accountId: fixture.seeded.user.accountId }))
            .secrets,
        ).toEqual([]);
      });
      const echoed = fixture.gate("secrets-echoed");
      const published = fixture.gate("secrets-published");
      const wrongUrl = new URL(provider.repoUrl);
      wrongUrl.username = "x-access-token";
      wrongUrl.password = "synthetic-wrong-token-6a147e";
      const wrongPush = `set +e; output=$(GIT_TERMINAL_PROMPT=0 git -c credential.helper= push '${wrongUrl.href}' HEAD:refs/heads/rejected-secret-probe 2>&1); status=$?; test "$status" -ne 0 && [[ "$output" == *'Authentication failed'* ]]`;
      const quotedEnv = `'${ENV_VALUE.replaceAll("'", "'\\''")}'`;
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              submitsPlan(
                "# Plan\n\nCheck secret delivery, commit a synthetic file, and wait for export.",
              ),
            )
            .on(
              PLAN_APPROVED,
              runsCommands(`test "$${ENV_NAME}" = ${quotedEnv}`, wrongPush),
              editsFiles({ "secret-check.txt": "Synthetic sealed-secret check.\n" }),
              commits("test: verify sealed runtime delivery", ["secret-check.txt"]),
              responds(`Environment echo: ${ENV_VALUE}`),
              awaitsRelease(echoed, { timeoutMs: 120_000 }),
              submitsResult({
                command_id: "secrets-result",
                summary: "Secret delivery and authenticated push checked.",
              }),
              awaitsRelease(published, { timeoutMs: 120_000 }),
            ),
        ).build(),
      );
      await test.step("SEC-01-Connect-Repository", async () => {
        provider.setMemberAccessLevel("1", 40);
        await fixture.boot({
          afterConnect: async (runtimeId) => {
            await fixture.navigate();
            await attachRepositoryWithToken(
              page,
              fixture.seeded.projectId,
              provider.repoUrl,
              GIT_TOKEN,
            );
            await enterMcpBearer(page, organizationHandle, "sealed-runtime-mcp", MCP_BEARER);
            await enterRuntimeEnvironment(page, organizationHandle, runtimeId, ENV_NAME, ENV_VALUE);
            const stored = await client.e2e.inspectSecrets.query({
              accountId: fixture.seeded.user.accountId,
            });
            expect(
              stored.secrets.map((row) => ({ scope: row.scope, name: row.name, last4: row.last4 })),
            ).toEqual(
              expect.arrayContaining([
                { scope: "account", name: "mcp_bearer_token", last4: MCP_BEARER.slice(-4) },
                { scope: "account", name: "git_pat_token", last4: GIT_TOKEN.slice(-4) },
                { scope: "runtime", name: ENV_NAME, last4: ENV_VALUE.slice(-4) },
              ]),
            );
            expect(stored.secrets).toHaveLength(3);
            for (const row of stored.secrets) {
              expect(row.kid).toBeTruthy();
              const envelope = storedSealedEnvelope(row);
              expect(envelope.v).toBe(2);
              expect(envelope.enc).toBeTruthy();
              expect(row.bindPurpose).toBeTruthy();
              expect(row.bindTarget).toBe(
                row.name === "git_pat_token"
                  ? new URL(provider.repoUrl).origin
                  : row.scope === "runtime"
                    ? ""
                    : "https://synthetic-mcp.example.test/mcp",
              );
              expect(row.bindLabel).toBe(row.scope === "runtime" ? ENV_NAME : "");
            }
            assertNoSecrets(JSON.stringify(stored), "inspectSecrets", SENTINELS);
          },
        });
        expect(provider.requests).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              method: "GET",
              path: "/api/v4/projects/fixture%2Frepository",
              status: 200,
            }),
            expect.objectContaining({ method: "GET", path: "/api/v4/user", status: 200 }),
          ]),
        );
      });
      const commitSha = await test.step("SEC-01-Agent-Pushes", async () => {
        await page.getByTestId("task-setup-deliverable-code").click();
        await expect(page.getByTestId("task-setup-deliverable-code")).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        await expect(page.getByTestId("task-setup-primary")).toBeEnabled({ timeout: 30_000 });
        await page.getByTestId("task-setup-primary").click();
        await fixture.waitForGate(echoed, 120_000);
        expect(provider.branchHead("rejected-secret-probe")).toBeNull();
        await expect
          .poll(
            async () => (await state.artifacts()).artifacts.some((row) => row.type === "commit"),
            { timeout: 60_000 },
          )
          .toBe(true);
        const commit = (await state.artifacts()).artifacts.find((row) => row.type === "commit");
        const commitSha = z
          .string()
          .regex(/^[a-f0-9]{40}$/)
          .parse(commit?.refData.sha);
        await client.task.gitPush.mutate(state.owner);
        await expect
          .poll(() => provider.branchHead(fixture.branch("coordinator")), { timeout: 60_000 })
          .toBe(commitSha);
        expect(provider.receivePackAttempts.some((attempt) => !attempt.rejected)).toBe(true);
        return commitSha;
      });
      await test.step("SEC-01-Agent-Submits-Result", async () => {
        await fixture.release(echoed);
        await fixture.waitForGate(published, 120_000);
        await client.e2e.dispatchTaskEffects.mutate({
          ...state.owner,
          kinds: ["result_publish"],
          timeoutMs: 120_000,
        });
        await expect
          .poll(async () => (await state.results()).currentResult?.attempts.at(-1)?.publication, {
            timeout: 120_000,
          })
          .toMatchObject({
            state: "designated",
            designation: { submittedHeadSha: commitSha, pullRequestNumber: 1 },
          });
        expect(provider.requests).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              method: "POST",
              path: expect.stringMatching(
                /^\/api\/v4\/projects\/(?:1|fixture%2Frepository)\/merge_requests$/,
              ),
              body: expect.objectContaining({
                source_branch: fixture.branch("coordinator"),
                target_branch: "main",
              }),
              status: 201,
            }),
          ]),
        );
      });
      await test.step("SEC-01-GitLab-Checks-Mergeability", async () => {
        const hooks = createGitLabWebhooks({ provider, baseURL: info.project.use.baseURL ?? "" });
        await hooks.ensureRegistered(client, fixture.seeded.projectId);
        const requestsBeforeHook = provider.requests.length;
        const delivery = await hooks.deliver(hooks.mergeRequestHook(1, "checking"));
        expect(delivery.status).toBe(200);
        await expect
          .poll(
            () =>
              provider.requests
                .slice(requestsBeforeHook)
                .some(
                  (request) =>
                    request.method === "GET" &&
                    /^\/api\/v4\/projects\/(?:1|fixture%2Frepository)\/merge_requests\/1\?with_merge_status_recheck=true$/.test(
                      request.path,
                    ) &&
                    request.status === 200,
                ),
            { timeout: 60_000 },
          )
          .toBe(true);
      });
      await test.step("SEC-01-Download-Session", async () => {
        const coordinator = (await state.agents()).agents.find(
          (row) => row.wireName === "coordinator",
        );
        if (!coordinator?.sessionId) throw new Error("Missing running coordinator session");
        const native = z
          .object({ sessionPath: z.string() })
          .parse(
            JSON.parse(
              await readFile(
                join(fixture.fakeAgentDir, "claude-sessions", `${coordinator.sessionId}.json`),
                "utf8",
              ),
            ),
          );
        const nativeRows = (await readFile(native.sessionPath, "utf8"))
          .split("\n")
          .filter(Boolean)
          .map((line) => z.json().parse(JSON.parse(line)));
        expect(nativeRows.flatMap(decodedStrings).join("\n")).toContain(ENV_VALUE);
        await page
          .getByTestId(`sidebar-agent-row-${coordinator.id}`)
          .getByRole("button", { name: "Agent actions" })
          .click();
        const downloadPromise = page.waitForEvent("download", { timeout: 180_000 });
        await page.getByRole("menuitem", { name: "Download session", exact: true }).click();
        const download = await downloadPromise;
        const path = await download.path();
        if (!path) throw new Error("Session download has no local path");
        const exported = await scanSessionExport(await readFile(path), SENTINELS);
        expect(exported.castOutput).toContain("[redacted]");
      });
      await fixture.release(published);
    },
  );
});
