import { readFile } from "node:fs/promises";
import { z } from "zod";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  computeLast4,
  mcpSecretBinding,
  sealSecret,
  type SecretBinding,
} from "@/lib/sealed-secret";
import {
  awaitsRelease,
  callsTool,
  listsTools,
  responds,
  script,
  submitsPlan,
} from "./helpers/agent-script";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { startFakeMcpUpstream } from "./helpers/fake-mcp-upstream";
import { storedSealedEnvelope } from "./helpers/sealed-secrets";
import { assertNoSecrets, scanSessionExport } from "./helpers/secret-export";

const BEARER = "synthetic-mcp-bearer-e2e-e456f29c";
const ACCESS = "synthetic-mcp-access-e2e-b216e974";
const REFRESH = "synthetic-mcp-refresh-e2e-1f75de2a";
const ROTATED_ACCESS = "synthetic-mcp-rotated-access-e2e-4463ce71";
const ROTATED_REFRESH = "synthetic-mcp-rotated-refresh-e2e-c9af3786";
const SENTINELS = [BEARER, ACCESS, REFRESH, ROTATED_ACCESS, ROTATED_REFRESH];

test("SEC-02: MCP credentials refresh during a session and stay out of the download", async ({
  page,
}, info) => {
  test.setTimeout(600_000);
  const upstream = await startFakeMcpUpstream({
    bearerToken: BEARER,
    oauth: {
      clientId: "fixture-public-client",
      accessToken: ACCESS,
      refreshToken: REFRESH,
      rotatedAccessToken: ROTATED_ACCESS,
      rotatedRefreshToken: ROTATED_REFRESH,
    },
    echoCredential: ROTATED_ACCESS,
  });
  try {
    await withBehavioralRuntime(
      page,
      info,
      {
        allowPrivateUpstreams: true,
        upstreamCaBundle: process.env.NODE_EXTRA_CA_CERTS,
        adapters: ["opencode", "claude"],
        scenario: (unique) => {
          const scenario = behavioralScenario(unique);
          const role = scenario.roles[0];
          const task = scenario.tasks[0];
          if (!role || !task) throw new Error("Missing behavioral scenario rows");
          role.adapter = "claude";
          role.model = "sonnet";
          task.requirePlanApproval = false;
          task.deliverable = "answer";
          return scenario;
        },
      },
      async (fixture) => {
        const { client, projectId, user } = fixture.seeded;
        const state = behavioralState(fixture);
        const initial = fixture.gate("mcp-initial-call");
        const refresh = fixture.gate("mcp-refreshed-call");
        const exported = fixture.gate("mcp-export-ready");
        const key = await client.account.publicKey.query({ accountId: user.accountId });
        const seal = async (text: string, bind: SecretBinding) => ({
          envelope: await sealSecret(key.publicKey, key.kid, text, bind),
          last4: computeLast4(text),
        });
        await client.e2e.seedLoopbackMcpIntegration.mutate({
          accountId: user.accountId,
          projectId,
          alias: "fixture-bearer",
          url: upstream.bearerUrl,
          authType: "bearer",
          bearerToken: await seal(BEARER, mcpSecretBinding("mcp-bearer", upstream.bearerUrl)),
        });
        const oauth = await client.e2e.seedLoopbackMcpIntegration.mutate({
          accountId: user.accountId,
          projectId,
          alias: "fixture-oauth",
          url: upstream.oauthUrl,
          authType: "oauth",
          oauthClientId: "fixture-public-client",
          expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
          accessToken: await seal(ACCESS, mcpSecretBinding("mcp-oauth-access", upstream.oauthUrl)),
          refreshToken: await seal(
            REFRESH,
            mcpSecretBinding("mcp-oauth-refresh", upstream.oauthUrl),
          ),
        });
        const inspect = () =>
          client.e2e.inspectMcpOAuthState.query({
            accountId: user.accountId,
            integrationId: oauth.integrationId,
          });
        const before = await test.step("SEC-02-Use-Connected-Integrations", async () => {
          const before = await inspect();
          expect(before.credentialRevision).toBe(1);
          expect(before.needsReauthAt).toBeNull();
          expect(before.accessToken).toMatchObject({
            kid: key.kid,
            bindPurpose: "mcp-oauth-access",
            bindTarget: upstream.oauthUrl,
            bindLabel: "",
          });
          expect(before.refreshToken).toMatchObject({
            kid: key.kid,
            bindPurpose: "mcp-oauth-refresh",
            bindTarget: upstream.oauthUrl,
            bindLabel: "",
          });
          assertNoSecrets(JSON.stringify(before), "initial OAuth storage", SENTINELS);
          return before;
        });
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                submitsPlan(
                  "# MCP authentication\n\nCall the bearer and OAuth resources, then repeat after a live credential refresh.",
                ),
              )
              .on(
                PLAN_APPROVED,
                listsTools({ alias: "fixture-bearer" }),
                callsTool("fixture_status", {}, { alias: "fixture-bearer" }),
                callsTool("fixture_status", {}, { alias: "fixture-oauth" }),
                awaitsRelease(initial, { timeoutMs: 120_000 }),
                callsTool("fixture_status", {}, { alias: "fixture-oauth" }),
                awaitsRelease(refresh, { timeoutMs: 120_000 }),
                callsTool("echo_credential", {}, { alias: "fixture-oauth" }),
                responds(`Provider credential echo: ${ROTATED_ACCESS}`),
                awaitsRelease(exported, { timeoutMs: 120_000 }),
              ),
          ).build(),
        );
        const identity = await test.step("SEC-02-Start-Task", async () => {
          await fixture.boot();
          await expect(page.getByTestId("task-setup-primary")).toBeEnabled({ timeout: 30_000 });
          await page.getByTestId("task-setup-primary").click();
          await fixture.waitForGate(initial, 120_000);
          expect(upstream.counters.refresh).toBe(0);
          expect(upstream.requests).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                path: "/bearer/mcp",
                rpcMethod: "tools/list",
                credential: "bearer",
                authenticated: true,
                status: 200,
              }),
              expect.objectContaining({
                path: "/bearer/mcp",
                toolName: "fixture_status",
                credential: "bearer",
                authenticated: true,
                status: 200,
              }),
              expect.objectContaining({
                path: "/oauth/mcp",
                toolName: "fixture_status",
                credential: "oauth-initial",
                authenticated: true,
                status: 200,
              }),
            ]),
          );
          const runningCoordinator = async () =>
            (await state.agents()).agents.find((agent) => agent.wireName === "coordinator");
          // SessionStarted can land after the first tool call is recorded.
          await expect
            .poll(async () => (await runningCoordinator())?.sessionId ?? null)
            .not.toBeNull();
          const coordinator = await runningCoordinator();
          if (!coordinator) throw new Error("Missing running coordinator");
          const identity = {
            id: coordinator.id,
            sessionId: coordinator.sessionId,
            executionGeneration: coordinator.executionGeneration,
          };
          return identity;
        });
        await test.step("SEC-02-Service-Rejects-Token", async () => {
          upstream.rejectCurrentAccessToken();
          await fixture.release(initial);
          await fixture.waitForGate(refresh, 120_000);
          await expect
            .poll(async () => (await inspect()).credentialRevision, { timeout: 60_000 })
            .toBe(2);
          const after = await inspect();
          expect(after.refreshLeaseId).toBeNull();
          if (!after.expiresAt || !before.expiresAt) throw new Error("OAuth expiry missing");
          expect(after.updatedAt).toBeInstanceOf(Date);
          expect(after.expiresAt.getTime()).toBeGreaterThan(after.updatedAt.getTime());
          expect(after.expiresAt.getTime()).toBeLessThanOrEqual(
            after.updatedAt.getTime() + 3_600_000,
          );
          expect(after.expiresAt.getTime()).toBeLessThan(before.expiresAt.getTime());
          expect(after.needsReauthAt).toBeNull();
          expect(after.accessToken?.ciphertext).not.toBe(before.accessToken?.ciphertext);
          expect(after.refreshToken?.ciphertext).not.toBe(before.refreshToken?.ciphertext);
          expect(after.accessToken).toMatchObject({
            bindPurpose: "mcp-oauth-access",
            bindTarget: upstream.oauthUrl,
            bindLabel: "",
          });
          expect(after.refreshToken).toMatchObject({
            bindPurpose: "mcp-oauth-refresh",
            bindTarget: upstream.oauthUrl,
            bindLabel: "",
          });
          assertNoSecrets(JSON.stringify(after), "rotated OAuth storage", SENTINELS);
          expect(upstream.counters).toEqual({
            resourceMetadata: 1,
            authorizationServerMetadata: 1,
            refresh: 1,
          });
          const oauthCalls = upstream.requests.filter(
            (request) =>
              request.path === "/oauth/mcp" &&
              (request.toolName === "fixture_status" || request.status === 401),
          );
          expect(oauthCalls.map(({ status, credential }) => ({ status, credential }))).toEqual([
            { status: 200, credential: "oauth-initial" },
            { status: 401, credential: "oauth-initial" },
            { status: 200, credential: "oauth-rotated" },
          ]);
        });
        await test.step("SEC-02-Agent-Continues", async () => {
          await fixture.release(refresh);
          await fixture.waitForGate(exported);
          expect(
            (await state.agents()).agents.filter((agent) => agent.wireName === "coordinator"),
          ).toEqual([expect.objectContaining(identity)]);
          expect(upstream.requests).toContainEqual(
            expect.objectContaining({
              path: "/oauth/mcp",
              toolName: "echo_credential",
              credential: "oauth-rotated",
              authenticated: true,
              status: 200,
            }),
          );
          const stored = await client.e2e.inspectSecrets.query({ accountId: user.accountId });
          expect(stored.droppedColumnsPresent).toEqual([]);
          expect(stored.secrets).toHaveLength(3);
          for (const row of stored.secrets) {
            expect(row.bindPurpose).toMatch(/^mcp-(bearer|oauth-access|oauth-refresh)$/);
            expect(storedSealedEnvelope(row)).toMatchObject({
              v: 2,
              bind: { target: row.bindTarget, label: row.bindLabel },
            });
          }
          assertNoSecrets(JSON.stringify(stored), "secret storage", SENTINELS);
        });
        await test.step("SEC-02-Download-Session", async () => {
          await page
            .getByTestId(`sidebar-agent-row-${identity.id}`)
            .getByRole("button", { name: "Agent actions" })
            .click();
          const downloadPromise = page.waitForEvent("download", { timeout: 180_000 });
          await page.getByRole("menuitem", { name: "Download session", exact: true }).click();
          const downloaded = await downloadPromise;
          const path = await downloaded.path();
          if (!path) throw new Error("Missing export download path");
          const scan = await scanSessionExport(await readFile(path), SENTINELS);
          expect(scan.castOutput).toContain("Provider credential echo: [redacted]");
          expect(scan.events).toContain("ExternalMcpCall");
          expect(scan.events).toContain("fixture-oauth");
          expect(scan.events).toContain("echo_credential");
          // The native source proves the scripted response contains the credential before export redaction.
          const native = z
            .object({ sessionPath: z.string() })
            .parse(
              JSON.parse(
                await readFile(
                  join(fixture.fakeAgentDir, "claude-sessions", `${identity.sessionId ?? ""}.json`),
                  "utf8",
                ),
              ),
            );
          expect(await readFile(native.sessionPath, "utf8")).toContain(ROTATED_ACCESS);
        });
        await fixture.release(exported);
      },
    );
    await test.step("SEC-02-Complete-Session", () => {
      upstream.assertNoErrors();
    });
  } finally {
    await upstream.close();
  }
});
