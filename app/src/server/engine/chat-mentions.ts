import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { isPatHost } from "@/lib/manager-task";
import { chatRecipientKey } from "@/lib/chat-attempt-state";
import type { ChatRouteRecipient, RouteFailure } from "@/server/db/json-types";
import type { ChatMentionWitness } from "@/server/task-state/effects/intents";
import {
  chatRoutingContext,
  assertChatRoutingActive,
  ChatRoutingCancelled,
  ChatRoutingRefused,
} from "@/server/engine/chat-routing-context";
import { chatMentionWitness, validatorMentionRefusal } from "@/server/engine/validator-mention";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { CommandRefusedError } from "@/server/task-state/command-outcome";
/**
 * Task-chat `@` mentions of colleagues. A message that mentions a colleague
 * and not the coordinator is routed by the server: mentioned roles join, a
 * validator with text runs the validation flow, a worker with text gets an
 * assignment in the coordinator's name, and the coordinator gets one summary
 * notice. A message that mentions the coordinator stays ordinary chat; only
 * its joins run.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import type { AppDb } from "@/server/db/client";
import { agents, roles } from "@/server/db/schema";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import {
  heldTaskPhase,
  type MentionAgent,
  type MentionRole,
  type MentionTask,
  projectRoleRows,
  readMentionTask,
  taskAgentRows,
  taskCoordinatorId,
} from "@/server/engine/mention-owners";
import type { OwnerContext } from "@/server/task-state/owner-context";
import {
  McpToolError,
  deliverOrQueueToAgent,
  describeDroppedInput,
} from "@/server/engine/delivery";
import { insertTaskEventRowIfAbsent, publishInsertedTaskEvent } from "@/server/engine/events";
import { formatUserMentionNotice, type UserMentionNoticeInput } from "@/server/engine/messages";
import {
  assertUserAssignable,
  assignFromUser,
  coordinatorNoticePhase,
  joinColleague,
  listJoinableRoles,
  notifyColleagueJoined,
  requestUserValidation,
  resolveColleagueAgentConfig,
  roleSlug,
} from "@/server/engine/task-colleagues";
import { resolveTaskState } from "@/server/task-state/resolve";
import {
  events,
  pendingAgentInputs,
  taskEffectOrigins,
  taskEffects,
  type tasks,
  users,
} from "@/server/db/schema";
import { createHash } from "node:crypto";
import { fromMarkdown } from "mdast-util-from-markdown";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import { formatUserWire } from "@/lib/wire-names";

type AgentRow = typeof agents.$inferSelect;
type RoleRow = typeof roles.$inferSelect;
type TaskRow = typeof tasks.$inferSelect;

const MENTION_LINK = /\[[^\]\n]*\]\(agent:\/\/([^)\s]+)\)/g;

/** Mention links outside code (inline, fenced or indented), which never addresses anyone. */
function mentionLinks(markdown: string): RegExpExecArray[] {
  const code: [number, number][] = [];
  interface Node {
    type: string;
    position?: { start: { offset?: number }; end: { offset?: number } };
    children?: readonly Node[];
  }
  const visit = (node: Node): void => {
    const { start, end } = node.position ?? { start: {}, end: {} };
    if ((node.type === "code" || node.type === "inlineCode") && start.offset !== undefined) {
      code.push([start.offset, end.offset ?? markdown.length]);
      return;
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(fromMarkdown(markdown));
  return [...markdown.matchAll(MENTION_LINK)].filter(
    (match) => !code.some(([from, to]) => match.index < to && match.index + match[0].length > from),
  );
}

/** Distinct agent mention targets outside code, in order of first appearance. */
export function parseAgentMentionTargets(markdown: string): string[] {
  const seen = new Set<string>();
  for (const match of mentionLinks(markdown)) {
    const target = match[1];
    if (target !== undefined) seen.add(target);
  }
  return [...seen];
}

/** True when the message holds nothing but mention links and whitespace. */
export function isMentionOnly(markdown: string): boolean {
  let rest = markdown;
  for (const match of mentionLinks(markdown).reverse()) {
    rest = rest.slice(0, match.index) + rest.slice(match.index + match[0].length);
  }
  return rest.trim().length === 0;
}

/**
 * Admission resolves targets with the narrow mention rows; routing receives
 * the full rows it acts on.
 */
export type MentionTarget<A extends MentionAgent = AgentRow, R extends MentionRole = RoleRow> =
  | { kind: "agent"; agent: A; role: R; wire?: string }
  | { kind: "join"; role: R; wire?: string };

export interface ChatMentions<A extends MentionAgent = AgentRow, R extends MentionRole = RoleRow> {
  /** The coordinator is mentioned: the message stays ordinary chat. */
  coordinatorAddressed: boolean;
  /** Colleagues other than the coordinator, deduped by agent or role. */
  targets: MentionTarget<A, R>[];
  mentionOnly: boolean;
}

/** Mentions as admission resolves them. */
export type AdmittedChatMentions = ChatMentions<MentionAgent, MentionRole>;

/**
 * Resolve mention targets against the task: an agent wire first, then a role
 * with an agent here (its lowest instance), then any other project role, which
 * is a join. Returns null when the message names no colleague.
 */
export async function resolveChatMentions(
  db: AppDb | Tx,
  task: Pick<TaskRow, "id" | "projectId">,
  text: string,
  owners?: OwnerContext,
): Promise<AdmittedChatMentions | null> {
  const raw = parseAgentMentionTargets(text);
  if (raw.length === 0) return null;
  const coordinatorId = await taskCoordinatorId(db, owners, task.id);
  const taskAgents = await taskAgentRows(db, owners, task.id);
  const projectRoles = await projectRoleRows(db, owners, task.projectId);
  const roleById = new Map(projectRoles.map((role) => [role.id, role]));
  let joinable: Set<string> | undefined;

  let coordinatorAddressed = false;
  const targets: MentionTarget<MentionAgent, MentionRole>[] = [];
  const seenAgents = new Set<number>();
  const seenRoles = new Set<string>();
  for (const ref of raw) {
    const agent =
      taskAgents.find((row) => row.wireName === ref) ??
      taskAgents.find((row) => row.roleId === ref);
    const role = roleById.get(agent?.roleId ?? ref);
    if (role?.deletedAt !== null) {
      throw new CommandRefusedError(
        `Cannot send message: agent://${ref} does not resolve to an active colleague or role in this project.`,
      );
    }
    if (agent) {
      if (agent.id === coordinatorId) {
        coordinatorAddressed = true;
        continue;
      }
      if (seenAgents.has(agent.id)) continue;
      seenAgents.add(agent.id);
      seenRoles.add(role.id);
      targets.push({ kind: "agent", agent, role });
      continue;
    }
    joinable ??= new Set((await listJoinableRoles(db, task.id, { owners })).map((row) => row.id));
    if (!joinable.has(role.id)) {
      throw new CommandRefusedError(
        `Cannot send message: agent://${ref} (${role.name}) cannot join this task.`,
      );
    }
    if (seenRoles.has(role.id)) continue;
    seenRoles.add(role.id);
    targets.push({ kind: "join", role });
  }
  if (targets.length === 0) return null;
  return { coordinatorAddressed, targets, mentionOnly: isMentionOnly(text) };
}

/** Where the mentioning text was written. Names the surface in the coordinator notice. */
export type MentionSurface =
  | "chat"
  | "question_answer"
  | "question_dismissal"
  | "tui_answer"
  | "plan_rejection"
  | "replanning"
  | "result_changes";

/**
 * `join_only`: the text retires the Plan or Result a validator would review
 * (plan rejection, replanning, Result changes), so a validator mentioned with
 * text joins but is not asked to validate.
 */
export type MentionValidationMode = "route" | "join_only";

/** Mention routing a caller asks for on human text it sends to the task. */
export interface TextMentionRoute {
  text: string;
  userWire: string;
}

/**
 * Admission for mentions in human text other than task chat: resolve the
 * targets and run chat's routable checks against the state this transaction
 * commits. Throws the chat refusals. Null when the text names no colleague or
 * the task cannot be resolved.
 */
export async function admitTextMentions(
  tx: Tx,
  input: { taskId: string; text: string; validation: MentionValidationMode },
): Promise<AdmittedChatMentions | null> {
  if (parseAgentMentionTargets(input.text).length === 0) return null;
  const task = await readMentionTask(tx, input.taskId);
  if (!task || isPatHost(task)) return null;
  // An answer's transaction can carry outbox payloads, whose boundary hides
  // every failure but an `McpToolError`; the refusal is user-facing.
  try {
    const mentions = await resolveChatMentions(tx, task, input.text);
    if (!mentions) return null;
    if (!mentions.coordinatorAddressed)
      await assertChatMentionsRoutable(tx, task, mentions, undefined, input.validation);
    return mentions;
  } catch (error) {
    if (error instanceof CommandRefusedError) throw new McpToolError(error.message);
    throw error;
  }
}

/** True when a mention route is already armed for this event. */
export async function mentionRouteArmed(tx: Tx, taskId: string, eventId: string): Promise<boolean> {
  const [origin] = await tx
    .select({ taskId: taskEffectOrigins.taskId })
    .from(taskEffectOrigins)
    .where(
      and(
        eq(taskEffectOrigins.taskId, taskId),
        eq(taskEffectOrigins.originKey, stableTaskEffectOriginKey("chat_mentions", eventId)),
      ),
    )
    .limit(1);
  return origin !== undefined;
}

/** Arm the durable `chat_mention_route` effect for admitted mentions, keyed by `eventId`. */
export async function armMentionRoute(
  tx: Tx,
  input: {
    taskId: string;
    cycle: number;
    eventId: string;
    commandId: string;
    text: string;
    userWire: string;
    userId: string;
    mentions: AdmittedChatMentions;
    witness: ChatMentionWitness | undefined;
    surface?: MentionSurface;
    validation?: MentionValidationMode;
  },
): Promise<void> {
  const { mentions, witness } = input;
  await armOriginKeyEffects(
    tx,
    {
      taskId: input.taskId,
      originKey: stableTaskEffectOriginKey("chat_mentions", input.eventId),
      originCycle: input.cycle,
    },
    preallocateEffectIntents([
      {
        kind: "chat_mention_route",
        target: input.eventId,
        payload: {
          eventId: input.eventId,
          ...(witness ? { witness } : {}),
          commandId: input.commandId,
          text: input.text,
          userWire: input.userWire,
          userId: input.userId,
          coordinatorAddressed: mentions.coordinatorAddressed,
          mentionOnly: mentions.mentionOnly,
          ...(input.surface && input.surface !== "chat" ? { surface: input.surface } : {}),
          ...(input.validation === "join_only" ? { validation: input.validation } : {}),
          targets: mentions.targets.map((target) => ({
            roleId: target.role.id,
            wire: target.kind === "agent" ? target.agent.wireName : roleSlug(target.role.name),
            agentId: target.kind === "agent" ? target.agent.id : null,
          })),
        },
      },
    ]),
  );
}

/**
 * Admit and arm in one step for a caller that sends human text in its own
 * transaction. `eventId` keys the route; `cycle` is the cycle the transaction
 * commits.
 */
export async function admitAndArmTextMentions(
  tx: Tx,
  input: {
    taskId: string;
    cycle: number;
    eventId: string;
    commandId: string;
    userId: string;
    route: TextMentionRoute;
    surface: MentionSurface;
    validation: MentionValidationMode;
  },
): Promise<void> {
  const mentions = await admitTextMentions(tx, {
    taskId: input.taskId,
    text: input.route.text,
    validation: input.validation,
  });
  if (!mentions) return;
  await armMentionRoute(tx, {
    taskId: input.taskId,
    cycle: input.cycle,
    eventId: input.eventId,
    commandId: input.commandId,
    text: input.route.text,
    userWire: input.route.userWire,
    userId: input.userId,
    mentions,
    witness: await chatMentionWitness(tx, input.taskId),
    surface: input.surface,
    validation: input.validation,
  });
}

/**
 * After commit, run the task's pending mention routes instead of waiting for
 * the next sweep. Text without mentions arms nothing, so it costs no query.
 */
export function routeMentionsAfterCommit(
  db: AppDb,
  taskId: string,
  text: string | undefined,
): void {
  if (!text || parseAgentMentionTargets(text).length === 0) return;
  runAfterCommit(db, "mention routing", (root) => runPendingMentionRoutes(root, taskId));
}

async function runPendingMentionRoutes(db: AppDb, taskId: string): Promise<void> {
  const rows = await db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "chat_mention_route"),
        eq(taskEffects.state, "pending"),
      ),
    );
  if (rows.length > 0)
    await runEffectSweep(db, {
      kinds: NORMAL_RUNTIME_EFFECT_KINDS,
      effectIds: rows.map((row) => row.id),
      limit: rows.length,
    });
}

