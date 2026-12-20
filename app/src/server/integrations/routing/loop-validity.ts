import { and, eq, inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  members,
  projects,
  runtimes,
  workflows,
  type projectLoopRevisions,
} from "@/server/db/schema";
import { resolveTaskKindForWorkflow } from "@/server/engine/workflow-kind";
import { getAuthorityKind, type RoutingSubscription } from "./registry";
import { forgeRemoteSubscriptionConfigSchema } from "../forge/contracts";
import { forgeSenderLinkingAvailable, loopNeedsLinkedSender } from "../forge/sender-linking";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { JsonValue } from "@/lib/json-value";

/** Reuse the OAuth configuration observation for loops pinned to the same host. */
export function unsupportedLoopProviderReader(db: AppDbOrTx) {
  const availability = new Map<string, Promise<boolean>>();
  return async (
    trigger:
      | {
          accountId: string;
          provider: string;
          eventTypes: readonly string[];
          authorityConfig: JsonValue;
        }
      | null
      | undefined,
  ): Promise<"github" | "gitlab" | null> => {
    const provider = trigger?.provider;
    if (!trigger || (provider !== "github" && provider !== "gitlab")) return null;
    if (!loopNeedsLinkedSender(provider, trigger.eventTypes)) return null;
    const config = forgeRemoteSubscriptionConfigSchema.safeParse(trigger.authorityConfig);
    if (!config.success) return null;
    const host = config.data.repository.host;
    const { accountId } = trigger;
    const key = JSON.stringify([accountId, provider, host]);
    let available = availability.get(key);
    if (!available) {
      available = forgeSenderLinkingAvailable(db, { accountId, provider, host });
      availability.set(key, available);
    }
    return (await available) ? null : provider;
  };
}

export async function currentLoopInvalidReason(
  db: AppDb,
  subscription: RoutingSubscription | undefined,
  revision: typeof projectLoopRevisions.$inferSelect | undefined,
): Promise<string | null> {
  if (!subscription || !revision) return null;
  const authority = await getAuthorityKind(
    subscription.authorityKind,
  ).readSubscriptionInvalidReason?.(db, subscription);
  if (authority) return authority;
  if (revision.runAsUserId) {
    const [member] = await db
      .select({ id: members.id })
      .from(members)
      .innerJoin(projects, eq(projects.accountId, members.organizationId))
      .where(and(eq(projects.id, revision.projectId), eq(members.userId, revision.runAsUserId)))
      .limit(1);
    if (!member) return "Run as member is no longer in this organization";
  }
  if (revision.action !== "create") return null;
  const [workflow] = await db
    .select()
    .from(workflows)
    .where(eq(workflows.id, revision.workflowId ?? ""))
    .limit(1);
  if (!workflow || workflow.projectId !== revision.projectId)
    return "Workflow is no longer available";
  if (workflow.deletedAt) return `Workflow “${workflow.name}” is archived`;
  if (resolveTaskKindForWorkflow(workflow) !== revision.workflowKind)
    return "Workflow kind changed";
  if (revision.runtimeRouting === "runtime") {
    if (!revision.runtimeId) return "no_runtime_bound";
    const [runtime] = await db
      .select({ id: runtimes.id })
      .from(runtimes)
      .where(eq(runtimes.id, revision.runtimeId))
      .limit(1);
    if (!runtime) return "no_runtime_bound";
  }
  return null;
}

/** Read-only diagnostics for one authorized list request; never shared with mutation fences. */
export async function currentLoopInvalidReasons(
  db: AppDb,
  rows: {
    subscription: RoutingSubscription | null;
    revision: typeof projectLoopRevisions.$inferSelect | null;
  }[],
): Promise<(string | null)[]> {
  const subscriptions = rows.flatMap((row) =>
    row.subscription && row.revision ? [row.subscription] : [],
  );
  const authorities = new Map<string, string | null>();
  for (const kind of new Set(subscriptions.map((subscription) => subscription.authorityKind))) {
    const spec = getAuthorityKind(kind);
    const group = subscriptions.filter((subscription) => subscription.authorityKind === kind);
    if (spec.readSubscriptionInvalidReasons) {
      for (const [id, reason] of await spec.readSubscriptionInvalidReasons(db, group))
        authorities.set(id, reason);
    } else if (spec.readSubscriptionInvalidReason) {
      for (const subscription of group)
        authorities.set(
          subscription.id,
          await spec.readSubscriptionInvalidReason(db, subscription),
        );
    }
  }
  const revisions = rows.flatMap((row) =>
    row.subscription && row.revision && !authorities.get(row.subscription.id) ? [row.revision] : [],
  );
  const runAs = revisions.filter((revision) => revision.runAsUserId);
  const membershipRows = runAs.length
    ? await db
        .select({ projectId: projects.id, userId: members.userId })
        .from(projects)
        .innerJoin(members, eq(members.organizationId, projects.accountId))
        .where(
          and(
            inArray(projects.id, [...new Set(runAs.map((revision) => revision.projectId))]),
            inArray(
              members.userId,
              runAs.flatMap((revision) => (revision.runAsUserId ? [revision.runAsUserId] : [])),
            ),
          ),
        )
    : [];
  const membership = new Map<string, Set<string>>();
  for (const row of membershipRows) {
    const users = membership.get(row.projectId) ?? new Set<string>();
    users.add(row.userId);
    membership.set(row.projectId, users);
  }
  const creates = revisions.filter((revision) => revision.action === "create");
  const workflowIds = [
    ...new Set(creates.flatMap((revision) => (revision.workflowId ? [revision.workflowId] : []))),
  ];
  const runtimeIds = [
    ...new Set(creates.flatMap((revision) => (revision.runtimeId ? [revision.runtimeId] : []))),
  ];
  const workflowRows = workflowIds.length
    ? await db.select().from(workflows).where(inArray(workflows.id, workflowIds))
    : [];
  const runtimeRows = runtimeIds.length
    ? await db.select({ id: runtimes.id }).from(runtimes).where(inArray(runtimes.id, runtimeIds))
    : [];
  const workflowById = new Map(workflowRows.map((row) => [row.id, row]));
  const runtimeById = new Set(runtimeRows.map((row) => row.id));
  return rows.map(({ subscription, revision }) => {
    if (!subscription || !revision) return null;
    const authority = authorities.get(subscription.id);
    if (authority) return authority;
    if (revision.runAsUserId && !membership.get(revision.projectId)?.has(revision.runAsUserId))
      return "Run as member is no longer in this organization";
    if (revision.action !== "create") return null;
    const workflow = workflowById.get(revision.workflowId ?? "");
    if (!workflow || workflow.projectId !== revision.projectId)
      return "Workflow is no longer available";
    if (workflow.deletedAt) return `Workflow “${workflow.name}” is archived`;
    if (resolveTaskKindForWorkflow(workflow) !== revision.workflowKind)
      return "Workflow kind changed";
    if (
      revision.runtimeRouting === "runtime" &&
      (!revision.runtimeId || !runtimeById.has(revision.runtimeId))
    )
      return "no_runtime_bound";
    return null;
  });
}
