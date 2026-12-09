import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import { forgeReadHeader } from "@/server/integrations/forge/item-read-projection";
import { markdownFence } from "@/lib/markdown-fence";
import { renderGeneric, row } from "./generic";
import type { ToolRenderers } from "./types";
import type { LoopOptionsData, LoopSummaryData, LoopWriteData } from "../tools/loops";

function objects(data: JsonValue, key: string): JsonObject[] {
  if (!isJsonObject(data)) return [];
  const values = data[key];
  return Array.isArray(values) ? values.filter(isJsonObject) : [];
}
function text(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}
function agentLabel(value: JsonValue | undefined): string {
  if (value === undefined || !isJsonObject(value)) return "";
  const { type, model, effort, ...extra } = value;
  const parts = [text(type), text(model), effort ? `effort ${text(effort) ?? ""}` : undefined];
  for (const [key, setting] of Object.entries(extra)) {
    if (setting !== null) parts.push(`${key} ${renderGeneric(setting).replace(/\n/gu, ", ")}`);
  }
  return parts.filter(Boolean).join(" ");
}

/** One labelled block per rule; see `list_prompt_rules`. */
function renderPromptRules(data: JsonValue): string {
  const rules = objects(data, "rules");
  if (!rules.length) return "none";
  return rules
    .map((rule) => {
      const content = text(rule.content) ?? "";
      const fence = markdownFence(content);
      const audiences = Array.isArray(rule.audiences)
        ? rule.audiences.filter((audience) => typeof audience === "string").join(", ")
        : "all agents";
      const name = (text(rule.name) ?? "").replace(/[\r\n]+/gu, " ");
      const modelMatch = text(rule.model_match) ?? "";
      return [
        `## ${typeof rule.order === "number" ? String(rule.order) : ""}. ${name}`,
        `id: ${text(rule.id) ?? ""}`,
        `status: ${rule.enabled === true ? "enabled" : "disabled"}`,
        `applies to: ${audiences}`,
        `models: ${modelMatch === "" ? "all" : modelMatch}`,
        `${fence}markdown`,
        content,
        fence,
      ].join("\n");
    })
    .join("\n\n");
}

const indented = (lines: readonly string[], indent = "  ") =>
  lines.map((line) => `${indent}${line}`);

function num(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" ? value : undefined;
}

const kiloTokens = (tokens: number | undefined) => `${String(Math.round((tokens ?? 0) / 1000))}k`;
const compactionOverrideLabel = (match: string | undefined) =>
  match === undefined || match === "" ? "all models" : match;

/** Session policy lines, then compaction overrides; see `get_model_policy`. */
function renderModelPolicy(data: JsonValue): string {
  if (!isJsonObject(data)) return renderGeneric(data);
  const defaults = `${kiloTokens(num(data.default_auto_compact_tokens))} tokens, ${String(num(data.default_max_compactions) ?? "")} compactions`;
  const overrides = objects(data, "overrides").map((override) =>
    row(
      compactionOverrideLabel(text(override.model_match)),
      `${kiloTokens(num(override.auto_compact_tokens))} tokens`,
      `${String(num(override.max_compactions) ?? "")} compactions`,
      override.enabled === true ? "enabled" : "disabled",
    ),
  );
  return [
    `auto-resume after quota reset: ${data.auto_resume_on_quota === true ? "on" : "off"}`,
    `validator context limit: ${String(num(data.validator_context_limit) ?? "")} todos`,
    ...(overrides.length
      ? [`compaction overrides (default ${defaults}):`, ...overrides]
      : [`compaction overrides: none (every model uses ${defaults})`]),
  ].join("\n");
}

