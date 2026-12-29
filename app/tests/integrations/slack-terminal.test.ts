import { externalFailureFromError } from "@/server/external-failure/cause";
import { encryptAppSecret } from "@/server/app-secrets";
import { appSecretFingerprint } from "@/server/app-secrets/aead";
/** Administrative channel teardown and account-owned token revocation. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  accountIntegrations,
  integrationChannelRebinds,
  taskChannels,
  externalIdentities,
  projectIntegrations,
  slackInstallationSecrets,
  workflows,
} from "@/server/db/schema";
import { clearSlackSelfIdentityCache } from "@/server/integrations/slack/echo";
import {
  asSlackAccountIntegration,
  flattenSlackBindingContext,
  SlackApiError,
} from "@/server/integrations/slack/client";
import {
  revokeSlackBindingToken,
  drainSlackProjectBindingsForDeletion,
} from "@/server/integrations/slack/teardown";
import type { IntegrationRow } from "@/server/integrations/slack/client";
import {
  loadSlackBindingContext,
  type SlackBindingContext,
} from "@/server/integrations/slack/access";
import { loadSlackAccountIntegration } from "@/server/integrations/slack/provider-storage";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import type { ScaffoldResult } from "../helpers/fixtures";
import { createFakeSlackClient, type FakeSlackClient } from "../helpers/fake-slack";
import { seedSlackIntegration, seedSlackTaskChannel } from "../helpers/slack";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
    isRuntimeConnected: vi.fn(() => false),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
    DEFAULT_COMMAND_TIMEOUT_MS: 5000,
  };
});

const TEAM = "T1";
const BOT_USER = "U08BOT001";
const HUMAN = "U08HUMAN01";

beforeEach(() => {
  process.env.VITEST = "true";
  clearSlackSelfIdentityCache();
});

interface Fixture {
  db: TestDb;
  pglite: Parameters<typeof destroyTestDatabase>[0];
  scaffold: ScaffoldResult;
  integration: IntegrationRow;
  context: SlackBindingContext;
  client: FakeSlackClient;
  taskId: string;
}

/** A binding with one live conversation in `CHANNEL`, created the real way. */
async function fixture(): Promise<Fixture> {
  const { db, pglite } = await createTestDatabase();
  const scaffold = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
  await db
    .update(workflows)
    .set({ isCollabWorkflow: true })
    .where(eq(workflows.id, scaffold.workflowId));
  const seeded = await seedSlackIntegration(db, scaffold, {
    integration: { botUserId: BOT_USER, appId: null },
  });
  const context = await loadSlackBindingContext(db, {
    bindingId: seeded.binding.id,
    projectId: scaffold.projectId,
  });
  if (!context) throw new Error("Slack binding is not accessible");
  const integration = flattenSlackBindingContext(context);
  await db.insert(externalIdentities).values({
    id: ulid(),
    accountId: scaffold.accountId,
    provider: "slack",
    externalWorkspaceId: TEAM,
    externalUserId: HUMAN,
    userId: scaffold.userId,
    provenance: "admin_mapping",
  });
  const client = createFakeSlackClient({
    authTest: { user_id: BOT_USER, bot_id: "B08BOT001", team_id: TEAM },
  });
  return { db, pglite, scaffold, integration, context, client, taskId: scaffold.taskId };
}

