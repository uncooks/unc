import { eq } from "drizzle-orm";
import { members } from "@/server/db/schema";
import { effectiveGitEmail, listAccountProjectGitIdentities } from "@/server/engine/git-identity";
import type { Notice } from "@/lib/notices";
import type { NoticeContext, NoticeSource } from "@/server/notices/types";

/**
 * On a shared project, warn when the viewer has not chosen a commit address
 * and the project's token belongs to a known address other than their login.
 * Solo accounts, explicit choices, and tokens with unknown owners are exempt.
 */
async function run({ accountId, db, userId }: NoticeContext): Promise<Notice[]> {
  if (accountId === null) return [];

  const memberRows = await db
    .select({ userId: members.userId })
    .from(members)
    .where(eq(members.organizationId, accountId))
    .limit(2);
  if (memberRows.length < 2) return [];

  const projects = await listAccountProjectGitIdentities(db, { accountId, userId });
  const notices: Notice[] = [];
  for (const { projectId, projectSlug, tokenEmail, email, gitEmail, override } of projects) {
    if (override?.trim() || gitEmail?.trim()) continue;
    const login = effectiveGitEmail(null, email);
    if (tokenEmail === null || tokenEmail === login) continue;

    notices.push({
      key: `missingGitIdentity:${accountId}:${projectId}`,
      kind: "missingGitIdentity",
      level: "warning",
      message: `Set a git email — your commits on ${projectSlug} are authored as ${login}, but the project pushes with a token owned by ${tokenEmail}.`,
      // A token rotated to a new owner re-raises the notice through a live mute.
      fingerprint: `${projectId}:${tokenEmail}`,
      action: { type: "accountSettings", tab: "profile", label: "Set git email" },
    });
  }
  return notices;
}

export const missingGitIdentitySource: NoticeSource = { kinds: ["missingGitIdentity"], run };
