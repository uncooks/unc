import { WIREFRAME_RATIONALE_MAX } from "@/server/engine/wireframe-rationale-limit";
import {
  upsertWireframeParticipation,
  wireframeAttachmentPinSql,
  wireframeParticipationSql,
} from "@/server/engine/wireframe-attachments";
import { recordHumanTaskActionInEntityMutation } from "@/server/engine/human-task-action-boundary";
import { lockTaskBatch } from "@/server/task-state/task-batch-locks";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { createHash } from "node:crypto";
import { and, count, desc, eq, lt, notExists, or } from "drizzle-orm";
import { ulid } from "ulid";
import type { JsonValue } from "@/lib/json-value";
import {
  requiredAppearanceTargets,
  type WireframeStyle,
  type WireframeTheme,
} from "@/lib/wireframe/appearance";
import { WIREFRAME_LIMITS, wireframeDocumentSchema } from "@/lib/wireframe/document-schema";
import type { WireframeDocument } from "@/lib/wireframe/model";
import { formatWireframeRef, formatWireframeRevisionRef, parseUncRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import { describeDbError } from "@/server/db/error";
import {
  projects,
  tasks,
  taskAttachments,
  wireframeRevisions,
  wireframes,
  type WireframeAppearanceState,
} from "@/server/db/schema";
import { allocateProjectOwnedSerial, lockProjectInsertFence } from "@/server/engine/serials";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
type Db = AppDb | Tx;
type WireframeRow = typeof wireframes.$inferSelect;
type WireframeRevisionRow = typeof wireframeRevisions.$inferSelect;

const MAX_COMMAND_ID = 200;
const COMMAND_CONSTRAINT = "wireframe_revisions_command_uidx";

export class WireframeNotFoundError extends Error {
  override name = "WireframeNotFoundError";
}
export class WireframeConflictError extends Error {
  override name = "WireframeConflictError";
}
export class WireframeValidationError extends Error {
  override name = "WireframeValidationError";
}

export interface HumanWireframeActor {
  kind: "human";
  projectId: string;
  userId: string;
}

export interface AgentWireframeActor {
  kind: "agent";
  projectId: string;
  agentId: number;
  taskId: string;
}

export type WireframeActor = HumanWireframeActor | AgentWireframeActor;

export interface WireframeCommand {
  id: string;
  requestHash: string;
}

export interface WireframeRevisionView {
  id: string;
  wireframeId: string;
  wire: string;
  ref: string;
  title: string;
  version: number;
  document: WireframeDocument;
  canonicalJson: string;
  contentHash: string;
  appearanceState: WireframeAppearanceState;
  baseRevisionId: string | null;
  rationale: string;
  createdAt: Date;
}

export interface UnattachedWireframeView {
  id: string;
  wire: string;
  ref: string;
  seq: number;
  title: string;
  currentVersion: number;
  updatedAt: Date;
}

export interface UnattachedWireframeCursor {
  updatedAt: Date;
  seq: number;
}

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] ?? null)}`)
    .join(",")}}`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseJsonValue(value: string): JsonValue {
  return JSON.parse(value) as JsonValue;
}

export function canonicalizeWireframeDocument(document: WireframeDocument): {
  document: WireframeDocument;
  canonicalJson: string;
  contentHash: string;
} {
  const parsed = wireframeDocumentSchema.parse(document);
  const canonical = canonicalJson(parseJsonValue(JSON.stringify(parsed)));
  if (Buffer.byteLength(canonical, "utf8") > WIREFRAME_LIMITS.canonicalJsonBytes) {
    throw new WireframeValidationError("Wireframe canonical JSON exceeds 1 MiB");
  }
  return { document: parsed, canonicalJson: canonical, contentHash: sha256(canonical) };
}

export function hashWireframeCommand(value: JsonValue): string {
  return sha256(canonicalJson(value));
}

function actorCommandScope(actor: WireframeActor): string {
  return actor.kind === "human" ? `user:${actor.userId}` : `agent:${String(actor.agentId)}`;
}

function validateCommand(command: WireframeCommand): void {
  if (command.id.length < 1 || command.id.length > MAX_COMMAND_ID) {
    throw new WireframeValidationError("Wireframe command ID must contain 1 to 200 characters");
  }
  if (!/^[\da-f]{64}$/i.test(command.requestHash)) {
    throw new WireframeValidationError("Wireframe command request hash must be SHA-256 hex");
  }
}

