import { eq } from "drizzle-orm";
import { members } from "@/server/db/schema";
import { effectiveGitEmail, listAccountProjectGitIdentities } from "@/server/engine/git-identity";
import { projectRepositoryMetadata } from "@/server/git/project-repository-metadata";
import { remotePatOwnerEmails } from "@/server/git/remote-connection";
import type { Notice } from "@/lib/notices";
import type { NoticeContext, NoticeSource } from "@/server/notices/types";

/**
 * On a shared project, warn when the viewer has not chosen a commit address
 * and its default repository selects a PAT owned by someone else.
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

  const projects = (await listAccountProjectGitIdentities(db, { accountId, userId })).filter(
    ({ override, gitEmail }) => !override?.trim() && !gitEmail?.trim(),
  );
  const metadata = await projectRepositoryMetadata(
    db,
    projects.map(({ projectId }) => projectId),
    { accountId },
  );
  const targets = projects.flatMap((project) => {
    const remote = metadata.get(project.projectId);
    return remote?.remoteId && !remote.conflicted
      ? [{ ...project, remoteId: remote.remoteId, accountId }]
      : [];
  });
  const ownerEmails = await remotePatOwnerEmails(db, targets);
  const notices: Notice[] = [];
  for (const [index, { projectId, projectSlug, email }] of targets.entries()) {
    const tokenEmail = ownerEmails[index]?.trim().toLowerCase();
    const login = effectiveGitEmail(null, email);
    if (!tokenEmail || tokenEmail === login) continue;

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
