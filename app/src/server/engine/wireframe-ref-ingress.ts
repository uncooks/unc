import { hasManagerAuthority } from "@/lib/manager-authority";
import {
  assertRefReadableInTransaction,
  type RefReadAuthority,
} from "@/server/engine/ref-read-scope";
import type { WireframeReadScope } from "@/server/engine/wireframe-source";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import {
  findWireframeCitationInTransaction,
  releaseWireframeSetupParticipation,
  upsertWireframeParticipation,
  wireframeParticipationSql,
} from "@/server/engine/wireframe-attachments";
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
  taskAttachments,
  wireframeRevisions,
  wireframes,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/mcp-tool-error";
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

/** Bound evidence from the attachment admission transaction, not from caller input. */
export interface PreparedWireframeCitation {
  taskId: string;
  accountId: string;
  hostProjectId: string;
  value: string;
  /** Null represents an accepted unresolved or unreadable destination-local citation. */
  target: { wireframeId: string; wireframeProjectId: string; revisionId: string } | null;
}

export interface AssociateWireframeReferencesInput extends AuthorControlledWireframeText {
  taskId: string;
  actor: WireframeCitationActor;
  participationOrigin?: "setup" | "independent";
  preparedWireframeCitations?: readonly PreparedWireframeCitation[];
  /** Best-effort external ingress handles only citations admitted by the root prefix. */
  preparedWireframeCitationsOnly?: boolean;
  /** A verified secondary delivery may validate a citation already committed for this recipient. */
  acceptHeldWireframeCitations?: boolean;
  /** A replay of admitted collab text requires committed coverage, never a project link alone. */
  requireHeldWireframeCitations?: boolean;
  /** Prelock local identities removed by this setup edit together with new citations. */
  previousSetupMarkdown?: string;
}

interface HostTaskAuthority {
  projectId: string;
  projectSlug: string;
  accountId: string;
}

interface ResolvedWireframeTarget {
  identityId: string;
  projectId: string;
  projectSlug: string;
  revisionId: string;
  version: number;
}

class WireframeCitationUnavailableError extends McpToolError {}

function unavailable(): WireframeCitationUnavailableError {
  return new WireframeCitationUnavailableError("wireframe is unavailable");
}