function isNeutralDocument(document: WireframeDocument): boolean {
  return (
    document.theme === undefined &&
    document.elements.every((element) => element.style === undefined)
  );
}

function hasCompleteTypography(theme: WireframeTheme | undefined): boolean {
  const typography = theme?.typography;
  return (
    typography?.fontFamily !== undefined &&
    typography.fontSize !== undefined &&
    typography.fontWeight !== undefined &&
    typography.lineHeight !== undefined &&
    typography.letterSpacing !== undefined
  );
}

function hasDeclaredStyle(style: WireframeStyle | undefined): boolean {
  return style !== undefined && Object.keys(style).length > 0;
}

function assertStyledDocument(document: WireframeDocument): void {
  const theme = document.theme;
  if (!theme?.colors || Object.keys(theme.colors).length === 0 || !hasCompleteTypography(theme)) {
    throw new WireframeValidationError(
      "Styled wireframes require a non-empty color palette and complete typography tokens",
    );
  }
  const missing = requiredAppearanceTargets(document.elements).filter(
    (target) => !hasDeclaredStyle(theme.components?.[target]),
  );
  if (missing.length > 0) {
    throw new WireframeValidationError(
      `Styled wireframe is missing appearance targets: ${missing.join(", ")}`,
    );
  }
}

function styleJson(style: WireframeStyle | undefined): string {
  return style === undefined ? "" : canonicalJson(parseJsonValue(JSON.stringify(style)));
}

function themeJson(theme: WireframeTheme | undefined): string {
  return theme === undefined ? "" : canonicalJson(parseJsonValue(JSON.stringify(theme)));
}

function validateAppearanceTransition(
  actor: WireframeActor,
  next: WireframeDocument,
  base?: { document: WireframeDocument; appearanceState: WireframeAppearanceState },
): WireframeAppearanceState {
  if (!base) {
    if (actor.kind === "human") {
      if (!isNeutralDocument(next)) {
        throw new WireframeValidationError("Human-created wireframes must use neutral appearance");
      }
      return "neutral";
    }
    assertStyledDocument(next);
    return "styled";
  }

  if (actor.kind === "agent") {
    assertStyledDocument(next);
    return "styled";
  }

  if (base.appearanceState === "neutral") {
    if (!isNeutralDocument(next)) {
      throw new WireframeValidationError("Human revisions cannot add wireframe styling");
    }
    return "neutral";
  }

  if (themeJson(base.document.theme) !== themeJson(next.theme)) {
    throw new WireframeValidationError("Human revisions must preserve the wireframe theme");
  }
  const baseElements = new Map(base.document.elements.map((element) => [element.id, element]));
  for (const element of next.elements) {
    const previous = baseElements.get(element.id);
    if (previous) {
      if (styleJson(previous.style) !== styleJson(element.style)) {
        throw new WireframeValidationError(
          `Human revisions must preserve style for retained element ${element.id}`,
        );
      }
    } else if (element.style !== undefined) {
      throw new WireframeValidationError(
        "New human-authored elements must use neutral element style",
      );
    }
  }
  return "styled";
}

function parseStoredDocument(revision: WireframeRevisionRow): WireframeDocument {
  return wireframeDocumentSchema.parse(parseJsonValue(revision.canonicalJson));
}

function toView(
  projectSlug: string,
  identity: Pick<WireframeRow, "id" | "seq" | "title">,
  revision: WireframeRevisionRow,
): WireframeRevisionView {
  const document = parseStoredDocument(revision);
  return {
    id: revision.id,
    wireframeId: identity.id,
    wire: formatWireframeRef(projectSlug, identity.seq),
    ref: formatWireframeRevisionRef(projectSlug, identity.seq, revision.version),
    title: document.title,
    version: revision.version,
    document,
    canonicalJson: revision.canonicalJson,
    contentHash: revision.contentHash,
    appearanceState: revision.appearanceState,
    baseRevisionId: revision.baseRevisionId,
    rationale: revision.rationale,
    createdAt: revision.createdAt,
  };
}

