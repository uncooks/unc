import type { AppDb } from "@/server/db/client";
import { recordSlackBotId } from "./provider-storage";
import type { SlackAccountIntegrationRow, SlackClient } from "./client";
import type { SlackSelfIdentity } from "./echo";

interface CachedIdentity {
  botId: string;
  lifecycleRevision: number;
  botUserId: string;
  workspaceId: string;
  expiresAt: number;
}
const identities = new Map<string, CachedIdentity>();

/** Strict admission/provenance identity: partial identity never admits an own-message echo. */
export async function resolveSlackSelfIdentityStrict(
  db: AppDb,
  installation: SlackAccountIntegrationRow,
  client: SlackClient,
  signal?: AbortSignal,
): Promise<SlackSelfIdentity & { botId: string }> {
  if (!installation.botUserId) throw new Error("slack_bot_identity_unavailable");
  const cached = identities.get(installation.id);
  let botId =
    installation.botId ??
    (cached &&
    cached.lifecycleRevision === installation.lifecycleRevision &&
    cached.botUserId === installation.botUserId &&
    cached.workspaceId === installation.externalWorkspaceId &&
    cached.expiresAt > Date.now()
      ? cached.botId
      : null);
  if (!botId) {
    const auth = await client.authTest({ signal });
    if (
      !auth.bot_id ||
      auth.user_id !== installation.botUserId ||
      (auth.is_enterprise_install !== true && auth.team_id !== installation.externalWorkspaceId)
    )
      throw new Error("slack_bot_identity_unavailable");
    botId = auth.bot_id;
    if (
      !(await recordSlackBotId(
        db,
        {
          accountIntegrationId: installation.id,
          accountId: installation.accountId,
          lifecycleRevision: installation.lifecycleRevision,
          accessRevision: installation.accessRevision,
        },
        botId,
      ))
    )
      throw new Error("slack_bot_identity_changed");
    identities.set(installation.id, {
      botId,
      lifecycleRevision: installation.lifecycleRevision,
      botUserId: installation.botUserId,
      workspaceId: installation.externalWorkspaceId,
      expiresAt: Date.now() + 60 * 60_000,
    });
  }
  return { botId, botUserId: installation.botUserId, appId: installation.appId };
}