/**
 * The runtime event that opened the agent's open terminal question: the
 * earliest `working/asking_user` `AgentStateChanged` row of its newest run,
 * read from uncollapsed history so every client and retry resolves the same
 * row. Null when the newest state is not asking the user.
 */
export async function resolveOpenTuiDialogEventId(
  tx: Tx,
  input: { taskId: string; agentId: number },
): Promise<string | null> {
  const rows = await tx
    .select({
      id: events.id,
      eventType: events.eventType,
      newState: sql<string | null>`${events.payload}->'state'->>'newState'`,
      activityType: sql<string | null>`${events.payload}->'state'->'activity'->>'type'`,
    })
    .from(events)
    .where(
      and(
        eq(events.taskId, input.taskId),
        sql`((${events.eventType} = 'AgentStateChanged' AND ${events.agentId} = ${input.agentId} AND ${events.source} = 'runtime') OR ${events.eventType} = 'ConversationReset')`,
      ),
    )
    .orderBy(sql`${events.createdAt} desc`, sql`${events.id} desc`)
    .limit(TUI_DIALOG_SCAN_LIMIT);
  let opening: string | null = null;
  for (const row of rows) {
    if (
      row.eventType !== "AgentStateChanged" ||
      row.newState !== "working" ||
      row.activityType !== "asking_user"
    )
      break;
    opening = row.id;
  }
  return opening;
}