async function findCommandReplay(
  db: Db,
  actor: WireframeActor,
  command: WireframeCommand,
): Promise<WireframeRevisionView | null> {
  const [row] = await db
    .select({ identity: wireframes, revision: wireframeRevisions, projectSlug: projects.slug })
    .from(wireframeRevisions)
    .innerJoin(wireframes, eq(wireframes.id, wireframeRevisions.wireframeId))
    .innerJoin(projects, eq(projects.id, wireframes.projectId))
    .where(
      and(
        eq(wireframeRevisions.commandScope, actorCommandScope(actor)),
        eq(wireframeRevisions.commandId, command.id),
      ),
    )
    .limit(1);
  if (!row) return null;
  if (row.revision.commandRequestHash !== command.requestHash) {
    throw new WireframeConflictError(
      "Wireframe command ID was already completed with another payload",
    );
  }
  if (row.identity.projectId !== actor.projectId) {
    throw new WireframeConflictError("Wireframe command ID belongs to another project");
  }
  return toView(row.projectSlug, row.identity, row.revision);
}

export async function findAgentWireframeCommandRevision(
  db: Db,
  input: { projectId: string; agentId: number; commandId: string },
): Promise<WireframeRevisionView | null> {
  const [row] = await db
    .select({ identity: wireframes, revision: wireframeRevisions, projectSlug: projects.slug })
    .from(wireframeRevisions)
    .innerJoin(wireframes, eq(wireframes.id, wireframeRevisions.wireframeId))
    .innerJoin(projects, eq(projects.id, wireframes.projectId))
    .where(
      and(
        eq(wireframeRevisions.projectId, input.projectId),
        eq(wireframeRevisions.commandScope, `agent:${String(input.agentId)}`),
        eq(wireframeRevisions.commandId, input.commandId),
      ),
    )
    .limit(1);
  return row ? toView(row.projectSlug, row.identity, row.revision) : null;
}

function revisionActorColumns(actor: WireframeActor): {
  actorUserId: string | null;
  actorAgentId: number | null;
  actingTaskId: string | null;
} {
  return actor.kind === "human"
    ? { actorUserId: actor.userId, actorAgentId: null, actingTaskId: null }
    : { actorUserId: null, actorAgentId: actor.agentId, actingTaskId: actor.taskId };
}

async function assertSourceTask(db: Db, projectId: string, taskId: string | null): Promise<void> {
  if (taskId === null) return;
  const [task] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.id, taskId)))
    .limit(1);
  if (!task) throw new WireframeValidationError("Wireframe source task is not in the project");
}

async function createOnce(input: {
  db: Db;
  tx?: Tx;
  actor: WireframeActor;
  document: WireframeDocument;
  command: WireframeCommand;
  rationale: string;
  sourceTaskId?: string;
}): Promise<WireframeRevisionView> {
  const run = async (tx: Tx): Promise<WireframeRevisionView> => {
    const replay = await findCommandReplay(tx, input.actor, input.command);
    if (replay) return replay;

    await lockProjectInsertFence(tx, input.actor.projectId);
    const [project] = await tx
      .select({ slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, input.actor.projectId))
      .limit(1);
    if (!project) throw new WireframeNotFoundError("Project not found");
    const sourceTaskId =
      input.sourceTaskId ?? (input.actor.kind === "agent" ? input.actor.taskId : null);
    await assertSourceTask(tx, input.actor.projectId, sourceTaskId);
    if (input.actor.kind === "human" && sourceTaskId !== null) {
      await lockTaskBatch(tx, [sourceTaskId]);
    }

    const [quota] = await tx
      .select({ value: count() })
      .from(wireframes)
      .where(eq(wireframes.projectId, input.actor.projectId));
    if ((quota?.value ?? 0) >= WIREFRAME_LIMITS.identitiesPerProject) {
      throw new WireframeValidationError("Project has reached the 500 wireframe limit");
    }

    const canonical = canonicalizeWireframeDocument(input.document);
    const appearanceState = validateAppearanceTransition(input.actor, canonical.document);
    const seq = await allocateProjectOwnedSerial(tx, input.actor.projectId, "wireframe");
    const identityId = ulid();
    const revisionId = ulid();
    const now = new Date();
    await tx.insert(wireframes).values({
      id: identityId,
      projectId: input.actor.projectId,
      seq,
      title: canonical.document.title,
      currentRevisionId: revisionId,
      currentVersion: 1,
      sourceTaskId,
      createdByUserId: input.actor.kind === "human" ? input.actor.userId : null,
      createdByAgentId: input.actor.kind === "agent" ? input.actor.agentId : null,
      createdAt: now,
      updatedAt: now,
    });
    const [revision] = await tx
      .insert(wireframeRevisions)
      .values({
        id: revisionId,
        projectId: input.actor.projectId,
        wireframeId: identityId,
        version: 1,
        canonicalJson: canonical.canonicalJson,
        contentHash: canonical.contentHash,
        appearanceState,
        ...revisionActorColumns(input.actor),
        baseRevisionId: null,
        rationale: input.rationale,
        commandScope: actorCommandScope(input.actor),
        commandId: input.command.id,
        commandRequestHash: input.command.requestHash,
        createdAt: now,
      })
      .returning();
    if (!revision) throw new Error("Wireframe revision insert returned no row");
    if (input.actor.kind === "human" && sourceTaskId !== null) {
      await recordHumanTaskActionInEntityMutation(tx, {
        taskId: sourceTaskId,
        userId: input.actor.userId,
      });
    }
    return toView(project.slug, { id: identityId, seq, title: canonical.document.title }, revision);
  };
  return input.tx ? run(input.tx) : input.db.transaction(run);
}

