import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import { renderGeneric, row } from "./generic";
import type { ToolRenderer, ToolRenderers } from "./types";

function object(value: JsonValue | undefined): JsonObject {
  return value !== undefined && isJsonObject(value) ? value : {};
}
function text(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}
function label(value: JsonValue | undefined): string {
  return typeof value === "number" || typeof value === "string" ? String(value) : "";
}
function objects(value: JsonValue | undefined): JsonObject[] {
  return Array.isArray(value) ? value.filter(isJsonObject) : [];
}
function strings(value: JsonValue | undefined): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}
function more(data: JsonObject): string[] {
  return data.has_more === true && typeof data.next_offset === "number"
    ? [`more: next offset ${String(data.next_offset)}`]
    : [];
}
function list(lines: string[]): string {
  return lines.join("\n") || "none";
}
const id: ToolRenderer = (data) => text(object(data).id) ?? renderGeneric(data);
const todo: ToolRenderer = (data) => {
  const d = object(data);
  return [
    row(`#${label(d.id)}`, d.queued === true ? "queued" : undefined),
    ...(d.warning ? [`warning: ${text(d.warning) ?? ""}`] : []),
  ].join("\n");
};
function todoRow(t: JsonObject): string {
  return row(
    `#${label(t.id)}`,
    text(t.kind),
    t.completed === true ? "done" : "open",
    t.agent_id ? `@${text(t.agent_id) ?? ""}` : undefined,
    t.parent_id != null ? `parent #${label(t.parent_id)}` : undefined,
    t.commit_sha ? `commit ${text(t.commit_sha) ?? ""}` : undefined,
  );
}
const spawn: ToolRenderer = (data) => {
  const d = object(data);
  return list([
    ...objects(d.workers ?? d.forks).map((w) =>
      row(
        text(w.agent_id),
        w.status === "failed"
          ? `failed: ${text(w.error) ?? "unknown error"}`
          : w.status === "waiting"
            ? `waiting: ${text(w.message) ?? text(w.error) ?? "waiting for a free agent slot"}`
            : "spawned",
      ),
    ),
    ...(d.source_assignment_error
      ? [`source assignment failed: ${text(d.source_assignment_error) ?? ""}`]
      : []),
  ]);
};

