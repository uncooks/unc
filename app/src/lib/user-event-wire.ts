import * as z from "zod";
import type { JsonValue } from "@/lib/json-value";
import { isJsonObject, jsonStringField } from "@/lib/json-value";
import { taskEntityJsonSchema, type TaskEntity } from "@/lib/task-state/entity";
import { taskEntityChangeFrameSchema } from "@/lib/task-entity-frame";
import { notificationSnapshotSchema } from "@/lib/notifications";
import { NOTICE_KIND_PATTERN, NOTICE_LEVELS } from "@/lib/notices";
import { journalHeadsResultSchema, type JournalHeadsResult } from "@/lib/journal-heads-wire";

/** Per-card payload patched into the `task.list` cache by the left sidebar.
 *  Mirrors one row of the `task.list` query (see `taskCardSelect`). */
export const taskCardWireSchema = taskEntityJsonSchema;

export type TaskCardWire = TaskEntity;

/** One global notice (`lib/notices.ts`) as it crosses `/ws/user`.
 *  All strings and enums, no dates: mute state is resolved server-side and never
 *  ships, so a date field appearing here means visibility leaked to the client. */
export const noticeWireSchema = z
  .object({
    key: z.string(),
    // Any well-formed name: downstream builds register kinds on the server,
    // and the client bundle never sees that registry.
    kind: z.string().regex(NOTICE_KIND_PATTERN),
    level: z.enum(NOTICE_LEVELS),
    message: z.string(),
    fingerprint: z.string(),
    href: z.string().optional(),
    action: z
      .discriminatedUnion("type", [
        z.object({ type: z.literal("accountSettings"), tab: z.string(), label: z.string() }),
        z.object({
          type: z.literal("projectSettings"),
          projectId: z.string(),
          tab: z.literal("general"),
          focus: z.literal("webhook"),
          remoteId: z.string().optional(),
          label: z.string(),
        }),
        z.object({
          type: z.literal("externalFailureRetry"),
          noticeKey: z.string(),
          label: z.string(),
        }),
        z.object({ type: z.literal("href"), href: z.string(), label: z.string() }),
      ])
      .optional(),
    dismissible: z.literal(false).optional(),
    progress: z.literal("indeterminate").optional(),
  })
  .strict();

const usageWindowWireSchema = z
  .object({
    utilizationPct: z.number(),
    resetsAt: z.string().nullable(),
  })
  .strict();