export async function createWireframe(input: {
  db: AppDb;
  actor: WireframeActor;
  document: WireframeDocument;
  command: WireframeCommand;
  rationale: string;
  sourceTaskId?: string;
}): Promise<WireframeRevisionView> {
  validateCommand(input.command);
  if (input.rationale.length > WIREFRAME_RATIONALE_MAX) {
    throw new WireframeValidationError("Wireframe rationale exceeds 2000 characters");
  }
  try {
    return await createOnce(input);
  } catch (error) {
    const cause = describeDbError(error);
    if (cause?.code !== "23505" || cause.constraint !== COMMAND_CONSTRAINT) throw error;
    const replay = await findCommandReplay(input.db, input.actor, input.command);
    if (replay) return replay;
    throw error;
  }
}

function parseWireframeRef(ref: string): {
  projectSlug: string;
  seq: number;
  version: number | null;
} {
  const parsed = parseUncRef(ref);
  if (parsed?.kind === "wireframe") {
    return { projectSlug: parsed.projectSlug, seq: parsed.wireframeSequence, version: null };
  }
  if (parsed?.kind === "wireframeRevision") {
    return {
      projectSlug: parsed.projectSlug,
      seq: parsed.wireframeSequence,
      version: parsed.revision,
    };
  }
  throw new WireframeValidationError("Expected a canonical wireframe ref");
}

async function resolveIdentity(
  db: Db,
  projectId: string,
  ref: string,
  lock: boolean,
): Promise<{ identity: WireframeRow; projectSlug: string; requestedVersion: number | null }> {
  const parsed = parseWireframeRef(ref);
  const query = db
    .select({ identity: wireframes, projectSlug: projects.slug })
    .from(wireframes)
    .innerJoin(projects, eq(projects.id, wireframes.projectId))
    .where(and(eq(wireframes.projectId, projectId), eq(wireframes.seq, parsed.seq)));
  const rows = lock ? await query.for("update", { of: wireframes }).limit(1) : await query.limit(1);
  const row = rows[0];
  if (!row || row.projectSlug !== parsed.projectSlug) {
    throw new WireframeNotFoundError("Wireframe not found");
  }
  return { ...row, requestedVersion: parsed.version };
}

async function loadRevision(
  db: Db,
  identity: WireframeRow,
  requestedVersion: number | null,
): Promise<WireframeRevisionRow> {
  const [revision] = await db
    .select()
    .from(wireframeRevisions)
    .where(
      and(
        eq(wireframeRevisions.wireframeId, identity.id),
        requestedVersion === null
          ? eq(wireframeRevisions.id, identity.currentRevisionId)
          : eq(wireframeRevisions.version, requestedVersion),
      ),
    )
    .limit(1);
  if (!revision) throw new WireframeNotFoundError("Wireframe revision not found");
  return revision;
}