const TUI_DIALOG_SCAN_LIMIT = 500;

/**
 * Mentions in a terminal question's free-text answer. Admitted and armed
 * before the answer is dispatched, keyed by the open dialog, the user and the
 * text: a retry of the same answer replays, another dialog or user does not.
 */
export async function admitAndArmTuiAnswerMentions(
  tx: Tx,
  input: { taskId: string; agentId: number; userId: string; text: string },
): Promise<void> {
  if (parseAgentMentionTargets(input.text).length === 0) return;
  const dialogEventId = await resolveOpenTuiDialogEventId(tx, input);
  if (dialogEventId === null) throw new McpToolError("This question is no longer open");
  const eventId = `tui-answer:${createHash("sha256")
    .update(JSON.stringify([dialogEventId, input.userId, input.text]))
    .digest("hex")}`;
  if (await mentionRouteArmed(tx, input.taskId, eventId)) return;
  const state = await resolveTaskState(tx, input.taskId);
  const [user] = await tx
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1);
  if (!state || !user) throw new McpToolError("task state is unavailable");
  const mentions = await admitTextMentions(tx, {
    taskId: input.taskId,
    text: input.text,
    validation: "route",
  });
  if (!mentions) return;
  await armMentionRoute(tx, {
    taskId: input.taskId,
    cycle: state.cycle,
    eventId,
    commandId: eventId,
    text: input.text,
    userWire: formatUserWire(user.name),
    userId: input.userId,
    mentions,
    witness: await chatMentionWitness(tx, input.taskId),
    surface: "tui_answer",
    validation: "route",
  });
}