function renderLoopOptions(data: LoopOptionsData): string {
  const lines = ["triggers (trigger.provider, trigger.eventTypes):"];
  lines.push(
    ...indented(
      data.triggers.map((trigger) => row(trigger.provider, trigger.type, trigger.flags.join(", "))),
    ),
  );
  if (data.filters.length) {
    lines.push("trigger.filter fields:");
    for (const filter of data.filters)
      lines.push(`  ${filter.event}:`, ...indented(filter.fields, "    "));
  }
  lines.push("trigger.authorityConfig fields:");
  for (const config of data.authorityConfigs)
    lines.push(
      `  ${config.kind} (${config.events.join(", ")}):`,
      ...indented(config.fields.length ? config.fields : ["no fields: use {}"], "    "),
    );
  lines.push("connections (trigger.authorityConfig):");
  lines.push(
    ...indented(
      data.connections.length
        ? data.connections.map((connection) =>
            connection.authorityConfig === null
              ? row(
                  connection.kind,
                  `none connected (ask the user to connect ${connection.provider})`,
                )
              : [
                  row(connection.kind, connection.label ?? ""),
                  JSON.stringify(connection.authorityConfig),
                  ...connection.unavailable.map((entry) => row(entry)),
                ]
                  .filter(Boolean)
                  .join("\t"),
          )
        : ["none"],
    ),
  );
  lines.push("channel destinations (config.channels):");
  lines.push(
    ...indented(
      data.destinations.length
        ? data.destinations.map(
            (destination) => `${row(destination.label)}\t${JSON.stringify(destination.entry)}`,
          )
        : ["none"],
    ),
  );
  lines.push("runtimes (runtime):");
  lines.push(
    ...indented(
      data.runtimes.length
        ? data.runtimes.map((runtime) => row(runtime.name, runtime.status))
        : ["none"],
    ),
  );
  lines.push("labels (label):", `  ${data.labels.length ? data.labels.join(", ") : "none"}`);
  lines.push(
    "members (runAs):",
    `  ${data.members
      .map(
        (member) =>
          `${member.handle}${member.default ? " (default runAs)" : ""}${member.eligible ? "" : " (not eligible for runAs)"}`,
      )
      .join(", ")}`,
  );
  lines.push(
    "Resolved destination fields (task.…): follow_up conditions and config.messages, config.channelReplies, create config.followups.repeats.message and replies.message only. Not available for create conditions, new-task setup, or dedupe/identity templates.",
    "  Task snapshot is taken before applying the event. Unavailable values match exists:false and render empty. Task placeholders alone do not satisfy message content requirements.",
    ...indented(data.taskFields ?? []),
  );
  for (const type of data.provider ?? []) {
    lines.push(`${type.event} fields ({event.…} / {payload.…}, trigger.conditions[].path):`);
    lines.push(...indented(type.fields.length ? type.fields : ["none"]));
    if (type.followUpFields.length)
      lines.push(`${type.event} follow-up fields ({payload.…}):`, ...indented(type.followUpFields));
    if (type.example !== null)
      lines.push(`${type.event} example event: ${JSON.stringify(type.example)}`);
  }
  return lines.join("\n");
}

/** `get_loop` text; the definition is a file path (runtime) or inline JSON (client MCP). */
export function renderGetLoop(data: LoopSummaryData): string {
  const lines = [
    row(
      `loop ${data.loop_id}`,
      data.name,
      data.enabled ? "enabled" : "disabled",
      `revision ${String(data.revision)}`,
    ),
  ];
  if (data.invalid) lines.push(`invalid: ${data.invalid}`);
  lines.push(`trigger: ${data.trigger}`);
  lines.push(`${data.action === "follow_up" ? "follows up" : "creates"}: ${data.action_summary}`);
  if (data.seeded_by)
    lines.push(
      `deletable: no, seeded by the ${data.seeded_by} integration; it can be disabled but not deleted`,
    );
  if (data.definition_path) lines.push(`definition_path: ${data.definition_path}`);
  else if (data.definition) lines.push("definition:", JSON.stringify(data.definition, null, 2));
  return lines.join("\n");
}