async function lockHostTask(tx: Tx, taskId: string): Promise<HostTaskAuthority> {
  const [host] = await tx
    .select({
      projectId: tasks.projectId,
      projectSlug: projects.slug,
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
  host: Pick<HostTaskAuthority, "accountId" | "projectId">,
  targetProjectId: string,
): Promise<boolean> {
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
  return !!link;
}

async function resolveTargetProject(
  tx: Tx,
  accountId: string,
  projectSlug: string,
): Promise<{ id: string; slug: string }> {
  const [project] = await tx
    .select({ id: projects.id, slug: projects.slug })
    .from(projects)
    .where(
      and(
        eq(projects.accountId, accountId),
        eq(projects.slug, projectSlug),
        projectAccessSql(projects.id),
      ),
    )
    .limit(1);
  if (!project) throw unavailable();
  return project;
}

async function resolveRevision(
  tx: Tx,
  target: { id: string; slug: string },
  ref: ParsedWireframeReference,
  lock: "no key update" | "key share",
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

async function resolvePreparedRevision(
  tx: Tx,
  host: HostTaskAuthority,
  ref: ParsedWireframeReference,
  target: NonNullable<PreparedWireframeCitation["target"]>,
): Promise<ResolvedWireframeTarget> {
  // The root admission already locked this identity. Recheck the exact proof
  // without rediscovering a target or taking a late lock.
  const [revision] = await tx
    .select({
      identityId: wireframes.id,
      projectId: wireframes.projectId,
      projectSlug: projects.slug,
      revisionId: wireframeRevisions.id,
      version: wireframeRevisions.version,
    })
    .from(wireframeRevisions)
    .innerJoin(wireframes, eq(wireframes.id, wireframeRevisions.wireframeId))
    .innerJoin(projects, eq(projects.id, wireframes.projectId))
    .where(
      and(
        eq(wireframes.id, target.wireframeId),
        eq(wireframes.projectId, target.wireframeProjectId),
        eq(wireframes.seq, ref.wireframeSequence),
        eq(wireframeRevisions.id, target.revisionId),
        ref.revision === null
          ? eq(wireframeRevisions.id, wireframes.currentRevisionId)
          : eq(wireframeRevisions.version, ref.revision),
        eq(projects.accountId, host.accountId),
        eq(projects.slug, ref.projectSlug),
        projectAccessSql(projects.id),
      ),
    )
    .limit(1);
  if (!revision) throw unavailable();
  return revision;
}

async function requireParticipation(tx: Tx, wireframeId: string): Promise<void> {
  const [attachment] = await tx
    .select({ taskId: taskAttachments.taskId })
    .from(taskAttachments)
    .where(and(eq(taskAttachments.wireframeId, wireframeId), wireframeParticipationSql()))
    .for("key share", { of: taskAttachments })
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
  return resolveWireframeReferencesInTransaction(tx, input, { attach: true });
}

async function resolveWireframeReferencesInTransaction(
  tx: Tx,
  input: AssociateWireframeReferencesInput,
  mode: { attach: true } | { attach: false; unavailableRefs?: Set<string> },
): Promise<AuthorizedWireframeReference[]> {
  const refs = extractWireframeReferences(input);
  if (refs.length === 0) return [];
  const host = await lockHostTask(tx, input.taskId);
  await requireHumanMembership(tx, host.accountId, input.actor);
  if (input.requireHeldWireframeCitations) {
    const [available] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, host.projectId), projectAccessSql(projects.id)));
    if (!available) throw unavailable();
  }
  const prepared = new Map(input.preparedWireframeCitations?.map((proof) => [proof.value, proof]));

  if (mode.attach && !input.preparedWireframeCitationsOnly) {
    const previousRefs =
      input.previousSetupMarkdown === undefined
        ? []
        : extractWireframeReferences({
            kind: "author_controlled_wireframe_text",
            markdown: input.previousSetupMarkdown,
          });
    const localSequences = [
      ...new Set(
        [...refs.filter((ref) => !prepared.has(ref.value)), ...previousRefs]
          .filter((ref) => ref.projectSlug === host.projectSlug)
          .map((ref) => ref.wireframeSequence),
      ),
    ];
    if (localSequences.length > 1) {
      // Hold local create/remove participants in the same order as retention.
      await tx
        .select({ id: wireframes.id })
        .from(wireframes)
        .where(
          and(eq(wireframes.projectId, host.projectId), inArray(wireframes.seq, localSequences)),
        )
        .orderBy(wireframes.id)
        .for("no key update");
    }
  }

  const resolveReference = async (ref: ParsedWireframeReference) => {
    const proof = prepared.get(ref.value);
    if (!proof && input.preparedWireframeCitationsOnly) return;
    if (
      proof &&
      (proof.taskId !== input.taskId ||
        proof.accountId !== host.accountId ||
        proof.hostProjectId !== host.projectId)
    )
      throw unavailable();
    if (proof?.target === null) {
      if (ref.projectSlug !== host.projectSlug) throw unavailable();
      return;
    }
    const linked = ref.projectSlug !== host.projectSlug;
    let target: ResolvedWireframeTarget;
    let directLink = false;
    if (proof) {
      target = await resolvePreparedRevision(tx, host, ref, proof.target);
    } else {
      const targetProject = await resolveTargetProject(tx, host.accountId, ref.projectSlug);
      directLink =
        !input.requireHeldWireframeCitations &&
        linked &&
        (await lockDirectLink(tx, host, targetProject.id));
      if (
        linked &&
        !directLink &&
        !input.acceptHeldWireframeCitations &&
        !input.requireHeldWireframeCitations
      )
        throw unavailable();
      target = await resolveRevision(
        tx,
        targetProject,
        ref,
        linked ? "key share" : "no key update",
      );
    }
    const held =
      !proof && (input.acceptHeldWireframeCitations || input.requireHeldWireframeCitations)
        ? await findWireframeCitationInTransaction(tx, {
            accountId: host.accountId,
            taskId: input.taskId,
            taskProjectId: host.projectId,
            sourceProjectId: target.projectId,
            wireframeId: target.identityId,
            requestedRevisionId: ref.revision === null ? null : target.revisionId,
          })
        : null;
    if (!proof && !held) {
      if (input.requireHeldWireframeCitations) throw unavailable();
      if (linked && !directLink) throw unavailable();
      if (linked || input.actor.kind !== "human") await requireParticipation(tx, target.identityId);
    }

    if (!linked && mode.attach && !held && (!proof || input.actor.kind === "human")) {
      await upsertWireframeParticipation(tx, {
        accountId: host.accountId,
        projectId: host.projectId,
        taskId: input.taskId,
        wireframeId: target.identityId,
        origin: input.participationOrigin ?? "independent",
        userId: input.actor.kind === "human" ? input.actor.userId : undefined,
      });
    }

    return authorized(ref, target, linked);
  };

  const results: AuthorizedWireframeReference[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    if (seen.has(ref.value)) continue;
    seen.add(ref.value);
    try {
      const result = await resolveReference(ref);
      if (result) results.push(result);
    } catch (error) {
      if (
        mode.attach ||
        !mode.unavailableRefs ||
        !(error instanceof WireframeCitationUnavailableError)
      )
        throw error;
      mode.unavailableRefs.add(ref.value);
    }
  }
  return results;
}