/** A source task owns the edit; imported identities fall back to their task associations. */
async function humanWireframeTaskIds(db: Db, identity: WireframeRow): Promise<string[]> {
  if (identity.sourceTaskId !== null) return [identity.sourceTaskId];
  const attachments = await db
    .select({ taskId: taskAttachments.taskId })
    .from(taskAttachments)
    .where(and(eq(taskAttachments.wireframeId, identity.id), wireframeParticipationSql()));
  return attachments.map((row) => row.taskId).sort();
}

async function reviseOnce(input: {
  db: Db;
  tx?: Tx;
  actor: WireframeActor;
  baseRef: string;
  document: WireframeDocument;
  command: WireframeCommand;
  rationale: string;
}): Promise<WireframeRevisionView> {
  const run = async (tx: Tx): Promise<WireframeRevisionView> => {
    const replay = await findCommandReplay(tx, input.actor, input.command);
    if (replay) return replay;

    // Resolve task owners before the wireframe lock; revisions retain that lock prefix.
    const observed =
      input.actor.kind === "human"
        ? await resolveIdentity(tx, input.actor.projectId, input.baseRef, false)
        : null;
    const participationTasks =
      observed === null ? [] : await humanWireframeTaskIds(tx, observed.identity);
    await lockTaskBatch(tx, participationTasks);
    const resolved = await resolveIdentity(tx, input.actor.projectId, input.baseRef, true);
    if (observed !== null) {
      const currentTasks = await humanWireframeTaskIds(tx, resolved.identity);
      if (
        currentTasks.length !== participationTasks.length ||
        currentTasks.some((id, index) => id !== participationTasks[index])
      ) {
        throw new WireframeConflictError("Wireframe task associations changed; re-read and retry");
      }
    }
    if (input.actor.kind === "agent") {
      const [attachment] = await tx
        .select({ taskId: taskAttachments.taskId })
        .from(taskAttachments)
        .where(
          and(
            eq(taskAttachments.taskProjectId, input.actor.projectId),
            eq(taskAttachments.wireframeId, resolved.identity.id),
            wireframeParticipationSql(),
          ),
        )
        .limit(1);
      if (!attachment) throw new WireframeNotFoundError("Wireframe not found");
    }
    if (resolved.requestedVersion === null) {
      throw new WireframeValidationError("Wireframe revisions require an exact base ref");
    }
    if (resolved.requestedVersion !== resolved.identity.currentVersion) {
      throw new WireframeConflictError("Wireframe base revision is no longer current");
    }
    if (resolved.identity.currentVersion >= WIREFRAME_LIMITS.revisionsPerIdentity) {
      throw new WireframeValidationError("Wireframe has reached the 100 revision limit");
    }
    const baseRevision = await loadRevision(tx, resolved.identity, resolved.requestedVersion);
    const baseDocument = parseStoredDocument(baseRevision);
    const canonical = canonicalizeWireframeDocument(input.document);
    const appearanceState = validateAppearanceTransition(input.actor, canonical.document, {
      document: baseDocument,
      appearanceState: baseRevision.appearanceState,
    });
    const version = resolved.identity.currentVersion + 1;
    const revisionId = ulid();
    const now = new Date();
    const [revision] = await tx
      .insert(wireframeRevisions)
      .values({
        id: revisionId,
        projectId: input.actor.projectId,
        wireframeId: resolved.identity.id,
        version,
        canonicalJson: canonical.canonicalJson,
        contentHash: canonical.contentHash,
        appearanceState,
        ...revisionActorColumns(input.actor),
        baseRevisionId: baseRevision.id,
        rationale: input.rationale,
        commandScope: actorCommandScope(input.actor),
        commandId: input.command.id,
        commandRequestHash: input.command.requestHash,
        createdAt: now,
      })
      .returning();
    if (!revision) throw new Error("Wireframe revision insert returned no row");
    const [updated] = await tx
      .update(wireframes)
      .set({
        title: canonical.document.title,
        currentRevisionId: revisionId,
        currentVersion: version,
        updatedAt: now,
      })
      .where(
        and(
          eq(wireframes.id, resolved.identity.id),
          eq(wireframes.currentRevisionId, baseRevision.id),
          eq(wireframes.currentVersion, resolved.identity.currentVersion),
        ),
      )
      .returning();
    if (!updated) throw new WireframeConflictError("Wireframe base revision is no longer current");
    if (input.actor.kind === "human") {
      for (const taskId of participationTasks) {
        await recordHumanTaskActionInEntityMutation(tx, { taskId, userId: input.actor.userId });
      }
    }
    return toView(resolved.projectSlug, updated, revision);
  };
  return input.tx ? run(input.tx) : input.db.transaction(run);
}