function renderLoopWrite(verb: "created" | "published", data: LoopWriteData): string {
  const state = data.enabled
    ? verb === "published"
      ? "enabled: changes are live"
      : "enabled"
    : verb === "created"
      ? "disabled (the user enables it in Settings → Loops)"
      : "disabled";
  const lines = [`${verb} ${data.loop_id} revision ${String(data.revision)}, ${state}`];
  if (data.invalid) lines.push(`invalid: ${data.invalid}`);
  if (data.secret_issued)
    lines.push(
      "webhook secret issued; it is not shown here. The user views it by rotating credentials in Settings → Loops.",
    );
  return lines.join("\n");
}

function loopOptionsData(data: JsonValue): LoopOptionsData | null {
  return isJsonObject(data) && Array.isArray(data.triggers) ? (data as LoopOptionsData) : null;
}
function loopSummaryData(data: JsonValue): LoopSummaryData | null {
  return isJsonObject(data) && typeof data.loop_id === "string" ? (data as LoopSummaryData) : null;
}
function loopWriteData(data: JsonValue): LoopWriteData | null {
  return isJsonObject(data) && typeof data.loop_id === "string" ? (data as LoopWriteData) : null;
}

/** Manager-only and channel tools. Shared manager/coordinator names belong to coordination. */
export const coreRenderers: ToolRenderers = {
  list_loop_options: (data) => {
    const options = loopOptionsData(data);
    return options ? renderLoopOptions(options) : renderGeneric(data);
  },
  list_loops: (data) => {
    const loops = objects(data, "loops");
    if (!loops.length) return "none";
    return loops
      .map((loop) =>
        row(
          text(loop.loop_id),
          text(loop.name),
          loop.action === "follow_up" ? "follows up" : "creates tasks",
          text(loop.trigger),
          loop.enabled === true ? "enabled" : "disabled",
          typeof loop.priority === "number" ? `priority ${loop.priority}` : undefined,
          typeof loop.invalid === "string" ? `invalid: ${loop.invalid}` : undefined,
        ),
      )
      .join("\n");
  },
  get_loop: (data) => {
    const summary = loopSummaryData(data);
    return summary ? renderGetLoop(summary) : renderGeneric(data);
  },
  create_loop: (data) => {
    const written = loopWriteData(data);
    return written ? renderLoopWrite("created", written) : renderGeneric(data);
  },
  update_loop: (data) => {
    const written = loopWriteData(data);
    return written ? renderLoopWrite("published", written) : renderGeneric(data);
  },
  get_models: (data) => {
    const models = objects(data, "entries");
    const header = isJsonObject(data) ? `${text(data.agent_type) ?? "models"}:` : "models:";
    return [
      header,
      ...(models.length
        ? models.map((model) =>
            row(
              text(model.id),
              text(model.label),
              model.family ? `family ${text(model.family) ?? ""}` : undefined,
              model.resolvesTo ? `→ ${text(model.resolvesTo) ?? ""}` : undefined,
            ),
          )
        : ["none"]),
    ].join("\n");
  },
  list_prompt_rules: renderPromptRules,
  create_prompt_rule: (data) =>
    isJsonObject(data)
      ? [
          `created rule ${typeof data.order === "number" ? String(data.order) : ""}. ${(text(data.name) ?? "").replace(/[\r\n]+/gu, " ")}`,
          `id: ${text(data.id) ?? ""}`,
        ].join("\n")
      : renderGeneric(data),
  get_model_policy: renderModelPolicy,
  create_model_compaction: (data) =>
    isJsonObject(data)
      ? `created compaction override ${compactionOverrideLabel(text(data.model_match))}`
      : renderGeneric(data),
  list_task_labels: (data) =>
    objects(data, "labels")
      .map((label) => row(text(label.name), text(label.description)))
      .join("\n") || "none",
  create_task_label: (data) => (isJsonObject(data) ? (text(data.name) ?? "") : renderGeneric(data)),
  delete_task_label: (data) => {
    if (!isJsonObject(data)) return renderGeneric(data);
    const count = typeof data.unlabeled_tasks === "number" ? data.unlabeled_tasks : 0;
    return count > 0 ? `ok\nunlabeled ${String(count)} ${count === 1 ? "task" : "tasks"}` : "ok";
  },
  list_roles: (data) =>
    objects(data, "roles")
      .map((role) =>
        row(
          text(role.name),
          agentLabel(role.agent),
          role.is_validator === true ? "validator" : undefined,
          role.scope_project ? `project ${text(role.scope_project) ?? ""}` : undefined,
          role.deleted === true ? "deleted" : undefined,
          text(role.description),
        ),
      )
      .join("\n") || "none",
  create_role: (data) => {
    if (!isJsonObject(data)) return renderGeneric(data);
    return renderGeneric({
      role: data.name ?? null,
      description: data.description ?? null,
      agent: agentLabel(data.agent),
      scope_project: data.scope_project ?? null,
    });
  },
  create_workflow: (data) => (isJsonObject(data) ? (text(data.name) ?? "") : renderGeneric(data)),
  create_memory_kind: (data) =>
    isJsonObject(data) ? (text(data.name) ?? "") : renderGeneric(data),
  restore_task: (data) => (isJsonObject(data) ? row("ok", text(data.id)) : renderGeneric(data)),
  list_channels: (data) => {
    if (isJsonObject(data) && data.source === "forge")
      return [
        row(
          "source forge",
          `kind ${text(data.kind) ?? "all"}`,
          `state ${text(data.state) ?? "open"}`,
        ),
        data.unavailableKind === "issue"
          ? "issues unavailable"
          : data.unavailableKind === "pr"
            ? "pull/merge requests unavailable"
            : undefined,
        text(data.text),
        typeof data.nextCursor === "string" ? `next cursor ${data.nextCursor}` : undefined,
      ]
        .filter(Boolean)
        .join("\n");
    return (
      objects(data, "channels")
        .map((channel) =>
          row(
            text(channel.id),
            text(channel.provider),
            text(channel.label),
            channel.postable === false ? "read-only" : undefined,
            channel.privacy === "private" ? "private" : undefined,
            channel.privacy === "private" && text(channel.ownerName)
              ? `owner ${text(channel.ownerName) ?? ""}`
              : undefined,
            channel.side === true ? "side" : undefined,
            channel.result === true ? "gets Result" : undefined,
          ),
        )
        .join("\n") || "none"
    );
  },
  post_to_channel: (data) => {
    const ids =
      isJsonObject(data) && Array.isArray(data.opIds)
        ? data.opIds.filter((id): id is string => typeof id === "string")
        : [];
    return `queued ${String(ids.length)} ${ids.length === 1 ? "post" : "posts"}: ${ids.join(", ")}`;
  },
  set_progress: () => "progress status set",
  read_channel: (data) => {
    if (!isJsonObject(data)) return renderGeneric(data);
    if (
      data.source === "forge" &&
      typeof data.ref === "string" &&
      typeof data.url === "string" &&
      typeof data.text === "string"
    )
      return `${forgeReadHeader({
        channelId: text(data.channelId),
        ref: data.ref,
        url: data.url,
        truncated: data.truncated === true,
      })}\n${data.text}`;
    const header = row(
      text(data.channelId),
      data.truncated === true ? "(older messages truncated)" : undefined,
    );
    if (typeof data.text === "string") return `${header}\n${data.text}`;
    return [
      header,
      ...(typeof data.untrusted_notice === "string" ? [data.untrusted_notice] : []),
      ...objects(data, "messages").map((message) =>
        // Channel text is already trust-labelled by the provider; preserve its body and fences.
        [
          row(
            message.ts ? `[${text(message.ts) ?? ""}]` : undefined,
            text(message.providerUserId),
            text(message.trust),
          ) + ":",
          text(message.text) ?? "",
        ].join(" "),
      ),
    ].join("\n");
  },
  list_participants: (data) => {
    if (!isJsonObject(data)) return renderGeneric(data);
    return [
      row(text(data.channelId), data.truncated === true ? "(participants truncated)" : undefined),
      ...objects(data, "participants").map((person) =>
        row(
          text(person.providerUserId),
          text(person.wire) ?? text(person.userId),
          person.trust === "third_party" ? "third party" : text(person.trust),
        ),
      ),
    ].join("\n");
  },
};