// Deletion disables and drains a binding, but that alone leaves its bot
// token untouched and fully usable by anyone who holds it — "unc stopped
// using it" is not "it stopped working". `revokeSlackBindingToken` is the
// call that closes that gap.
describe("revokeSlackBindingToken", () => {
  function fakeRevokeClient(behavior: () => Promise<{ revoked: boolean }>) {
    const calls: ({ test?: boolean } | null)[] = [];
    return {
      client: {
        authRevoke: (opts?: { test?: boolean }) => {
          calls.push(opts ?? null);
          return behavior();
        },
      },
      calls,
    };
  }

  async function disableAccountIntegration(f: Fixture, botToken?: string) {
    const [row] = await f.db
      .update(accountIntegrations)
      .set({
        disabledAt: new Date(),
        disabledReason: "disconnected",
      })
      .where(eq(accountIntegrations.id, f.context.integration.id))
      .returning();
    if (!row) throw new Error("Account integration vanished");
    if (botToken) {
      await f.db
        .update(slackInstallationSecrets)
        .set({
          botToken: encryptAppSecret(
            { table: "slack_installation_secrets", column: "bot_token_ciphertext", rowId: row.id },
            botToken,
          ),
          botTokenFingerprint: appSecretFingerprint(botToken),
        })
        .where(eq(slackInstallationSecrets.accountIntegrationId, row.id));
    }
    const runtime = await loadSlackAccountIntegration(f.db, row.id);
    if (!runtime) throw new Error("Slack storage vanished");
    return asSlackAccountIntegration(runtime);
  }

  it("throws if the binding is not disabled yet — the ordering invariant", async () => {
    const f = await fixture();
    try {
      // `f.integration` is still enabled: revoking now would open the exact
      // window the ordering argument in the doc comment exists to close.
      await expect(
        revokeSlackBindingToken(f.db, asSlackAccountIntegration(f.context.integration)),
      ).rejects.toThrow(/not disabled yet/);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("calls authRevoke and resolves revoked, once the binding is disabled", async () => {
    const f = await fixture();
    try {
      const integration = await disableAccountIntegration(f);
      const { client, calls } = fakeRevokeClient(() => Promise.resolve({ revoked: true }));

      const outcome = await revokeSlackBindingToken(f.db, integration, {
        clientFactory: () => client,
      });

      expect(outcome).toEqual({ kind: "revoked" });
      expect(calls).toHaveLength(1);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("skips revoke when another live binding shares the identical token, and leaves that binding untouched", async () => {
    const f = await fixture();
    try {
      const shared = "xoxb-shared-across-projects";
      const otherScaffold = await scaffoldTask(f.db, {
        withWorker: false,
        taskNumber: 9201,
        taskSlug: "shared-token-project",
      });
      const sibling = await seedSlackIntegration(f.db, otherScaffold, {
        integration: { botToken: shared },
      });
      const [beforeSibling] = await f.db
        .select()
        .from(projectIntegrations)
        .where(eq(projectIntegrations.id, sibling.binding.id));

      const integration = await disableAccountIntegration(f, shared);
      const { client, calls } = fakeRevokeClient(() => Promise.resolve({ revoked: true }));

      const outcome = await revokeSlackBindingToken(f.db, integration, {
        clientFactory: () => client,
      });

      expect(outcome).toEqual({ kind: "skipped_shared" });
      expect(calls).toHaveLength(0);
      const [after] = await f.db
        .select()
        .from(projectIntegrations)
        .where(eq(projectIntegrations.id, sibling.binding.id));
      expect(after).toEqual(beforeSibling);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("revokes once both siblings are disabled and excluded from each other's sharing check", async () => {
    const f = await fixture();
    try {
      const shared = "xoxb-shared-across-projects-2";
      const otherScaffold = await scaffoldTask(f.db, {
        withWorker: false,
        taskNumber: 9202,
        taskSlug: "shared-token-project-2",
      });
      const sibling = await seedSlackIntegration(f.db, otherScaffold, {
        integration: { botToken: shared },
      });

      const integration = await disableAccountIntegration(f, shared);
      await f.db
        .update(accountIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "disconnected" })
        .where(eq(accountIntegrations.id, sibling.integration.id));
      const { client, calls } = fakeRevokeClient(() => Promise.resolve({ revoked: true }));

      const outcome = await revokeSlackBindingToken(f.db, integration, {
        excludeIntegrationIds: [sibling.integration.id],
        clientFactory: () => client,
      });

      expect(outcome).toEqual({ kind: "revoked" });
      expect(calls).toHaveLength(1);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("resolves a permanent auth failure as revoked — the token is already dead, which is the goal state", async () => {
    const f = await fixture();
    try {
      const integration = await disableAccountIntegration(f);
      const { client } = fakeRevokeClient(() =>
        Promise.reject(new SlackApiError("auth.revoke", "invalid_auth")),
      );

      const outcome = await revokeSlackBindingToken(f.db, integration, {
        clientFactory: () => client,
      });

      expect(outcome).toEqual({ kind: "revoked" });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("blocks on a transient failure instead of abandoning the token", async () => {
    const f = await fixture();
    try {
      const integration = await disableAccountIntegration(f);
      const failure = new SlackApiError("auth.revoke", "network_error");
      const { client } = fakeRevokeClient(() => Promise.reject(failure));
      await expect(
        revokeSlackBindingToken(f.db, integration, { clientFactory: () => client }),
      ).rejects.toBe(failure);
      expect(externalFailureFromError(failure)).toMatchObject({
        admission: { key: { workKind: "slack_housekeeping:auth.revoke" } },
        failure: { disposition: "transient" },
      });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("abandons the token on a transient failure when forced, reporting the code for audit", async () => {
    const f = await fixture();
    try {
      const integration = await disableAccountIntegration(f);
      const { client } = fakeRevokeClient(() =>
        Promise.reject(new SlackApiError("auth.revoke", "rate_limited")),
      );

      const outcome = await revokeSlackBindingToken(f.db, integration, {
        clientFactory: () => client,
        forceAbandon: true,
      });

      expect(outcome).toEqual({ kind: "abandoned", code: "rate_limited" });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

it("project drain closes core channels and fences the binding revision without disabling its installation", async () => {
  const f = await fixture();
  try {
    const channel = await seedSlackTaskChannel(f.db, f.scaffold, {
      channel: "C_TEARDOWN",
      ts: "1.0",
    });
    await drainSlackProjectBindingsForDeletion(f.db, f.scaffold.projectId);
    const [binding] = await f.db
      .select()
      .from(projectIntegrations)
      .where(eq(projectIntegrations.id, f.context.binding.id));
    const [installation] = await f.db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, f.context.integration.id));
    const [demand] = await f.db
      .select()
      .from(integrationChannelRebinds)
      .where(eq(integrationChannelRebinds.bindingId, f.context.binding.id));
    const [closed] = await f.db.select().from(taskChannels).where(eq(taskChannels.id, channel.id));
    expect(binding).toMatchObject({
      disabledReason: "project_deleted",
      bindingRevision: f.context.binding.bindingRevision + 1,
    });
    expect(binding?.disabledAt).toBeInstanceOf(Date);
    expect(installation?.disabledAt).toBeNull();
    expect(installation?.accessRevision).toBe(f.context.integration.accessRevision);
    expect(demand).toMatchObject({
      disableBindingRevFloor: binding?.bindingRevision,
      disableAccessRevFloor: null,
    });
    expect(closed?.status).toBe("closed");
    expect(closed?.closedAt).toBeInstanceOf(Date);
  } finally {
    await destroyTestDatabase(f.pglite);
  }
});
