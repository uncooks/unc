import { and, asc, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { externalIdentities, users } from "@/server/db/schema";
import { isSlackUserId } from "./client";

type Reader = Pick<AppDb, "select">;

/** How a Slack message names one unc user. */
export interface SlackPerson {
  /** Their Slack id in the destination workspace, when they have one mapped. */
  slackUserId: string | null;
  /** Their unc name, used when no Slack id is mapped. */
  name: string;
}

/**
 * Name a unc user for a message in one Slack workspace: their mapped Slack id
 * there, else their unc name. Server-derived end to end, so a caller may
 * mention the id even when the person never spoke in the thread.
 */
export async function slackPersonFor(
  db: Reader,
  args: { accountId: string; externalWorkspaceId: string | null; userId: string },
): Promise<SlackPerson | null> {
  const [user] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, args.userId))
    .limit(1);
  if (!user) return null;
  const [identity] = args.externalWorkspaceId
    ? await db
        .select({ externalUserId: externalIdentities.externalUserId })
        .from(externalIdentities)
        .where(
          and(
            eq(externalIdentities.accountId, args.accountId),
            eq(externalIdentities.provider, "slack"),
            eq(externalIdentities.externalWorkspaceId, args.externalWorkspaceId),
            eq(externalIdentities.userId, args.userId),
          ),
        )
        .orderBy(asc(externalIdentities.id))
        .limit(1)
    : [];
  const slackUserId =
    identity && isSlackUserId(identity.externalUserId) ? identity.externalUserId : null;
  return { slackUserId, name: user.name };
}
