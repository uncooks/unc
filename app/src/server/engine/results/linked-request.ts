import { and, eq } from "drizzle-orm";
import { integrationInbox, integrationInboxDeliveries, type tasks } from "@/server/db/schema";
import { forgePayloadSchema } from "@/server/integrations/forge/contracts";
import { inboxForgeRoutingAuthority } from "@/server/integrations/forge/sender";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { sameRepositoryUrl, effectiveGitRepoUrl } from "@/server/git/repo-url";

/** The admitted delivery names the request. A later branch match cannot replace it. */
export async function linkedRequestNumber(
  db: AppDbOrTx,
  task: typeof tasks.$inferSelect,
  repo: {
    accountId: string;
    provider: "github" | "gitlab";
    repoUrl: string;
    forgeRepoId: string | null;
  },
  { lock = true }: { lock?: boolean } = {},
) {
  const target = task.codeTarget;
  if (
    !target ||
    !task.inboxDeliveryId ||
    !repo.forgeRepoId ||
    target.repository.provider !== repo.provider ||
    target.repository.forgeRepoId !== repo.forgeRepoId ||
    !sameRepositoryUrl(target.repository.repoUrl, repo.repoUrl, repo.provider) ||
    target.baseBranch !== task.baseBranch
  )
    return null;
  const query = db
    .select({ inbox: integrationInbox })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(
      and(
        eq(integrationInboxDeliveries.id, task.inboxDeliveryId),
        eq(integrationInboxDeliveries.taskId, task.id),
        eq(integrationInboxDeliveries.decision, "created"),
        eq(integrationInboxDeliveries.status, "settled"),
        eq(integrationInboxDeliveries.accountId, repo.accountId),
        eq(integrationInbox.accountId, repo.accountId),
      ),
    );
  const [delivery] = await (lock ? query.for("share") : query);
  if (!delivery) return null;
  const frozen = inboxForgeRoutingAuthority(delivery.inbox);
  const event = forgePayloadSchema.safeParse(delivery.inbox.payload).data;
  if (
    frozen?.provider !== repo.provider ||
    frozen.accountId !== repo.accountId ||
    ("mode" in frozen &&
      (frozen.anchor.projectId !== task.projectId || frozen.anchor.remoteId !== task.remoteId)) ||
    frozen.repository.id !== repo.forgeRepoId ||
    effectiveGitRepoUrl(frozen.repository.url) !== effectiveGitRepoUrl(repo.repoUrl) ||
    event?.kind !== "pr" ||
    event.target.kind !== "pr" ||
    event.routingRefusal ||
    event.repository.id !== repo.forgeRepoId ||
    event.headRepository?.id !== repo.forgeRepoId ||
    event.headRepository.host !== frozen.repository.host ||
    event.baseBranch !== target.baseBranch ||
    event.headBranch !== target.branch ||
    event.headSha !== target.initialHeadSha
  )
    return null;
  return event.target.number;
}