export const runtimeUsageSnapshotWireSchema = z
  .object({
    fiveHour: usageWindowWireSchema.nullable(),
    sevenDay: usageWindowWireSchema.nullable(),
    sevenDaySonnet: usageWindowWireSchema.nullable(),
    capturedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export const userSignalSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("repositoryCoverageChanged"),
    accountId: z.string().min(1),
    patId: z.string().min(1).optional(),
  }),
  z.strictObject({
    type: z.literal("projectDeletionChanged"),
    accountId: z.string().min(1),
    projectId: z.string().min(1),
  }),
  z.object({ type: z.literal("projectListChanged") }).strict(),
  z.object({ type: z.literal("documentChanged"), projectId: z.string() }).strict(),
  z
    .object({ type: z.literal("memoryChanged"), projectId: z.string(), taskId: z.string() })
    .strict(),
  // A shared memory's description changed or the memory is gone. Reaches every
  // project member, also when the writer's task is not visible to them.
  z.object({ type: z.literal("projectMemoryChanged"), projectId: z.string() }).strict(),
  z.object({ type: z.literal("taskListChanged"), projectId: z.string() }).strict(),
  z.object({ type: z.literal("workflowChanged"), projectId: z.string() }).strict(),
  z.object({ type: z.literal("roleChanged"), projectId: z.string() }).strict(),
  z.object({ type: z.literal("taskLabelChanged"), projectId: z.string() }).strict(),
  z.object({ type: z.literal("loopChanged"), projectId: z.string() }).strict(),
  z.object({ type: z.literal("promptRuleChanged"), projectId: z.string() }).strict(),
  z.object({ type: z.literal("projectModelChanged"), projectId: z.string() }).strict(),
  z
    .object({
      type: z.literal("projectChanged"),
      projectId: z.string(),
      slug: z.string(),
      repositoryConflict: z.literal(true).optional(),
    })
    .strict(),
  z.object({ type: z.literal("taskChanged"), projectId: z.string(), taskId: z.string() }).strict(),
  z.object({ type: z.literal("todoChanged"), projectId: z.string(), taskId: z.string() }).strict(),
  z.object({ type: z.literal("agentChanged"), projectId: z.string(), taskId: z.string() }).strict(),
  z.object({ type: z.literal("runtimeChanged") }).strict(),
  z
    .object({
      type: z.literal("runtimeUsageChanged"),
      runtimeId: z.string(),
      adapter: z.enum(["claude", "codex"]),
      snapshot: runtimeUsageSnapshotWireSchema,
    })
    .strict(),
  z.object({ type: z.literal("planChanged"), projectId: z.string(), taskId: z.string() }).strict(),
  z
    .object({ type: z.literal("userQuestionChanged"), projectId: z.string(), taskId: z.string() })
    .strict(),
  // The viewer's complete current notice set, pushed rather than fetched — the
  // client replaces its store wholesale (see contexts/notices.tsx).
  //
  // `accountId` is a DISPLAY filter, not an authorization one: a socket is
  // registered under every org its user belongs to (user-connection.ts), so a
  // push for org X legitimately reaches a viewer whose active org is Y, and
  // without this the wholesale replace would wipe org Y's bar.
  //
  // `issuedAt` orders concurrent pushes — same job as `cardChangeSeq` above and
  // `issuedAt` prevents a late-arriving older frame from
  // resurrects a notice the user just dismissed. It crosses as an ISO string
  // (this wire is bare JSON, not superjson), hence `z.coerce.date()`.
  z
    .object({
      type: z.literal("noticesChanged"),
      accountId: z.string(),
      issuedAt: z.coerce.date(),
      notices: z.array(noticeWireSchema),
    })
    .strict(),
  notificationSnapshotSchema.extend({ type: z.literal("notificationsChanged") }).strict(),
  // Precise left-nav card delta: patch a single `task.list` entry instead of
  // refetching the whole project list. `card: null` ⇒ the task is gone (drop it).
  z
    .object({
      type: z.literal("taskCardChanged"),
      projectId: z.string(),
      taskId: z.string(),
      card: taskCardWireSchema.nullable(),
    })
    .strict(),
  taskEntityChangeFrameSchema,
]);

export type UserSignal = z.infer<typeof userSignalSchema>;

export interface MalformedTaskCardScope {
  projectId: string;
  taskId: string;
}

export type UserSignalFrame =
  | { kind: "signal"; signal: UserSignal }
  | { kind: "malformedTaskCard"; scope: MalformedTaskCardScope }
  | { kind: "journalHeads"; result: JournalHeadsResult }
  | { kind: "invalid" };

/**
 * Parse a `/ws/user` frame without turning rejected card data into a signal.
 * A malformed task-card object retains only its trusted routing identifiers so
 * the caller can fetch canonical state. The rejected `card` is never returned.
 */
export function parseUserSignalFrameJson(text: string): UserSignalFrame {
  try {
    const raw = JSON.parse(text) as JsonValue;
    const r = userSignalSchema.safeParse(raw);
    if (r.success) return { kind: "signal", signal: r.data };
    const heads = journalHeadsResultSchema.safeParse(raw);
    if (heads.success) return { kind: "journalHeads", result: heads.data };

    if (isJsonObject(raw) && (raw.type === "taskCardChanged" || raw.type === "TaskEntityChanged")) {
      const projectId = jsonStringField(raw, "projectId");
      const taskId = jsonStringField(raw, "taskId");
      if (projectId && taskId) {
        return { kind: "malformedTaskCard", scope: { projectId, taskId } };
      }
    }
    return { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

export function parseUserSignalJson(text: string): UserSignal | null {
  const frame = parseUserSignalFrameJson(text);
  return frame.kind === "signal" ? frame.signal : null;
}