/**
 * Checks that must pass before the `UserChat` row is written for a routed
 * message. Throws `McpToolError`; the caller maps it to a refusal.
 */
export async function assertChatMentionsRoutable(
  db: AppDb | Tx,
  task: MentionTask,
  mentions: AdmittedChatMentions,
  owners?: OwnerContext,
  validation: MentionValidationMode = "route",
): Promise<void> {
  const phase = heldTaskPhase(db, owners, task.id) ?? (await resolveTaskState(db, task.id))?.phase;
  if (!phase) throw new McpToolError("task state is unavailable");
  if (phase === "closed") {
    throw new McpToolError("colleagues cannot be addressed on a closed task");
  }
  const joinable = new Set(
    (await listJoinableRoles(db, task.id, { owners })).map((role) => role.id),
  );
  for (const target of mentions.targets) {
    if (!mentions.mentionOnly && target.role.isValidator && validation === "route") {
      const refusal = await validatorMentionRefusal(db, { task }, owners);
      if (refusal) throw new CommandRefusedError(refusal);
    }
    if (target.kind === "join") {
      if (!joinable.has(target.role.id)) {
        throw new McpToolError(`${target.role.name} cannot join this task`);
      }
      await resolveColleagueAgentConfig(db, task, target.role);
      continue;
    }
    if (mentions.mentionOnly || target.role.isValidator) continue;
    await assertUserAssignable(db, {
      task,
      phase,
      agent: target.agent,
      isValidator: false,
    });
  }
}

