import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq, inArray } from "drizzle-orm";
import {
  extractWireframeReferences,
  type AuthorControlledWireframeText,
  type ParsedWireframeReference,
} from "@/lib/wireframe-ref-ingress";
import { formatWireframeRevisionRef, parseUncRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import {
  members,
  projectLinks,
  projects,
  tasks,
  taskWireframeAttachments,
  wireframeRevisions,
  wireframes,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import type { Tx } from "@/server/task-state/tx";

export type WireframeCitationActor =
  | { kind: "human"; userId: string }
  | { kind: "agent" }
  | { kind: "provider" };

export interface AuthorizedWireframeReference {
  value: string;
  wireframeId: string;
  wireframeProjectId: string;
  wireframeProjectSlug: string;
  revisionId: string;
  version: number;
  exactRef: string;
  linked: boolean;
}

export interface AssociateWireframeReferencesInput extends AuthorControlledWireframeText {
  taskId: string;
  actor: WireframeCitationActor;
}

interface HostTaskAuthority {
  projectId: string;
  accountId: string;
}

interface ResolvedWireframeTarget {
  identityId: string;
  projectId: string;
  projectSlug: string;
  revisionId: string;
  version: number;
}

function unavailable(): McpToolError {
  return new McpToolError("wireframe is unavailable");
}

async function lockHostTask(tx: Tx, taskId: string): Promise<HostTaskAuthority> {
  const [host] = await tx
    .select({
      projectId: tasks.projectId,
      accountId: projects.accountId,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId))
    .for(TASK_ROW_LOCK, { of: tasks })
    .limit(1);
  if (!host) throw new McpToolError("wireframe destination task not found");
  return host;
}

async function requireHumanMembership(
  tx: Tx,
  accountId: string,
  actor: WireframeCitationActor,
): Promise<void> {
  if (actor.kind !== "human") return;
  const [member] = await tx
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.organizationId, accountId), eq(members.userId, actor.userId)))
    .limit(1);
  if (!member) throw unavailable();
}

async function lockDirectLink(
  tx: Tx,
  host: HostTaskAuthority,
  targetProjectId: string,
): Promise<void> {
  const [link] = await tx
    .select({ id: projectLinks.id })
    .from(projectLinks)
    .where(
      and(
        eq(projectLinks.accountId, host.accountId),
        eq(projectLinks.sourceProjectId, host.projectId),
        eq(projectLinks.targetProjectId, targetProjectId),
      ),
    )
    .for("key share", { of: projectLinks })
    .limit(1);
  if (!link) throw unavailable();
}

async function resolveTargetProject(
  tx: Tx,
  accountId: string,
  projectSlug: string,
): Promise<{ id: string; slug: string }> {
  const [project] = await tx
    .select({ id: projects.id, slug: projects.slug })
    .from(projects)
    .where(and(eq(projects.accountId, accountId), eq(projects.slug, projectSlug)))
    .limit(1);
  if (!project) throw unavailable();
  return project;
}

async function resolveRevision(
  tx: Tx,
  target: { id: string; slug: string },
  ref: ParsedWireframeReference,
  lock: "update" | "key share",
): Promise<ResolvedWireframeTarget> {
  const identityRows = await tx
    .select({
      id: wireframes.id,
      currentRevisionId: wireframes.currentRevisionId,
    })
    .from(wireframes)
    .where(and(eq(wireframes.projectId, target.id), eq(wireframes.seq, ref.wireframeSequence)))
    .for(lock, { of: wireframes })
    .limit(1);
  const identity = identityRows[0];
  if (!identity) throw unavailable();
  const [revision] = await tx
    .select({ id: wireframeRevisions.id, version: wireframeRevisions.version })
    .from(wireframeRevisions)
    .where(
      and(
        eq(wireframeRevisions.projectId, target.id),
        eq(wireframeRevisions.wireframeId, identity.id),
        ref.revision === null
          ? eq(wireframeRevisions.id, identity.currentRevisionId)
          : eq(wireframeRevisions.version, ref.revision),
      ),
    )
    .limit(1);
  if (!revision) throw unavailable();
  return {
    identityId: identity.id,
    projectId: target.id,
    projectSlug: target.slug,
    revisionId: revision.id,
    version: revision.version,
  };
}

async function requireAttached(tx: Tx, wireframeId: string): Promise<void> {
  const [attachment] = await tx
    .select({ taskId: taskWireframeAttachments.taskId })
    .from(taskWireframeAttachments)
    .where(eq(taskWireframeAttachments.wireframeId, wireframeId))
    .for("key share", { of: taskWireframeAttachments })
    .limit(1);
  if (!attachment) throw unavailable();
}

function authorized(
  ref: ParsedWireframeReference,
  target: ResolvedWireframeTarget,
  linked: boolean,
): AuthorizedWireframeReference {
  return {
    value: ref.value,
    wireframeId: target.identityId,
    wireframeProjectId: target.projectId,
    wireframeProjectSlug: target.projectSlug,
    revisionId: target.revisionId,
    version: target.version,
    exactRef: formatWireframeRevisionRef(target.projectSlug, ref.wireframeSequence, target.version),
    linked,
  };
}

/**
 * Validate author-controlled refs in the transaction that commits their task
 * interaction. The locked destination task supplies the host project/account.
 */
export async function associateWireframeReferencesInTransaction(
  tx: Tx,
  input: AssociateWireframeReferencesInput,
): Promise<AuthorizedWireframeReference[]> {
  return resolveWireframeReferencesInTransaction(tx, input, true);
}