export async function reviseWireframe(input: {
  db: AppDb;
  actor: WireframeActor;
  baseRef: string;
  document: WireframeDocument;
  command: WireframeCommand;
  rationale: string;
}): Promise<WireframeRevisionView> {
  validateCommand(input.command);
  if (input.rationale.length > WIREFRAME_RATIONALE_MAX) {
    throw new WireframeValidationError("Wireframe rationale exceeds 2000 characters");
  }
  try {
    return await reviseOnce(input);
  } catch (error) {
    const cause = describeDbError(error);
    if (cause?.code !== "23505" || cause.constraint !== COMMAND_CONSTRAINT) throw error;
    const replay = await findCommandReplay(input.db, input.actor, input.command);
    if (replay) return replay;
    throw error;
  }
}

export async function getWireframeRevision(
  db: Db,
  input: { projectId: string; ref: string },
): Promise<WireframeRevisionView> {
  const resolved = await resolveIdentity(db, input.projectId, input.ref, false);
  const revision = await loadRevision(db, resolved.identity, resolved.requestedVersion);
  return toView(resolved.projectSlug, resolved.identity, revision);
}

export async function listWireframeRevisions(
  db: AppDb,
  input: { projectId: string; ref: string; beforeVersion?: number; limit: number },
): Promise<{ items: WireframeRevisionView[]; nextCursor: number | null }> {
  const resolved = await resolveIdentity(db, input.projectId, input.ref, false);
  const rows = await db
    .select()
    .from(wireframeRevisions)
    .where(
      and(
        eq(wireframeRevisions.wireframeId, resolved.identity.id),
        input.beforeVersion === undefined
          ? undefined
          : lt(wireframeRevisions.version, input.beforeVersion),
      ),
    )
    .orderBy(desc(wireframeRevisions.version))
    .limit(input.limit + 1);
  const hasMore = rows.length > input.limit;
  const page = rows.slice(0, input.limit);
  return {
    items: page.map((revision) => toView(resolved.projectSlug, resolved.identity, revision)),
    nextCursor: hasMore ? (page.at(-1)?.version ?? null) : null,
  };
}

export async function listUnattachedWireframes(
  db: AppDb,
  input: {
    projectId: string;
    limit: number;
    cursor?: UnattachedWireframeCursor;
  },
): Promise<{ items: UnattachedWireframeView[]; nextCursor: UnattachedWireframeCursor | null }> {
  const [project] = await db
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .limit(1);
  if (!project) throw new WireframeNotFoundError("Project not found");
  const unattached = notExists(
    db
      .select({ one: taskAttachments.taskId })
      .from(taskAttachments)
      .where(and(eq(taskAttachments.wireframeId, wireframes.id), wireframeParticipationSql())),
  );
  const cursor = input.cursor
    ? or(
        lt(wireframes.updatedAt, input.cursor.updatedAt),
        and(eq(wireframes.updatedAt, input.cursor.updatedAt), lt(wireframes.seq, input.cursor.seq)),
      )
    : undefined;
  const rows = await db
    .select()
    .from(wireframes)
    .where(and(eq(wireframes.projectId, input.projectId), unattached, cursor))
    .orderBy(desc(wireframes.updatedAt), desc(wireframes.seq))
    .limit(input.limit + 1);
  const hasMore = rows.length > input.limit;
  const page = rows.slice(0, input.limit);
  return {
    items: page.map((identity) => ({
      id: identity.id,
      wire: formatWireframeRef(project.slug, identity.seq),
      ref: formatWireframeRevisionRef(project.slug, identity.seq, identity.currentVersion),
      seq: identity.seq,
      title: identity.title,
      currentVersion: identity.currentVersion,
      updatedAt: identity.updatedAt,
    })),
    nextCursor: hasMore
      ? (() => {
          const last = page.at(-1);
          return last ? { updatedAt: last.updatedAt, seq: last.seq } : null;
        })()
      : null,
  };
}