/** Release only setup participation; independent usage and citations are separate. */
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
  const sequences = [...removed.values()]
    .filter((ref) => ref.projectSlug === host.projectSlug)
    .map((ref) => ref.wireframeSequence);
  if (sequences.length === 0) return false;
  const identities = await tx
    .select({ id: wireframes.id })
    .from(wireframes)
    .where(and(eq(wireframes.projectId, host.projectId), inArray(wireframes.seq, sequences)))
    .orderBy(wireframes.id)
    .for("no key update");
  return releaseWireframeSetupParticipation(tx, {
    projectId: host.projectId,
    taskId: input.taskId,
    wireframeIds: identities.map(({ id }) => id),
  });
}

/** Resolve every ref without creating task attachment rows. */
export async function validateWireframeReferencesInTransaction(
  tx: Tx,
  input: AssociateWireframeReferencesInput,
): Promise<AuthorizedWireframeReference[]> {
  return resolveWireframeReferencesInTransaction(tx, input, { attach: false });
}

/** Recheck forwarded citations as the recipient without admitting new attachments. */
export async function unavailableForwardedWireframeRefsInTransaction(
  tx: Tx,
  input: Pick<AssociateWireframeReferencesInput, "taskId" | "markdown" | "selectedWireframeRefs">,
): Promise<ReadonlySet<string>> {
  const unavailableRefs = new Set<string>();
  await resolveWireframeReferencesInTransaction(
    tx,
    {
      ...input,
      kind: "author_controlled_wireframe_text",
      actor: { kind: "agent" },
      acceptHeldWireframeCitations: true,
    },
    { attach: false, unavailableRefs },
  );
  return unavailableRefs;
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
    .where(
      and(
        eq(projects.id, input.hostProjectId),
        eq(projects.accountId, input.accountId),
        projectAccessSql(projects.id),
      ),
    )
    .limit(1);
  if (!host) throw unavailable();
  const targetProject = await resolveTargetProject(tx, host.accountId, ref.projectSlug);
  const linked = targetProject.id !== host.id;
  if (
    linked &&
    !(await lockDirectLink(tx, { projectId: host.id, accountId: host.accountId }, targetProject.id))
  )
    throw unavailable();
  const target = await resolveRevision(tx, targetProject, ref, "key share");
  await requireParticipation(tx, target.identityId);
  return authorized(ref, target, linked);
}

export interface AuthorizedWireframeRead extends AuthorizedWireframeReference {
  readAuthority: RefReadAuthority;
  readScope: WireframeReadScope;
}

/** Pass the original ref and expected proof again under the serving fence. */
export async function resolveMcpWireframeReadAuthority(
  db: AppDb | Tx,
  session: ResolvedMcpSession,
  ref: string,
  expected?: RefReadAuthority,
): Promise<AuthorizedWireframeRead> {
  const readAuthority = await assertRefReadableInTransaction(db, session, ref, expected);
  const { target } = readAuthority;
  const { key, wireframeRevision: revision } = target;
  if (
    !key ||
    !revision ||
    (target.ref.kind !== "wireframe" && target.ref.kind !== "wireframeRevision") ||
    (key.kind !== "wireframe" && key.kind !== "wireframeRevision") ||
    readAuthority.branch === "ownedChild"
  )
    throw unavailable();
  const principal = { managerAuthority: hasManagerAuthority(session), userId: session.userId };
  const readScope: WireframeReadScope =
    readAuthority.branch === "attachment"
      ? { ...principal, branch: "attachment", attachmentId: readAuthority.attachmentId }
      : { ...principal, branch: readAuthority.branch };
  return {
    value: ref,
    wireframeId: key.wireframeId,
    wireframeProjectId: target.project.id,
    wireframeProjectSlug: target.project.slug,
    revisionId: revision.id,
    version: revision.version,
    exactRef: formatWireframeRevisionRef(
      target.project.slug,
      target.ref.wireframeSequence,
      revision.version,
    ),
    linked: target.project.id !== session.projectId,
    readAuthority,
    readScope,
  };
}

/** Trusted core for non-MCP source routes that already resolved the host. */
export async function resolveWireframeReadAuthority(
  db: AppDb,
  input: { hostProjectId: string; accountId: string; ref: string },
): Promise<AuthorizedWireframeReference> {
  return db.transaction((tx) => resolveReadInTransaction(tx, input));
}