async function resolveWireframeReferencesInTransaction(
  tx: Tx,
  input: AssociateWireframeReferencesInput,
  attach: boolean,
): Promise<AuthorizedWireframeReference[]> {
  const refs = extractWireframeReferences(input);
  if (refs.length === 0) return [];
  const host = await lockHostTask(tx, input.taskId);
  await requireHumanMembership(tx, host.accountId, input.actor);

  const results: AuthorizedWireframeReference[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const targetProject = await resolveTargetProject(tx, host.accountId, ref.projectSlug);
    const linked = targetProject.id !== host.projectId;
    if (linked) await lockDirectLink(tx, host, targetProject.id);
    const target = await resolveRevision(tx, targetProject, ref, linked ? "key share" : "update");
    if (linked || input.actor.kind !== "human") await requireAttached(tx, target.identityId);

    if (!linked && attach) {
      await tx
        .insert(taskWireframeAttachments)
        .values({
          projectId: host.projectId,
          taskId: input.taskId,
          wireframeId: target.identityId,
        })
        .onConflictDoNothing({
          target: [taskWireframeAttachments.taskId, taskWireframeAttachments.wireframeId],
        });
    }

    const result = authorized(ref, target, linked);
    const key = `${result.value}:${result.revisionId}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push(result);
    }
  }
  return results;
}

/**
 * Delete this task's attachment rows for same-project wireframes whose last
 * ref left the author text. Linked-project wireframes never had a row here.
 * The wireframe stays and shows in the project's unattached recovery list.
 */
export async function detachRemovedWireframeReferencesInTransaction(
  tx: Tx,
  input: { taskId: string; previousMarkdown: string; nextMarkdown: string },
): Promise<boolean> {
  const key = (ref: ParsedWireframeReference) =>
    `${ref.projectSlug}/${String(ref.wireframeSequence)}`;
  const parse = (markdown: string) =>
    extractWireframeReferences({ kind: "author_controlled_wireframe_text", markdown });
  const kept = new Set(parse(input.nextMarkdown).map(key));
  const removed = new Map<string, ParsedWireframeReference>();
  for (const ref of parse(input.previousMarkdown)) {
    if (!kept.has(key(ref))) removed.set(key(ref), ref);
  }
  if (removed.size === 0) return false;

  const host = await lockHostTask(tx, input.taskId);
  const [hostProject] = await tx
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, host.projectId))
    .limit(1);
  if (!hostProject) return false;
  const sequences = [...removed.values()]
    .filter((ref) => ref.projectSlug === hostProject.slug)
    .map((ref) => ref.wireframeSequence);
  if (sequences.length === 0) return false;
  const deleted = await tx
    .delete(taskWireframeAttachments)
    .where(
      and(
        eq(taskWireframeAttachments.projectId, host.projectId),
        eq(taskWireframeAttachments.taskId, input.taskId),
        inArray(
          taskWireframeAttachments.wireframeId,
          tx
            .select({ id: wireframes.id })
            .from(wireframes)
            .where(
              and(eq(wireframes.projectId, host.projectId), inArray(wireframes.seq, sequences)),
            ),
        ),
      ),
    )
    .returning();
  return deleted.length > 0;
}

/** Resolve every ref without creating task attachment rows. */
export async function validateWireframeReferencesInTransaction(
  tx: Tx,
  input: AssociateWireframeReferencesInput,
): Promise<AuthorizedWireframeReference[]> {
  return resolveWireframeReferencesInTransaction(tx, input, false);
}

async function resolveReadInTransaction(
  tx: Tx,
  input: { hostProjectId: string; accountId: string; ref: string },
): Promise<AuthorizedWireframeReference> {
  const parsed = parseUncRef(input.ref);
  const ref: ParsedWireframeReference | null =
    parsed?.kind === "wireframe"
      ? {
          projectSlug: parsed.projectSlug,
          wireframeSequence: parsed.wireframeSequence,
          revision: null,
          source: "prose",
          value: input.ref,
        }
      : parsed?.kind === "wireframeRevision"
        ? {
            projectSlug: parsed.projectSlug,
            wireframeSequence: parsed.wireframeSequence,
            revision: parsed.revision,
            source: "prose",
            value: input.ref,
          }
        : null;
  if (!ref) throw unavailable();
  const [host] = await tx
    .select({ id: projects.id, accountId: projects.accountId })
    .from(projects)
    .where(and(eq(projects.id, input.hostProjectId), eq(projects.accountId, input.accountId)))
    .limit(1);
  if (!host) throw unavailable();
  const targetProject = await resolveTargetProject(tx, host.accountId, ref.projectSlug);
  const linked = targetProject.id !== host.id;
  if (linked) {
    await lockDirectLink(tx, { projectId: host.id, accountId: host.accountId }, targetProject.id);
  }
  const target = await resolveRevision(tx, targetProject, ref, "key share");
  await requireAttached(tx, target.identityId);
  return authorized(ref, target, linked);
}

/** MCP read authority stays pinned to the session host, ignoring execution-repo scope. */
export async function resolveMcpWireframeReadAuthority(
  db: AppDb,
  session: ResolvedMcpSession,
  ref: string,
): Promise<AuthorizedWireframeReference> {
  return db.transaction((tx) =>
    resolveReadInTransaction(tx, {
      hostProjectId: session.projectId,
      accountId: session.accountId,
      ref,
    }),
  );
}

/** Trusted core for non-MCP source routes that already resolved the host. */
export async function resolveWireframeReadAuthority(
  db: AppDb,
  input: { hostProjectId: string; accountId: string; ref: string },
): Promise<AuthorizedWireframeReference> {
  return db.transaction((tx) => resolveReadInTransaction(tx, input));
}
