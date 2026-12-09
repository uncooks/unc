import { createHash } from "node:crypto";
import {
  effectiveGitEmail,
  listAccountProjectGitIdentities,
  listProjectGitEmailPeers,
} from "@/server/engine/git-identity";
import type { Notice } from "@/lib/notices";
import type { NoticeContext, NoticeSource } from "@/server/notices/types";

async function run({ accountId, db, userId }: NoticeContext): Promise<Notice[]> {
  if (accountId === null) return [];

  const projects = await listAccountProjectGitIdentities(db, { accountId, userId });
  const viewerEmails = new Map(
    projects.map(({ projectId, gitEmail, email, override }) => [
      projectId,
      effectiveGitEmail(gitEmail, email, override),
    ]),
  );
  const peers = await listProjectGitEmailPeers(db, {
    projectIds: [...viewerEmails.keys()],
    userId,
  });

  // Forges attribute commits by email, so two users with the same commit
  // address on a project appear as one identity despite their distinct names.
  const byEmail = new Map<string, (typeof peers)[number][]>();
  for (const peer of peers) {
    const email = effectiveGitEmail(peer.gitEmail, peer.email, peer.override);
    if (email !== viewerEmails.get(peer.projectId)) continue;

    const matches = byEmail.get(email);
    if (matches) matches.push(peer);
    else byEmail.set(email, [peer]);
  }

  return [...byEmail.keys()].sort().map((email) => {
    const matches = byEmail.get(email) ?? [];
    const labels = matches.map((peer) => `${peer.name} on ${peer.projectSlug}`).sort();
    const shown = labels.slice(0, 3).join(", ");
    const more = labels.length > 3 ? ` and ${String(labels.length - 3)} more` : "";
    const pairs = matches.map((peer) => `${peer.projectId}:${peer.userId}`).sort();
    return {
      key: `duplicateGitEmail:${accountId}:${email}`,
      kind: "duplicateGitEmail",
      level: "warning",
      message: `You share the git email ${email} with ${shown}${more}. GitHub and GitLab attribute those commits to a single account.`,
      fingerprint: createHash("sha256").update(pairs.join(",")).digest("hex"),
      action: { type: "accountSettings", tab: "profile", label: "Change git email" },
    };
  });
}

export const duplicateGitEmailSource: NoticeSource = { kinds: ["duplicateGitEmail"], run };