/** Shared manager/coordinator tools keep one shape-aware text renderer. */
export const coordinationRenderers: ToolRenderers = {
  list_agents: (data) =>
    list(
      objects(object(data).agents).map((a) => {
        const role = text(a.role) ?? "";
        const slug = role
          .toLowerCase()
          .replace(/[^a-z0-9]+/gu, "_")
          .replace(/^_|_$/gu, "");
        const wire = text(a.agent_id) ?? "";
        const suffix = wire.startsWith(`${slug}_`) ? wire.slice(slug.length + 1) : "";
        const derivable = wire === slug || /^\d+$/u.test(suffix);
        return row(
          derivable ? wire : `${wire} (${slug})`,
          text(a.state),
          a.context_pct != null ? `context ${label(a.context_pct)}%` : undefined,
          typeof a.compactions === "number" && a.compactions > 0
            ? `${String(a.compactions)} ${a.compactions === 1 ? "compaction" : "compactions"}`
            : undefined,
        );
      }),
    ),
  get_agent: (data) => {
    const d = object(data);
    return renderGeneric({
      agent: d.agent_id ?? null,
      role: d.role ?? null,
      state: d.state ?? null,
      worktree: text(d.worktree_path) === "" ? null : (d.worktree_path ?? null),
      branch: text(d.branch_name) === "" ? null : (d.branch_name ?? null),
      context: d.context_pct != null ? `${label(d.context_pct)}%` : null,
      compactions: d.compactions ?? null,
    });
  },
  add_worker: spawn,
  fork_agent: spawn,
  stop_agent: (data, _session, presentation) => {
    const d = object(data);
    const agent = text(presentation?.agent) ?? "worker";
    return [
      d.stopped === false
        ? `retired ${agent}; process stop not accepted`
        : d.retired === true
          ? `retired ${agent} (it had no process)`
          : `stopped ${agent}`,
      ...(d.warning ? [`warning: ${text(d.warning) ?? ""}`] : []),
    ].join("\n");
  },
  list_todos: (data) => {
    const d = object(data);
    if (Array.isArray(d.todos)) return list([...objects(d.todos).map(todoRow), ...more(d)]);
    const yours = objects(d.yours).map(todoRow),
      others = objects(d.others).map(todoRow);
    if (!yours.length && !others.length) return list(["none", ...more(d)]);
    return ["yours:", list(yours), "others:", list(others), ...more(d)].join("\n");
  },
  list_workflows: (data, _session, presentation) => {
    const workflowRows = objects(presentation?.workflowRows);
    return list(
      objects(object(data).workflows).map((w, index) => {
        const hints = workflowRows[index];
        const tags = [
          w.is_collab_workflow === true ? "collab" : null,
          w.is_goal_workflow === true ? "goal" : null,
          w.delegation_style === "fan_out" ? "fan-out" : null,
          w.deleted === true ? "deleted" : null,
        ].filter(Boolean);
        const name = text(w.name) ?? "";
        const roles = [
          `${text(w.coordinator_role) ?? ""} (coordinator)`,
          ...(hints
            ? objects(hints.workerMemberships).map((role) => {
                const label = text(role.name) ?? "";
                if (role.isDefaultValidator === true) return `${label} (default validator)`;
                if (role.isValidator === true) return `${label} (validator)`;
                return label;
              })
            : strings(w.worker_roles)),
        ];
        return row(
          `${name}${tags.length ? `[${tags.join(", ")}]` : ""}: ${roles.join(", ")}`,
          text(w.description ?? hints?.description),
        );
      }),
    );
  },
  list_tasks: (data) => {
    const d = object(data);
    const notice = text(d.untrusted_notice);
    return list([
      ...(notice && objects(d.tasks).length ? [notice] : []),
      ...objects(d.tasks).map((t) =>
        row(
          text(t.id),
          text(t.status),
          text(t.slug),
          text(t.title),
          t.has_brief === true ? "has brief" : undefined,
          t.expected_goal_task_id ? `goal ${text(t.expected_goal_task_id) ?? ""}` : undefined,
          t.kind ? `${text(t.kind) ?? ""} task` : undefined,
          t.deleted === true ? "deleted" : undefined,
        ),
      ),
      ...more(d),
    ]);
  },
  get_project: (data) => {
    const d = object(data);
    return renderGeneric({
      project: d.slug ?? null,
      repo: d.repo_url ?? null,
      "default branch": d.default_branch ?? null,
      provider: d.git_provider ?? null,
      "execution project": d.execution_project ?? null,
      "read only": d.read_only ?? null,
      description: d.description ?? null,
    });
  },
  create_task: id,
  create_child: id,
  submit_plan: id,
  fill_task_details: (data) => `ok\n${renderGeneric({ title: object(data).title ?? null })}`.trim(),
  create_todo: todo,
  assign: todo,
  ask_agent: todo,
  raise_blocker: todo,
  answer_question: (data) =>
    object(data).sourceUnavailable === true
      ? "ok\nthe asker is no longer available; the answer was stored"
      : "ok",
  ask_user: (data) => {
    const d = object(data);
    return [`#${label(d.id)}`, ...(d.note ? [`note:\n${text(d.note) ?? ""}`] : [])].join("\n");
  },
  list_linked_dev_targets: (data) =>
    list(
      objects(data).map((d) =>
        row(
          text(d.projectId),
          text(d.slug),
          d.current === true ? "current" : "linked",
          d.hasRepo === true ? "repo" : "no repo",
          text(d.defaultBranch),
          `workflows: ${
            objects(d.workflows)
              .map((w) => `${text(w.name) ?? ""} (${text(w.id) ?? ""})`)
              .join(", ") || "none"
          }`,
        ),
      ),
    ),
  request_validation: (data) => {
    const d = object(data);
    return [
      `round ${label(d.round_id)}`,
      ...objects(d.validations).map((v) =>
        row(
          text(v.ref),
          v.validator && v.validator !== v.role
            ? `${text(v.role) ?? ""} (${text(v.validator) ?? ""})`
            : text(v.role),
          text(v.status),
        ),
      ),
    ].join("\n");
  },
  submit_result: (data) => {
    const d = object(data),
      publication = object(d.publication),
      designation = object(publication.designation),
      validation = object(d.validation);
    return [
      row(
        text(d.resultRef),
        `attempt ${label(d.attemptNumber)} (${text(d.attemptRef) ?? ""})`,
        text(d.attemptState),
      ),
      ...(d.resultState !== d.attemptState ? [`result: ${text(d.resultState) ?? ""}`] : []),
      `review: ${text(d.review) ?? ""}`,
      row(
        `publication: ${text(publication.state) ?? ""}`,
        designation.pullRequestNumber != null
          ? `PR #${label(designation.pullRequestNumber)}`
          : undefined,
        designation.headBranch
          ? `${text(designation.headBranch) ?? ""} → ${text(designation.baseBranch) ?? ""}`
          : undefined,
        designation.submittedHeadSha
          ? `head ${text(designation.submittedHeadSha) ?? ""}`
          : undefined,
      ),
      ...(publication.failure
        ? [
            `publication failure: ${text(publication.failure) ?? renderGeneric(publication.failure)}`,
          ]
        : []),
      ...(publication.retryable === true ? ["publication retryable"] : []),
      row(
        `validation: ${validation.required === true ? "required" : "not required"}`,
        validation.hidden === true ? "hidden" : undefined,
        text(validation.status),
        ...strings(validation.validationRefs),
      ),
      ...(validation.planStatus ? [`plan validation: ${text(validation.planStatus) ?? ""}`] : []),
      "items:",
      list(
        objects(d.items).map((item) =>
          row(
            text(item.ref),
            text(item.type),
            text(item.title),
            item.source ? `source ${text(item.source) ?? ""}` : undefined,
          ),
        ),
      ),
      ...(typeof d.supportingItemCount === "number" && d.supportingItemCount > 0
        ? [`${String(d.supportingItemCount)} supporting items`]
        : []),
    ].join("\n");
  },
  finding_decision: (data) => {
    const d = object(data);
    return d.ref
      ? [
          row(text(d.ref), text(d.decision)),
          ...(d.guidance ? [`guidance:\n${text(d.guidance) ?? ""}`] : []),
          ...(d.next ? [`next: ${text(d.next) ?? ""}`] : []),
        ].join("\n")
      : renderGeneric(data);
  },
  request_changes: (data) => {
    const d = object(data);
    return [
      row("ok", d.queued === true ? "queued" : undefined),
      ...(d.dropped ? [`dropped: ${text(d.dropped) ?? ""}`] : []),
    ].join("\n");
  },
  set_task_progress: (data) => {
    const d = object(data);
    return [
      `progress: ${label(d.progress_pct)}%`,
      d.reached === true ? "reached" : "not reached",
      ...(d.next ? [`next: ${text(d.next) ?? ""}`] : []),
    ].join("\n");
  },
  report_finding: (data) => text(object(data).ref) ?? renderGeneric(data),
  update_finding: (data) => {
    const d = object(data);
    return row(
      text(d.ref),
      text(d.outcome),
      d.successor_ref ? `superseded by ${text(d.successor_ref) ?? ""}` : undefined,
    );
  },
  complete_validation: (data) => {
    const d = object(data);
    return row(
      `validation ${label(d.validationId)} complete`,
      `round ${label(d.roundId)}`,
      d.settled === true ? "settled" : "pending",
    );
  },
};