export async function discardUnattachedWireframe(
  db: AppDb,
  input: { projectId: string; currentRef: string },
): Promise<{ discarded: true; ref: string }> {
  return db.transaction(async (tx) => {
    const resolved = await resolveIdentity(tx, input.projectId, input.currentRef, true);
    if (
      resolved.requestedVersion === null ||
      resolved.requestedVersion !== resolved.identity.currentVersion
    ) {
      throw new WireframeConflictError("Discard requires the exact current wireframe ref");
    }
    const [attachment] = await tx
      .select({ taskId: taskAttachments.taskId })
      .from(taskAttachments)
      .where(
        and(eq(taskAttachments.wireframeId, resolved.identity.id), wireframeAttachmentPinSql()),
      )
      .limit(1);
    if (attachment) throw new WireframeConflictError("Attached wireframes cannot be discarded");
    await tx.delete(wireframes).where(eq(wireframes.id, resolved.identity.id));
    return { discarded: true, ref: input.currentRef };
  });
}

/** Lock order for owning-project associations is task, then wireframe. */
export async function associateWireframeWithTask(
  tx: Tx,
  input: { projectId: string; taskId: string; ref: string },
): Promise<{ wireframeId: string; revisionId: string }> {
  const [task] = await tx
    .select({ accountId: projects.accountId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.taskId)))
    .for(TASK_ROW_LOCK, { of: tasks })
    .limit(1);
  if (!task) throw new WireframeNotFoundError("Task not found");
  const resolved = await resolveIdentity(tx, input.projectId, input.ref, true);
  const revision = await loadRevision(tx, resolved.identity, resolved.requestedVersion);
  await upsertWireframeParticipation(tx, {
    accountId: task.accountId,
    projectId: input.projectId,
    taskId: input.taskId,
    wireframeId: resolved.identity.id,
    origin: "independent",
  });
  return { wireframeId: resolved.identity.id, revisionId: revision.id };
}

export async function commitPresentedWireframe(
  db: Db,
  input: {
    projectId: string;
    agentId: number;
    taskId: string;
    commandId: string;
    baseRef?: string;
    rationale: string;
    contents: string;
  },
): Promise<WireframeRevisionView> {
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(input.contents) as JsonValue;
  } catch {
    throw new WireframeValidationError("Wireframe file is not valid JSON");
  }
  const document = wireframeDocumentSchema.parse(parsed);
  const actor: AgentWireframeActor = {
    kind: "agent",
    projectId: input.projectId,
    agentId: input.agentId,
    taskId: input.taskId,
  };
  const command = {
    id: input.commandId,
    requestHash: hashWireframeCommand({
      baseRef: input.baseRef ?? null,
      rationale: input.rationale,
      document: JSON.parse(JSON.stringify(document)) as JsonValue,
    }),
  };
  validateCommand(command);
  if (input.rationale.length > WIREFRAME_RATIONALE_MAX) {
    throw new WireframeValidationError("Wireframe rationale exceeds 2000 characters");
  }
  try {
    return await db.transaction(async (tx) => {
      await lockProjectInsertFence(tx, input.projectId);
      const [task] = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.taskId)))
        .for(TASK_ROW_LOCK)
        .limit(1);
      if (!task) throw new WireframeNotFoundError("Task not found");
      const revision = input.baseRef
        ? await reviseOnce({
            db,
            tx,
            actor,
            baseRef: input.baseRef,
            document,
            command,
            rationale: input.rationale,
          })
        : await createOnce({
            db,
            tx,
            actor,
            document,
            command,
            rationale: input.rationale,
            sourceTaskId: input.taskId,
          });
      await associateWireframeWithTask(tx, {
        projectId: input.projectId,
        taskId: input.taskId,
        ref: revision.ref,
      });
      return revision;
    });
  } catch (error) {
    const cause = describeDbError(error);
    if (cause?.code !== "23505" || cause.constraint !== COMMAND_CONSTRAINT) throw error;
    const replay = await findCommandReplay(db, actor, command);
    if (replay) return replay;
    throw error;
  }
}
