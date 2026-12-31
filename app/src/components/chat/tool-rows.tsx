"use client";

import { errorDetail } from "@/lib/error-text";
import { useContext, useEffect, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  Bot,
  BookOpen,
  ClipboardList,
  FileText,
  ListChecks,
  ListTodo,
  Search,
  Send,
  ShieldCheck,
  Workflow,
} from "lucide-react";
import { MemoryDescriptionsContext } from "@/components/chat/memory-descriptions";
import { useOpenCustomLink } from "@/hooks/use-custom-link-interceptor";
import { parseCustomLink } from "@/lib/custom-link";
import type { JsonValue } from "@/lib/json-value";
import { useMemoryLinkContext, type MemorySearchState } from "@/contexts/memory-link";
import { useDocumentDiffDrawer } from "@/contexts/document-diff-drawer";
import { useProjectSlugs } from "@/contexts/project-slugs";
import { useRouteEntities } from "@/contexts/route-entities";
import { resolveUncProjectId, unopenableProjectMessage } from "@/lib/ref-project";
import { parseDocumentTaskRefSource, parseUncRef } from "@/lib/unc-ref";
import { useUncLink } from "@/contexts/unc-link";
import { useRoleLinkContext } from "@/contexts/role-link";
import { useWorkflowLinkContext } from "@/contexts/workflow-link";
import {
  activateDocumentToolNavigation,
  documentToolNavigation,
  transcriptEntityHref,
} from "@/lib/transcript-entity-navigation";
import { trpcVanillaClient } from "@/lib/trpc";
import { trpc } from "@/components/providers";
import { useSettingsModalOptional } from "@/contexts/settings-modal";
import { forgeChannelWebUrl } from "@/lib/forge-channel-ref";
import { isGoalReturnToWorkEvent, type ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { TranscriptMetaRow } from "@/components/chat/transcript-meta-row";
import { useTaskChannel } from "@/components/channel-identity";
import { MemoryRow, isMemoryWriteTool } from "@/components/chat/memory-row";
import { GoalReturnToWorkRow } from "@/components/chat/goal-return-row";
import { UncoverTranscriptRow } from "@/components/uncover/uncover-transcript-row";
import { uncoverTranscriptTarget } from "@/components/uncover/uncover-ui";
import type { UncoverToolMetadata } from "@/lib/uncover-types";

/**
 * Tool-call rows and the entity plumbing behind them.
 *
 * MCP audits carry entity navigation and argument hints. Core channel send
 * audits describe intent; delivery evidence belongs to the integration outbox.
 */

const TODO_TOOLS = new Set([
  "create_todo",
  "complete_todo",
  "list_todos",
  "get_todo",
  "assign",
  "ask_agent",
  "ask_child",
  "ask_user",
  "request_document_access",
  "raise_blocker",
  "resolve_blocker",
  "finish_assignment",
  "answer_question",
]);

export type ToolEntityRef = NonNullable<
  Extract<ChatTranscriptEvent, { kind: "tool" }>["entityRef"]
>;

type ToolEvent = Extract<ChatTranscriptEvent, { kind: "tool" }>;

/** Where a row's entity lives, or the linked slug a legacy row named but the directory cannot place. */
export type RowProjectScope = { projectId: string } | { unresolvedSlug: string };

function parsedArgs(argsJson: string): Record<string, JsonValue> {
  try {
    const parsed = JSON.parse(argsJson) as JsonValue;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Selector kinds that name the task a `task` entity row opens: the task itself, or a Plan/Result of it (`accept`, `request_changes`). */
const TASK_SELECTOR_KINDS: ReadonlySet<string> = new Set([
  "task",
  "plan",
  "planRevision",
  "result",
  "resultAttempt",
]);

/** The project slug a row's own selector names: the call's `project`, its task-bound ref, or the entity's source ref. */
function entitySelectorSlug(tool: Pick<ToolEvent, "args" | "entityRef">): string | undefined {
  const ref = tool.entityRef;
  if (!ref) return undefined;
  const args = parsedArgs(tool.args);
  switch (ref.kind) {
    case "memory":
      return typeof args.project === "string" && args.project !== "" ? args.project : undefined;
    case "task": {
      for (const key of ["task_id", "ref"] as const) {
        const value = args[key];
        const parsed = typeof value === "string" ? parseUncRef(value.trim()) : null;
        if (parsed && TASK_SELECTOR_KINDS.has(parsed.kind)) return parsed.projectSlug;
      }
      return typeof args.project === "string" && args.project !== "" ? args.project : undefined;
    }
    case "document": {
      const source = ref.sourceRef ? parseDocumentTaskRefSource(ref.sourceRef) : null;
      // A proposal resolves server-side through `document.proposalContext`,
      // which places it without the client directory.
      return source && source.kind !== "documentProposal" ? source.projectSlug : undefined;
    }
    case "wireframe":
      return parseUncRef(ref.sourceRef)?.projectSlug;
    default:
      return undefined;
  }
}

/**
 * The project a row's entity opens in. The server records it on rows whose
 * entity is not the host's; a row recorded without it recovers the project
 * from its own selector, and never falls back to a same-numbered host entity.
 */
export function toolEntityScope(
  tool: Pick<ToolEvent, "args" | "entityRef">,
  hostProjectId: string,
  resolveSlug: (slug: string) => string | undefined,
): RowProjectScope {
  const ref = tool.entityRef;
  if (ref && "projectId" in ref && ref.projectId !== undefined) return { projectId: ref.projectId };
  const slug = entitySelectorSlug(tool);
  if (slug === undefined) return { projectId: hostProjectId };
  const projectId = resolveSlug(slug);
  return projectId ? { projectId } : { unresolvedSlug: slug };
}

/** Slug → same-account project id from the host's point of view. */
export function useRefProjectResolver(hostProjectId: string): (slug: string) => string | undefined {
  const projects = useProjectSlugs();
  const route = useRouteEntities();
  return (slug) =>
    resolveUncProjectId(slug, hostProjectId, route.projectId, route.projectSlug, projects);
}

function refuseUnresolved(slug: string, href?: string): () => void {
  return () => {
    toast.error(unopenableProjectMessage(slug), href ? { description: href } : undefined);
  };
}

export function useEntityRowAction({
  projectId,
  taskId,
  entityRef,
  scope = { projectId },
}: {
  projectId: string;
  taskId?: string;
  entityRef?: ToolEntityRef;
  /** The entity's own project, from `toolEntityScope`; the host when omitted. */
  scope?: RowProjectScope;
}): (() => void) | undefined {
  const memCtx = useMemoryLinkContext();
  const uncLink = useUncLink();
  const roleCtx = useRoleLinkContext();
  const workflowCtx = useWorkflowLinkContext();
  const documentDiff = useDocumentDiffDrawer();
  const projectSlugs = useProjectSlugs();
  const router = useRouter();
  if (!entityRef) return undefined;
  const href = transcriptEntityHref(entityRef);
  if ("unresolvedSlug" in scope) {
    return entityRef.kind === "memory" ||
      entityRef.kind === "task" ||
      entityRef.kind === "document" ||
      entityRef.kind === "wireframe"
      ? refuseUnresolved(
          scope.unresolvedSlug,
          "sourceRef" in entityRef ? entityRef.sourceRef : undefined,
        )
      : undefined;
  }
  const entityProjectId = scope.projectId;

  switch (entityRef.kind) {
    case "memory":
      return memCtx
        ? () => {
            memCtx.openMemoryLink(entityRef.memoryId, { projectId: entityProjectId });
          }
        : undefined;
    case "todo":
      return uncLink && taskId
        ? () => {
            uncLink.open({ kind: "todo", taskId, seq: entityRef.todoSeq }, { projectId });
          }
        : undefined;
    case "task":
      return uncLink
        ? () => {
            uncLink.open(
              { kind: "task", taskId: entityRef.taskDbId },
              { projectId: entityProjectId },
            );
          }
        : href
          ? () => {
              router.push(href);
            }
          : undefined;
    case "plan":
      return href
        ? () => {
            router.push(href);
          }
        : undefined;
    case "role":
      return roleCtx
        ? () => {
            roleCtx.openRoleLink(entityRef.roleId, { projectId, taskId });
          }
        : undefined;
    case "workflow":
      return workflowCtx
        ? () => {
            workflowCtx.openWorkflowLink(entityRef.workflowId);
          }
        : undefined;
    case "document": {
      const navigation = documentToolNavigation(
        entityProjectId === projectId ? entityRef : { ...entityRef, projectId: entityProjectId },
        projectId,
        taskId,
        projectSlugs,
      );
      if (!navigation) return undefined;
      if (navigation.kind === "proposal") {
        return documentDiff
          ? () => {
              void activateDocumentToolNavigation(navigation, {
                resolveProposalContext: (input) =>
                  trpcVanillaClient.document.proposalContext.query(input),
                openProposal: (input) => {
                  documentDiff.openDocumentProposalDiff(input);
                },
                openRevision: () => undefined,
              }).catch((error) => {
                toast.error(`Could not open document proposal: ${errorDetail(error)}`, {
                  description: navigation.proposalRef,
                });
              });
            }
          : undefined;
      }
      return uncLink
        ? () => {
            void activateDocumentToolNavigation(navigation, {
              resolveProposalContext: () => Promise.reject(new Error("unreachable")),
              openProposal: () => undefined,
              openRevision: (revisionRef, scope) => {
                uncLink.openUncRef(revisionRef, scope);
              },
            });
          }
        : undefined;
    }
    case "wireframe":
      return uncLink
        ? () => {
            uncLink.openUncRef(entityRef.sourceRef, { projectId: entityProjectId });
          }
        : undefined;
    // A validation write opens through its target: `toolTarget` reads the
    // finding or pass ref the event carries, or the finding ref in the args.
    case "validation":
      return undefined;
  }
}

/* Tools whose entity kind is implied by the name alone. `entityRef` is the
   primary source, but it only exists on events recorded after the tool started
   emitting one — without this, historical rows fall through to the generic ✻. */
const TOOL_ICON_BY_NAME: Record<string, ReactNode> = {
  submit_plan: <ClipboardList className="size-3" />,
};

function toolEntityIcon(entityRef?: ToolEntityRef): ReactNode | null {
  if (!entityRef) return null;
  switch (entityRef.kind) {
    case "memory":
      return <BookOpen className="size-3" />;
    case "todo":
      return <ListTodo className="size-3" />;
    case "task":
      return <ListChecks className="size-3" />;
    case "plan":
      return <ClipboardList className="size-3" />;
    case "role":
      return <Bot className="size-3" />;
    case "workflow":
      return <Workflow className="size-3" />;
    case "document":
      return <FileText className="size-3" />;
    case "wireframe":
      return <FileText className="size-3" />;
    case "validation":
      return <ShieldCheck className="size-3" />;
  }
}

export function EntityHint({
  entityRef,
  projectId,
}: {
  entityRef?: ToolEntityRef;
  /** The memory's own project; undefined for a linked selector the directory cannot place. */
  projectId?: string;
}) {
  const { describe, register } = useContext(MemoryDescriptionsContext);
  const memoryId = entityRef?.kind === "memory" ? entityRef.memoryId : undefined;

  // Lazily request the description for this memory row only once it mounts —
  // which only happens when its tool-call group is expanded.
  useEffect(() => {
    if (memoryId !== undefined && projectId !== undefined) register(memoryId, projectId);
  }, [memoryId, projectId, register]);

  if (entityRef?.kind === "memory") {
    return (
      <MemoryHint
        seq={entityRef.memoryId}
        description={projectId === undefined ? undefined : describe(entityRef.memoryId, projectId)}
      />
    );
  }
  return null;
}

function MemoryHint({ seq, description }: { seq: number; description?: string }) {
  const truncated =
    description && description.length > 80 ? description.slice(0, 77) + "…" : description;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="shrink-0">#{seq}</span>
      {truncated ? <span className="truncate">{truncated}</span> : null}
    </span>
  );
}

/**
 * The drawer state for a `memory_search` row. A recorded page opens exactly
 * as the agent received it; a search of a named linked project recorded
 * without its page opens unrecorded rather than replaying in the host; any
 * other search replays in the row's own project. Malformed args still open
 * the drawer with no filter.
 */
export function memorySearchState(
  tool: Pick<ToolEvent, "args" | "resultHits">,
  agentId: number,
  hostProjectId: string,
  resolveSlug: (slug: string) => string | undefined,
): MemorySearchState {
  const args = parsedArgs(tool.args);
  const str = (value: JsonValue | undefined) =>
    typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
  const kind = str(args.kind);
  const query = str(args.query);
  const state: MemorySearchState = {
    agentId,
    hostProjectId,
    ...(kind ? { kind } : {}),
    ...(query ? { query } : {}),
  };
  if (tool.resultHits) return { ...state, recorded: tool.resultHits };
  const project = str(args.project);
  if (project !== undefined && resolveSlug(project) !== hostProjectId) {
    return { ...state, unrecordedProjectSlug: project };
  }
  return state;
}

/**
 * The goalie's brief and the child it was sent to, out of the stored call.
 *
 * Both optional on purpose: the row's SHAPE is decided by the tool name alone
 * (see `isGoalReturnToWorkEvent`), so unparseable args cost the body and the
 * reference, never the row.
 */
export function goalReturnToWorkArgs(argsJson: string): { findings?: string; taskRef?: string } {
  try {
    const parsed = JSON.parse(argsJson) as Record<string, string | number | boolean | null>;
    // `request_changes` names its brief `assignment`; `return_goal_child_to_work`
    // names it `findings`.
    const brief = parsed.assignment ?? parsed.findings;
    const findings = typeof brief === "string" && brief.trim() !== "" ? brief : undefined;
    const taskWire = typeof parsed.task_id === "string" ? parsed.task_id : undefined;
    const taskNumber = taskWire?.match(/^task_(\d+)$/)?.[1];
    return {
      ...(findings ? { findings } : {}),
      ...(taskNumber ? { taskRef: `#${taskNumber}` } : {}),
    };
  } catch {
    return {};
  }
}

const MODEL_COMPACTION_TOOLS: ReadonlySet<string> = new Set([
  "create_model_compaction",
  "update_model_compaction",
  "delete_model_compaction",
]);

/** The project settings tab that lists what a tool configures; those entities have no drawer. */
function toolSettingsTab(toolName: string): string | undefined {
  if (toolName === "create_loop") return "loops";
  return MODEL_COMPACTION_TOOLS.has(toolName) || toolName === "delete_prompt_rule"
    ? "models"
    : undefined;
}

/** Extract a short human-readable hint from tool call args JSON. */
export function toolArgHint(toolName: string, argsJson: string): string | null {
  try {
    const parsed = JSON.parse(argsJson) as Record<string, string | number | boolean | null>;
    const truncate = (s: string) => (s.length > 60 ? s.slice(0, 57) + "…" : s);
    const str = (key: string) => {
      const v = parsed[key];
      return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
    };

    // memory_search: combine kind + query when both present
    if (toolName === "memory_search") {
      const kind = str("kind");
      const query = str("query");
      const parts = [kind ? `kind:${kind}` : null, query].filter((x): x is string => x != null);
      return parts.length > 0 ? truncate(parts.join(" ")) : null;
    }

    if (toolName === "set_task_progress") {
      const pct = typeof parsed.pct === "number" ? `${String(parsed.pct)}%` : null;
      const parts = [pct, str("note")].filter((x): x is string => x != null);
      return parts.length > 0 ? truncate(parts.join(" · ")) : null;
    }

    // An empty match is a real value: the override applies to every model.
    if (MODEL_COMPACTION_TOOLS.has(toolName) && typeof parsed.model_match === "string")
      return truncate(parsed.model_match.trim() || "all models");

    for (const key of [
      "query",
      "search",
      "name",
      "title",
      "path",
      "url",
      "pattern",
      "text",
      "kind",
    ]) {
      const val = str(key);
      if (val) return truncate(val);
    }
    // ID-like fields are not shown as hints — they're linked via entityRef instead
  } catch {
    // non-JSON or malformed
  }
  return null;
}

const UNC_PROJECT_PREFIX_RE = /^unc:\/\/[^/]+\//;
const REF_ARG_KEYS = ["ref", "current_plan", "base_ref", "task_id", "task", "id"] as const;
const AGENT_ARG_KEYS = ["agent_id", "source_agent_id", "to"] as const;

export interface ToolTarget {
  /** Short identifier: a unc ref without its project, an agent wire, `todo #N`. */
  label: string;
  /** What the row opens: a canonical entity ref or an agent wire-name link. */
  href?: string;
}

/**
 * The entity a tool call touched, out of its arguments or its validation ref.
 *
 * `projectSlug` turns a bare `task_N` into a ref the drawer stack can open.
 * Memory ids are absent: `EntityHint` shows those with their description.
 */
export function toolTarget(
  tool: Pick<Extract<ChatTranscriptEvent, { kind: "tool" }>, "tool" | "args" | "entityRef">,
  projectSlug?: string,
): ToolTarget | null {
  let args: Record<string, JsonValue>;
  try {
    const parsed = JSON.parse(tool.args) as JsonValue;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    args = parsed;
  } catch {
    return null;
  }
  const withOutcome = (target: ToolTarget): ToolTarget => {
    const outcome =
      tool.tool === "finding_decision"
        ? args.decision
        : tool.tool === "update_finding"
          ? args.outcome
          : undefined;
    return typeof outcome === "string" && outcome !== ""
      ? { ...target, label: `${target.label} · ${outcome}` }
      : target;
  };
  const refTarget = (value: string): ToolTarget | null => {
    if (UNC_PROJECT_PREFIX_RE.test(value)) {
      return { label: value.replace(UNC_PROJECT_PREFIX_RE, ""), href: value };
    }
    const taskNumber = /^task_(\d+)$/.exec(value)?.[1];
    if (taskNumber) {
      return {
        label: `task/${taskNumber}`,
        ...(projectSlug ? { href: `unc://${projectSlug}/task/${taskNumber}` } : {}),
      };
    }
    return null;
  };

  if (tool.entityRef?.kind === "todo") return { label: `todo #${String(tool.entityRef.todoSeq)}` };
  // The finding `report_finding` created, or the pass `complete_validation`
  // finished — neither is in the args.
  if (tool.entityRef?.kind === "validation" && tool.entityRef.ref !== undefined) {
    const target = refTarget(tool.entityRef.ref);
    if (target) return withOutcome(target);
  }
  for (const key of REF_ARG_KEYS) {
    const value = args[key];
    if (typeof value !== "string") continue;
    const target = refTarget(value.trim());
    if (target) return withOutcome(target);
  }
  if (typeof args.id === "number" && TODO_TOOLS.has(tool.tool)) {
    return { label: `todo #${String(args.id)}` };
  }
  // A finding's `refs` are its evidence, not what the call acted on.
  const refs = tool.tool === "report_finding" ? undefined : args.refs;
  if (Array.isArray(refs)) {
    const targets = refs.flatMap((ref) => {
      const target = typeof ref === "string" ? refTarget(ref.trim()) : null;
      return target ? [target] : [];
    });
    const [only] = targets;
    if (only && targets.length === 1) return only;
    if (targets.length > 1) return { label: targets.map((target) => target.label).join(", ") };
  }
  for (const key of AGENT_ARG_KEYS) {
    const value = args[key];
    if (typeof value !== "string") continue;
    // Agents address each other as `ts` or `@ts`; the link takes the bare name.
    const handle = value.trim().replace(/^@/, "");
    if (handle !== "") return { label: handle, href: `agent://${handle}` };
  }
  // A person's handle has no agent drawer to open.
  if (typeof args.user === "string" && args.user.trim() !== "") return { label: args.user.trim() };
  return null;
}

/** A target identifier in the row's detail slot, mono one step under the label. */
function TargetDetail({ target }: { target: ToolTarget }) {
  return <span className="shrink-0 font-mono text-12">{target.label}</span>;
}

/**
 * What a task-lifecycle tool DID, as the act alone.
 *
 * A whole phrase per entry rather than a verb the caller welds a subject onto:
 * `${subject} ${action}` reads as the task doing the acting — "Task #225
 * returned to work" says the task went back, not that someone sent it — and it
 * puts the act inside the label, where every other converted row keeps the
 * thing's own name. The act belongs in the quiet `lead` slot; see
 * `TOOL_PHRASES`, which these are the task-shaped half of.
 */
const TASK_LIFECYCLE_ACTIONS = {
  create_task: "created a task",
  create_child: "created a task",
  update_task: "updated a task",
  update_child: "updated a task",
  cancel_task: "cancelled a task",
  cancel_child: "cancelled a task",
  restore_task: "restored a task",
  accept: "accepted a result",
  complete_goal_child: "completed a task",
  // Result change requests are deliberately absent. They carry a brief,
  // so it renders as prose through `GoalReturnToWorkRow`, which owns the
  // phrase — an entry here would be a second copy nothing reaches.
} as const;

/**
 * What a tool call DID, for the tools that survive concise mode.
 *
 * Those tools are exactly the mutating ones whose outcome has no companion
 * event (`CONCISE_KEPT_MCP_TOOLS`), which makes them the reader's only record
 * of the act — and the only thing standing between concise mode and a screen
 * with no function names on it. The act goes in the row's quiet `lead` slot and
 * the thing's own name becomes the label, which `toolArgHint` already pulls out
 * of the arguments.
 *
 * Tools NOT listed here keep their raw name deliberately: they only appear in
 * verbose mode, inside an expanded activity cluster, where the reader has asked
 * to see the machinery and the tool name is the most precise thing to show.
 */
const TOOL_PHRASES: Record<string, string> = {
  submit_plan: "submitted a plan",
  create_role: "created a role",
  update_role: "updated a role",
  delete_role: "deleted a role",
  restore_role: "restored a role",
  create_workflow: "created a workflow",
  update_workflow: "updated a workflow",
  delete_workflow: "deleted a workflow",
  restore_workflow: "restored a workflow",
};

export function taskLifecyclePresentation(
  tool: Extract<ChatTranscriptEvent, { kind: "tool" }>,
  projectSlug?: string,
): { lead: string; label: string; ref?: string; summary: string } | null {
  const action = (TASK_LIFECYCLE_ACTIONS as Partial<Record<string, string>>)[tool.tool];
  if (!action) return null;

  let taskWire: string | undefined;
  let title: string | undefined;
  try {
    const args = JSON.parse(tool.args) as Record<string, string | null>;
    taskWire = typeof args.task_id === "string" ? args.task_id : undefined;
    title =
      typeof args.title === "string" && args.title.trim() !== "" ? args.title.trim() : undefined;
  } catch {
    // The act still reads if args are malformed; only the subject is lost.
  }

  const taskNumber = taskWire?.match(/^task_(\d+)$/)?.[1];
  const ref = taskNumber ? `#${taskNumber}` : toolTarget(tool, projectSlug)?.label;
  // The task's own name is the label when there is one, with the number
  // trailing as a reference. Without a title the number IS the name, so it
  // moves into the label rather than leaving the row with an act and nothing
  // to attach it to.
  return {
    lead: action,
    label: title ?? ref ?? "a task",
    ...(title && ref ? { ref } : {}),
    summary: action,
  };
}

interface ToolCallRowProps {
  tool: Extract<ChatTranscriptEvent, { kind: "tool" }>;
  projectId: string;
  taskId?: string;
  /** Prose-carrying tool rows link SHAs and branches like any other body. */
  repoUrl?: string | null;
  defaultBranch?: string | null;
  /** The run frame's name for this row's author, when the row opens with a
   *  sentence for it to lead (`opensWithSentence`). */
  actorName?: string;
}

export function ToolCallRow(props: ToolCallRowProps) {
  const { tool } = props;
  if (tool.uncover) return <UncoverToolCallRow {...props} call={tool.uncover} />;
  if (tool.tool === "post_to_channel") return <ChannelPostAuditRow {...props} />;
  if (tool.tool === "read_channel") return <ChannelReadRow {...props} />;
  if (tool.tool === "get_loop" || tool.tool === "update_loop")
    return <LoopToolCallRow {...props} />;
  return <GenericToolCallRow {...props} />;
}

/**
 * A `post_to_channel` audit journaled before the post itself was recorded on
 * it: only the channel's id survives, so the row names where the post went and
 * nothing more. A post with its text renders as a `channel-post` instead.
 */
function ChannelPostAuditRow({ tool, taskId }: ToolCallRowProps) {
  const args = parsedArgs(tool.args);
  const channelId = typeof args.channel === "string" ? args.channel : undefined;
  const channel = useTaskChannel(taskId, channelId ? { id: channelId } : null);
  return (
    <TranscriptMetaRow
      icon={<Send className="size-3" />}
      lead="posted to"
      label={channel?.label ?? "a channel"}
      tier="outcome"
    />
  );
}

const CHANNEL_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * A `read_channel` call. An attached channel takes its label and link from the
 * viewer's own roster only. A forge item read directly shows the ref the agent
 * passed and opens the page the server resolved it to.
 */
function ChannelReadRow({ tool, taskId }: ToolCallRowProps) {
  const args = parsedArgs(tool.args);
  const source = typeof args.channel === "string" ? args.channel.trim() : "";
  const attached = CHANNEL_ID_RE.test(source);
  const channel = useTaskChannel(taskId, attached ? { id: source.toLowerCase() } : null);
  const label = attached ? channel?.label : source;
  const href = attached ? channel?.url : forgeChannelWebUrl(tool.rowTarget?.url ?? source);
  return (
    <TranscriptMetaRow
      icon="✻"
      label={tool.tool}
      detail={label ? <span className="truncate">{label}</span> : undefined}
      href={href}
      newTab={href !== undefined}
    />
  );
}

/**
 * A loop call, named from the project's loop list. All loop rows share that one
 * query. It never goes stale on its own: a loop change or a socket reconnect
 * invalidates it.
 */
function LoopToolCallRow({ tool, projectId }: ToolCallRowProps) {
  const settings = useSettingsModalOptional();
  const args = parsedArgs(tool.args);
  const loopId = typeof args.loop_id === "string" ? args.loop_id : undefined;
  const loops = trpc.loop.list.useQuery({ projectId }, { staleTime: Infinity });
  const name = loops.data?.find((loop) => loop.id === loopId?.toLowerCase())?.name;
  // The id stands in for a deleted or unreadable loop, not for one still loading.
  const label = name ?? (loops.isPending ? undefined : loopId);
  return (
    <TranscriptMetaRow
      icon="✻"
      label={tool.tool}
      detail={label ? <span className="truncate">{label}</span> : undefined}
      onClick={
        settings
          ? () => {
              settings.openProjectSettings(projectId, "loops");
            }
          : undefined
      }
    />
  );
}

/** What a recorded row target opens: the staged memory the call acted on, or the entity it produced. */
function useRowTargetAction(
  rowTarget: ToolEvent["rowTarget"],
  projectId: string,
): (() => void) | undefined {
  const memCtx = useMemoryLinkContext();
  const uncLink = useUncLink();
  const memory = rowTarget?.memory;
  if (memory && memCtx)
    return () => {
      memCtx.openMemoryLink(memory.seq, { projectId, stageId: memory.stageId });
    };
  const ref = rowTarget?.ref;
  if (ref && uncLink)
    return () => {
      uncLink.openUncRef(ref, { projectId });
    };
  return undefined;
}

/** A public uncover event opens its topic or search in the drawer; a private one stays put. */
function UncoverToolCallRow({
  tool,
  call,
  projectId,
  taskId,
}: ToolCallRowProps & { call: UncoverToolMetadata }) {
  const uncLink = useUncLink();
  const args = call.private ? {} : parsedArgs(tool.args);
  const search = {
    ref: typeof args.ref === "string" ? args.ref : undefined,
    query: typeof args.query === "string" ? args.query : undefined,
  };
  const target = uncoverTranscriptTarget(call, search);
  return (
    <UncoverTranscriptRow
      call={call}
      search={call.op === "search" ? search : undefined}
      onOpen={
        uncLink && target
          ? () => {
              uncLink.open({ ...target, ...(taskId && { taskScope: { projectId, taskId } }) });
            }
          : undefined
      }
    />
  );
}

function GenericToolCallRow({
  tool,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  actorName,
}: ToolCallRowProps) {
  const memCtx = useMemoryLinkContext();
  const uncLink = useUncLink();
  const projectSlug = useProjectSlugs().get(projectId)?.projectSlug;
  const resolveSlug = useRefProjectResolver(projectId);
  const { openCustomLink } = useOpenCustomLink({ projectId, taskId, repoUrl, defaultBranch });
  const entityScope = toolEntityScope(tool, projectId, resolveSlug);
  const entityOnClick = useEntityRowAction({
    projectId,
    taskId,
    entityRef: tool.entityRef,
    scope: entityScope,
  });
  const target = toolTarget(tool, projectSlug);
  const targetHref = target?.href;
  const targetLink = targetHref ? parseCustomLink(targetHref) : null;
  // The server records the argument ref's linked project; the drawer opens
  // there directly. Without it, the ref resolves like any link in prose.
  const targetProjectId = tool.targetProjectId;
  const targetOnClick =
    targetHref && targetLink
      ? targetProjectId && targetLink.kind === "unc" && uncLink
        ? () => {
            uncLink.openUncRef(targetHref, { projectId: targetProjectId });
          }
        : () => {
            openCustomLink(targetLink, { metaKey: false, ctrlKey: false }, targetHref);
          }
      : undefined;
  const hint = toolArgHint(tool.tool, tool.args);
  const isTodoTool = TODO_TOOLS.has(tool.tool);
  // A todo tool row with no `entityRef` is `list_todos` — every other
  // `TODO_TOOLS` member resolves to a specific todo. It keeps its icon and
  // stays inert: a read of the whole list has no single todo to open, and the
  // app carries no list drawer to point it at.
  const isTodoListRow = isTodoTool && tool.entityRef == null;
  const searchAgentId = tool.tool === "memory_search" && memCtx !== null ? tool.agentId : null;
  const opensMemorySearch = searchAgentId !== null;
  const genericOnClick =
    opensMemorySearch && memCtx !== null
      ? () => {
          memCtx.openMemorySearch(
            memorySearchState(tool, searchAgentId, projectId, (slug) => resolveSlug(slug)),
          );
        }
      : undefined;
  const rowTargetOnClick = useRowTargetAction(tool.rowTarget, projectId);
  const settings = useSettingsModalOptional();
  const settingsTab = toolSettingsTab(tool.tool);
  const settingsOnClick =
    settings && settingsTab
      ? () => {
          settings.openProjectSettings(projectId, settingsTab);
        }
      : undefined;
  const onClick =
    rowTargetOnClick ?? entityOnClick ?? targetOnClick ?? genericOnClick ?? settingsOnClick;

  // A memory write is not a tool call the reader should have to decode — it is
  // something an agent remembered, with words of its own. After every hook, so
  // the early return is safe.
  if (isMemoryWriteTool(tool.tool) && tool.entityRef?.kind === "memory") {
    return (
      <MemoryRow
        tool={tool.tool}
        memoryId={tool.entityRef.memoryId}
        projectId={projectId}
        taskId={taskId}
      />
    );
  }

  // A brief the goalie wrote, not a function call to decode. After every hook,
  // like the memory branch above.
  if (isGoalReturnToWorkEvent(tool)) {
    const { findings, taskRef } = goalReturnToWorkArgs(tool.args);
    return (
      <GoalReturnToWorkRow
        findings={findings}
        taskRef={taskRef ?? target?.label}
        onOpenTask={entityOnClick ?? targetOnClick}
        actorName={actorName}
        projectId={projectId}
        taskId={taskId}
        repoUrl={repoUrl}
        defaultBranch={defaultBranch}
      />
    );
  }

  const taskLifecycle = taskLifecyclePresentation(tool, projectSlug);
  const icon =
    (taskLifecycle ? <ListChecks className="size-3" /> : toolEntityIcon(tool.entityRef)) ??
    TOOL_ICON_BY_NAME[tool.tool] ??
    (isTodoListRow ? (
      <ListTodo className="size-3" />
    ) : opensMemorySearch ? (
      <Search className="size-3" />
    ) : (
      "✻"
    ));
  const detail =
    target || hint || tool.rowTarget?.name || tool.entityRef?.kind === "memory" ? (
      <span className="flex min-w-0 items-center gap-1.5">
        {target ? <TargetDetail target={target} /> : null}
        {hint ? <span className="truncate">{hint}</span> : null}
        <EntityHint
          entityRef={tool.entityRef}
          projectId={"projectId" in entityScope ? entityScope.projectId : undefined}
        />
        {tool.rowTarget?.memory ? (
          <MemoryHint seq={tool.rowTarget.memory.seq} description={tool.rowTarget.name} />
        ) : tool.rowTarget?.name ? (
          <span className="truncate">{tool.rowTarget.name}</span>
        ) : null}
      </span>
    ) : undefined;

  const phrase = TOOL_PHRASES[tool.tool];
  if (phrase) {
    return (
      <TranscriptMetaRow
        icon={icon}
        // With a name to show, the act leads quietly and the name is the label.
        // Without one — `submit_plan` takes no title — the act IS the label,
        // rather than leaving a lead with nothing after it.
        lead={hint ? phrase : undefined}
        label={hint ?? phrase}
        detail={target ? <TargetDetail target={target} /> : undefined}
        tier="outcome"
        onClick={onClick}
      />
    );
  }

  return (
    <TranscriptMetaRow
      icon={icon}
      lead={taskLifecycle?.lead}
      label={taskLifecycle?.label ?? tool.tool}
      detail={
        taskLifecycle ? (
          taskLifecycle.ref ? (
            // An identifier, so mono one step under the row's 13px sans
            // so it does not read as part of the title.
            <span className="font-mono text-12">· {taskLifecycle.ref}</span>
          ) : undefined
        ) : (
          detail
        )
      }
      tier={taskLifecycle ? "outcome" : "activity"}
      onClick={onClick}
    />
  );
}