/** Join every mentioned role that can join. Used for coordinator-addressed chat. */
export async function joinMentionedRoles(
  db: AppDb,
  task: TaskRow,
  mentions: AdmittedChatMentions,
): Promise<void> {
  const joinable = new Set((await listJoinableRoles(db, task.id)).map((role) => role.id));
  for (const target of mentions.targets) {
    if (target.kind === "join" && joinable.has(target.role.id)) {
      await joinColleague(db, { taskId: task.id, roleId: target.role.id });
    }
  }
}

/**
 * Run a routed message's steps after its `UserChat` event is recorded. Each
 * step is idempotent per command, so a resend completes what a crash left.
 * Returns the warnings shown to the user.
 */
export async function routeChatMentions(
  db: AppDb,
  input: {
    task: TaskRow;
    mentions: ChatMentions;
    text: string;
    userWire: string;
    userId: string;
    commandId: string;
    userChatEventId: string;
    witness?: ChatMentionWitness;
    attemptId?: string;
    retryRecipients?: ChatRouteRecipient[];
    initialFailures?: RouteFailure[];
    surface?: MentionSurface;
    validation?: MentionValidationMode;
  },
): Promise<string[]> {
  const { task, mentions } = input;
  const attemptId = input.attemptId ?? input.userChatEventId;
  const dedupeKey = `mention-routed:${input.userChatEventId}${input.attemptId ? `:${input.attemptId}` : ""}`;
  const [completed] = await db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.taskId, task.id), eq(events.dedupeKey, dedupeKey)))
    .limit(1);
  if (completed) return [];
  const coordinator = await getCoordinatorAgentForTask(db, task.id);
  if (!coordinator) throw new McpToolError("The task has no coordinator");
  const recipients: ChatRouteRecipient[] = input.initialFailures?.map((f) => f.recipient) ?? [];
  const failures: RouteFailure[] = [...(input.initialFailures ?? [])];
  const joined: { wire: string; roleName: string }[] = [];
  const assignments: { wire: string; seq: number }[] = [];
  const validations: { wire: string; kind: "plan" | "result" }[] = [];
  const warnings: string[] = failures.flatMap((f) => (f.message ? [f.message] : []));
  const summary: UserMentionNoticeInput = {
    ...(input.surface ? { surface: input.surface } : {}),
    userWire: input.userWire,
    text: input.text,
    joined,
    assignments,
    validations,
    warnings,
  };
  const allowed = (recipient: ChatRouteRecipient) =>
    !input.retryRecipients ||
    input.retryRecipients.some((r) => chatRecipientKey(r) === chatRecipientKey(recipient));
  const run = async (recipient: ChatRouteRecipient, operation: () => Promise<void>) => {
    if (!allowed(recipient)) return;
    recipients.push(recipient);
    await chatRoutingContext.run(
      {
        taskId: task.id,
        origin: { userChatEventId: input.userChatEventId, attemptId, recipient },
        witness: input.witness,
      },
      async () => {
        await db.transaction(async (tx) => {
          await assertChatRoutingActive(tx, task.id);
        });
        const [terminal] = await db
          .select({ payload: events.payload })
          .from(events)
          .where(
            and(
              eq(events.taskId, task.id),
              inArray(events.eventType, ["UserChatAttemptDelivered", "UserChatRouteFailed"]),
              sql`${events.payload}->>'triggeringEventId' = ${input.userChatEventId}`,
              sql`${events.payload}->>'attemptId' = ${attemptId}`,
              sql`${events.payload}->'recipient'->>'roleId' = ${recipient.roleId}`,
              recipient.agentId === null
                ? sql`${events.payload}->'recipient'->>'agentId' IS NULL`
                : sql`${events.payload}->'recipient'->>'agentId' = ${String(recipient.agentId)}`,
            ),
          )
          .limit(1);
        if (terminal) {
          if (terminal.payload.type === "UserChatRouteFailed") {
            const failure = {
              recipient,
              cause: terminal.payload.cause,
              ...(terminal.payload.message ? { message: terminal.payload.message } : {}),
            };
            failures.push(failure);
          }
          return;
        }
        try {
          await operation();
        } catch (error) {
          if (error instanceof ChatRoutingCancelled) throw error;
          if (!(error instanceof McpToolError) && !(error instanceof ChatRoutingRefused))
            throw error;
          const failure: RouteFailure = {
            recipient,
            cause: error instanceof ChatRoutingRefused ? error.causeCode : "refused",
            message: error.message,
          };
          failures.push(failure);
          warnings.push(error.message);
        }
      },
    );
  };
  try {
    for (const target of mentions.targets) {
      const recipient: ChatRouteRecipient = {
        agentId: target.kind === "agent" ? target.agent.id : null,
        roleId: target.role.id,
        wire:
          target.wire ??
          (target.kind === "agent" ? target.agent.wireName : roleSlug(target.role.name)),
      };
      await run(recipient, async () => {
        let agent: AgentRow;
        if (target.kind === "join") {
          try {
            const outcome = await joinColleague(db, { taskId: task.id, roleId: target.role.id });
            agent = outcome.agent;
            if (
              mentions.mentionOnly &&
              outcome.joined &&
              (!outcome.role.isValidator || task.kind === "goal")
            ) {
              const recipient = {
                agentId: coordinator.id,
                roleId: coordinator.roleId,
                wire: coordinator.wireName,
              };
              await run(recipient, async () => {
                const notice = await notifyColleagueJoined(db, {
                  task,
                  agent,
                  role: outcome.role,
                  userWire: input.userWire,
                });
                if (notice?.outcome === "dropped") {
                  failures.push({ recipient, cause: notice.cause });
                }
              });
            }
            if (!outcome.role.isValidator || task.kind === "goal")
              joined.push({ wire: agent.wireName, roleName: outcome.role.name });
          } catch (error) {
            if (error instanceof McpToolError)
              throw new ChatRoutingRefused("not_joinable", error.message);
            throw error;
          }
        } else agent = target.agent;
        if (mentions.mentionOnly) return;
        if (target.role.isValidator && input.validation === "join_only") {
          warnings.push(
            `@${agent.wireName} validation not started: ${joinOnlyValidationReason(input.surface)}`,
          );
          return;
        }
        if (target.role.isValidator) {
          const context = chatRoutingContext.getStore();
          if (!context) throw new Error("Routing context is missing");
          const outcome = await chatRoutingContext.run({ ...context, validateWitness: true }, () =>
            requestUserValidation(db, {
              task,
              validator: agent,
              text: input.text,
              commandId: input.commandId,
              eventId: input.userChatEventId,
              userId: input.userId,
              witness: input.witness,
              requireWitness: true,
            }),
          );
          if (outcome.kind === "started")
            validations.push({ wire: outcome.validatorWire, kind: outcome.validation });
          else {
            failures.push({
              recipient,
              cause: outcome.cause ?? "validation_refused",
              message: outcome.message,
            });
            warnings.push(outcome.message);
          }
        } else {
          const outcome = await assignFromUser(db, {
            task,
            coordinator,
            agent,
            content: input.text,
            commandId: input.commandId,
            userId: input.userId,
          });
          assignments.push({ wire: agent.wireName, seq: outcome.seq });
          if (outcome.dropped) {
            const message = describeDroppedInput(`@${agent.wireName}`, outcome.dropped);
            failures.push({ recipient, cause: outcome.dropped, message });
            warnings.push(message);
          }
        }
      });
    }
    const coordinatorRecipient = {
      agentId: coordinator.id,
      roleId: coordinator.roleId,
      wire: coordinator.wireName,
    };
    const state = await resolveTaskState(db, task.id);
    const retryCoordinator =
      input.retryRecipients?.some(
        (r) => chatRecipientKey(r) === chatRecipientKey(coordinatorRecipient),
      ) === true;
    const reportable =
      retryCoordinator ||
      (!mentions.mentionOnly &&
        joined.length + assignments.length + validations.length + warnings.length > 0);
    if (reportable && state && coordinatorNoticePhase(state.phase)) {
      await run(coordinatorRecipient, async () => {
        const notice = await deliverOrQueueToAgent(db, {
          taskId: task.id,
          targetAgentId: coordinator.id,
          payload: formatUserMentionNotice(summary),
          interruptAfterInput: false,
          kind: "chat_mention_notice",
          assessmentIntent: "preserve",
          notificationId: `mention-notice:${input.userChatEventId}${input.attemptId ? `:${input.attemptId}` : ""}`,
        });
        if (notice.outcome === "dropped") {
          warnings.push(describeDroppedInput(`@${coordinator.wireName}`, notice.cause));
          failures.push({
            recipient: coordinatorRecipient,
            cause: notice.cause,
            message: describeDroppedInput(`@${coordinator.wireName}`, notice.cause),
          });
        }
      });
    }
    if (retryCoordinator && (!state || !coordinatorNoticePhase(state.phase))) {
      recipients.push(coordinatorRecipient);
      failures.push({
        recipient: coordinatorRecipient,
        cause: "refused",
        message: "The coordinator cannot receive routing notices in the current task phase",
      });
    }
    await chatRoutingContext.run(
      {
        taskId: task.id,
        origin: { userChatEventId: input.userChatEventId, attemptId, recipient: null },
      },
      () =>
        db.transaction(async (tx) => {
          await assertChatRoutingActive(tx, task.id);
          const pendingRows = await tx
            .select({ origin: pendingAgentInputs.chatOrigin })
            .from(pendingAgentInputs)
            .where(
              and(
                eq(pendingAgentInputs.taskId, task.id),
                sql`${pendingAgentInputs.chatOrigin}->>'userChatEventId' = ${input.userChatEventId}`,
                sql`${pendingAgentInputs.chatOrigin}->>'attemptId' = ${attemptId}`,
              ),
            );
          const pendingRecipients = pendingRows.flatMap((row) =>
            row.origin?.recipient ? [row.origin.recipient] : [],
          );
          const routed = await insertTaskEventRowIfAbsent(tx, {
            taskId: task.id,
            agentId: coordinator.id,
            eventType: "UserChatRouted",
            source: "system",
            dedupeKey,
            payload: {
              type: "UserChatRouted",
              triggeringEventId: input.userChatEventId,
              attemptId,
              recipients,
              pendingRecipients,
              failures,
            },
          });
          if (routed.row) await publishInsertedTaskEvent(tx, routed.row);
        }),
    );
  } catch (error) {
    if (!(error instanceof ChatRoutingCancelled)) throw error;
  }
  return warnings;
}

function joinOnlyValidationReason(surface: MentionSurface | undefined): string {
  const reviewed = surface === "result_changes" ? "Result" : "Plan";
  const source =
    surface === "result_changes"
      ? "this change request"
      : surface === "replanning"
        ? "replanning"
        : "this rejection";
  return `${source} replaces the reviewed ${reviewed}; the next one is validated as usual`;
}
