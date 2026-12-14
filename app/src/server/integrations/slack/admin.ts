import {
  AccountDeletionStartedError,
  lockAccountNotDeleting,
} from "@/server/db/account-deletion-authority";
import { requestIntegrationLoopSeedReconciliation } from "@/server/integrations/routing/loop-seeds";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { accountIntegrations, slackInstallationSecrets } from "@/server/db/schema";
import {
  createSlackAuthTestClient,
  SlackApiError,
  type SlackAuthTest,
} from "@/server/integrations/slack/client";
import {
  createSlackInstallationStorage,
  rotateSlackInstallationStorage,
  type SlackInstallationAdminProjection,
} from "@/server/integrations/slack/provider-storage";

/** Stable adapter failure. It never retains credentials or provider response bodies. */
export class SlackAdminError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "SlackAdminError";
  }
}

function safeSlackAuthFailure(error: Error): string {
  const code = error instanceof SlackApiError ? error.code : "slack_auth_failed";
  return /^[a-zA-Z0-9_.-]{1,80}$/.test(code) ? code : "slack_auth_failed";
}

async function verifyCredentials(
  botToken: string,
  workspaceId: string,
  expectedBotUserId?: string,
): Promise<SlackAuthTest> {
  let authTest: SlackAuthTest;
  try {
    authTest = await createSlackAuthTestClient(
      { token: botToken },
      { externalWorkspaceId: workspaceId, botUserId: expectedBotUserId },
    ).authTest();
  } catch (error) {
    throw new SlackAdminError(
      safeSlackAuthFailure(error instanceof Error ? error : new Error("slack_auth_failed")),
    );
  }
  if (authTest.is_enterprise_install !== true && authTest.team_id !== workspaceId) {
    throw new SlackAdminError("workspace_token_mismatch");
  }
  if (expectedBotUserId !== undefined && authTest.user_id !== expectedBotUserId) {
    throw new SlackAdminError("bot_identity_mismatch");
  }
  return authTest;
}

export async function connectSlackInstallation(
  db: AppDb,
  input: Readonly<{
    accountId: string;
    createdBy: string;
    externalWorkspaceId: string;
    botToken: string;
    signingSecret: string;
  }>,
): Promise<{
  accountIntegrationId: string;
  /** From `auth.test`, so the caller can name the workspace on the very next
   *  screen without waiting for a projection read. */
  externalWorkspaceName: string | null;
  lifecycleRevision: 0;
  accessRevision: 0;
}> {
  // BEFORE `auth.test`. `(accountId, externalWorkspaceId)` is unique and a
  // disconnected installation keeps its row, so a second connect attempt for a
  // workspace already here is answered by name — with no outbound call, and
  // without a stale or revoked token turning "already connected" into a
  // credential error. The way back is rotation on the row that exists.
  const [existing] = await db
    .select({ id: slackInstallationSecrets.accountIntegrationId })
    .from(slackInstallationSecrets)
    .where(
      and(
        eq(slackInstallationSecrets.accountId, input.accountId),
        eq(slackInstallationSecrets.externalWorkspaceId, input.externalWorkspaceId),
      ),
    )
    .limit(1);
  if (existing) throw new SlackAdminError("workspace_already_connected");
  const authTest = await verifyCredentials(input.botToken, input.externalWorkspaceId);
  const now = new Date();
  const id = ulid();
  try {
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, input.accountId);
      await tx.insert(accountIntegrations).values({
        id,
        accountId: input.accountId,
        provider: "slack",
        accessMode: "selected_projects",
        // `auth.test` has already named the workspace, so nothing asks an admin
        // to name it a second time. The id is the fallback for the enterprise
        // installs where Slack returns no team name.
        displayName: authTest.team ?? input.externalWorkspaceId,
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now,
      });
      await createSlackInstallationStorage(tx, {
        accountIntegrationId: id,
        accountId: input.accountId,
        externalWorkspaceId: input.externalWorkspaceId,
        externalWorkspaceName: authTest.team ?? null,
        botToken: input.botToken,
        signingSecret: input.signingSecret,
        botUserId: authTest.user_id,
        botId: authTest.bot_id ?? null,
        selfServeClaimEnabled: true,
        healthCheckedAt: now,
        createdAt: now,
      });
    });
  } catch (error) {
    if (error instanceof SlackAdminError || error instanceof AccountDeletionStartedError)
      throw error;
    throw new SlackAdminError("slack_auth_failed");
  }
  requestIntegrationLoopSeedReconciliation();
  return {
    accountIntegrationId: id,
    externalWorkspaceName: authTest.team ?? null,
    lifecycleRevision: 0,
    accessRevision: 0,
  };
}

export async function rotateSlackInstallationCredentials(
  db: AppDb,
  original: SlackInstallationAdminProjection,
  input: Readonly<{ botToken: string; signingSecret: string }>,
): Promise<{ accountIntegrationId: string; lifecycleRevision: number }> {
  const authTest = await verifyCredentials(
    input.botToken,
    original.externalWorkspaceId,
    original.botUserId,
  );
  let rotated;
  try {
    rotated = await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, original.accountId);
      return rotateSlackInstallationStorage(
        tx,
        {
          accountIntegrationId: original.id,
          accountId: original.accountId,
          lifecycleRevision: original.lifecycleRevision,
          accessRevision: original.accessRevision,
        },
        {
          botToken: input.botToken,
          signingSecret: input.signingSecret,
          botUserId: authTest.user_id,
          botId: authTest.bot_id ?? null,
          externalWorkspaceName: authTest.team ?? null,
          checkedAt: new Date(),
        },
      );
    });
  } catch (error) {
    if (error instanceof AccountDeletionStartedError) throw error;
    throw new SlackAdminError("slack_auth_failed");
  }
  if (!rotated) throw new SlackAdminError("integration_lifecycle_changed");
  return { accountIntegrationId: rotated.id, lifecycleRevision: rotated.lifecycleRevision };
}
