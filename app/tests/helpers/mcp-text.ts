import type { JsonObject, JsonValue } from "@/lib/json-value";

/** Decode the public text grammar for behavioral tests; the wire body is never JSON. */
export function readCoordinationText(text: string): JsonObject {
  if (text.startsWith("error: ")) return { error: text.slice(7) };
  if (text === "ok") return { ok: true };
  if (text.startsWith("ok\tunc://")) return { ok: true, id: text.slice(3) };
  if (/^#\d+/u.test(text)) {
    const first = text.split("\n")[0] ?? "";
    return {
      id: Number(/^#(\d+)/u.exec(first)?.[1]),
      ...(first.includes("\tqueued") ? { queued: true } : {}),
      ...(text.includes("\nnote:\n")
        ? { note: text.split("\nnote:\n").slice(1).join("\nnote:\n") }
        : {}),
    };
  }
  if (/^unc:\/\/[^\s]+\/result\//u.test(text)) {
    const first = (text.split("\n")[0] ?? "").split("\t");
    const attempt = /^attempt (\d+) \(([^)]+)\)$/u.exec(first[1] ?? "");
    return {
      resultRef: first[0] ?? "",
      attemptNumber: Number(attempt?.[1]),
      attemptRef: attempt?.[2] ?? "",
      resultState: /^result: (.+)$/mu.exec(text)?.[1] ?? first[2] ?? "",
      attemptState: first[2] ?? "",
      review: /^review: (.+)$/mu.exec(text)?.[1] ?? "",
      publication: { state: /^publication: ([^\t\n]+)/mu.exec(text)?.[1] ?? "" },
      validation: {},
      supportingItemCount: Number(/^(\d+) supporting items$/mu.exec(text)?.[1] ?? 0),
      items: text
        .split("\n")
        .filter((l) =>
          /^unc:\/\/.*\t(?:branch|code|document(?:_proposal|_revision)?|memory|artifact|provider_observation)\t/u.test(
            l,
          ),
        )
        .map((l) => {
          const [ref, type, title, source] = l.split("\t");
          return {
            ref: ref ?? "",
            type: type ?? "",
            title: title ?? "",
            ...(source?.startsWith("source ") ? { source: source.slice(7) } : {}),
          };
        }),
    };
  }
  if (/^(?:proposal )?unc:\/\//u.test(text) && !text.includes("\n")) {
    const ref = text.replace(/^proposal /u, "").split("\t")[0] ?? "";
    return ref.includes("/document/") ? { result_ref: ref } : { id: ref };
  }
  if (text.startsWith("validation "))
    return { validationId: /^validation (\S+) complete/u.exec(text)?.[1] ?? "" };
  const result: JsonObject = text.startsWith("ok\n") ? { ok: true } : {};
  for (const line of text.split("\n")) {
    const match = /^([^:]+): (.*)$/u.exec(line);
    if (match) result[match[1] ?? ""] = match[2] ?? "";
  }
  return result;
}

export function readTaskText(text: string) {
  return {
    tasks: text
      .split("\n")
      .filter((line) => line.startsWith("unc://"))
      .map((line) => {
        const [id, status, slug, title, ...flags] = line.split("\t");
        return {
          id: id ?? "",
          status: status ?? "",
          slug: slug ?? "",
          title: title ?? "",
          ...(flags.includes("has brief") ? { has_brief: true } : {}),
          ...(flags.some((f) => f.endsWith(" task"))
            ? { kind: flags.find((f) => f.endsWith(" task"))?.slice(0, -5) ?? "" }
            : {}),
          ...(flags.some((f) => f.startsWith("goal "))
            ? { expected_goal_task_id: flags.find((f) => f.startsWith("goal "))?.slice(5) ?? "" }
            : {}),
        };
      }),
    ...paging(text),
  };
}
function paging(text: string): { has_more: boolean; next_offset?: number } {
  const next = /^more: next offset (\d+)$/mu.exec(text)?.[1];
  return {
    has_more: next !== undefined,
    ...(next !== undefined ? { next_offset: Number(next) } : {}),
  };
}
export function readWorkflowText(text: string) {
  return {
    workflows:
      text === "none"
        ? []
        : text.split("\n").map((line) => {
            const header = /^(.+?)(?:\[([^\]]+)\])?: (.*)$/u.exec(line.split("\t")[0] ?? "");
            if (!header) throw new Error(`Invalid workflow row: ${line}`);
            const entries = (header[3] ?? "").split(", ");
            const tags = (header[2] ?? "").split(", ");
            return {
              name: header[1] ?? "",
              description: line.split("\t").slice(1).join("\t"),
              coordinator_role: entries[0]?.replace(/ \(coordinator\)$/u, "") ?? "",
              worker_roles: entries
                .slice(1)
                .map((r) => r.replace(/ \((?:default )?validator\)$/u, "")),
              default_validator_role:
                entries
                  .find((r) => r.endsWith(" (default validator)"))
                  ?.replace(/ \(default validator\)$/u, "") ?? null,
              is_goal_workflow: tags.includes("goal"),
              is_collab_workflow: tags.includes("collab"),
              deleted: tags.includes("deleted"),
            };
          }),
  };
}
export function readTodoText(text: string): JsonObject {
  const result: JsonObject = { ...paging(text) };
  let section = text.startsWith("yours:") ? "yours" : "todos";
  result[section] = [];
  if (section === "yours") result.others = [];
  for (const line of text.split("\n")) {
    if (line === "yours:" || line === "others:") {
      section = line.slice(0, -1);
      continue;
    }
    if (!line.startsWith("#")) continue;
    const [id, kind, state, ...flags] = line.split("\t");
    const fields: JsonObject = {
      id: Number(id?.slice(1)),
      kind: kind ?? "",
      completed: state === "done",
    };
    for (const flag of flags) {
      if (flag.startsWith("@")) fields.agent_id = flag.slice(1);
      if (flag.startsWith("parent #")) fields.parent_id = Number(flag.slice(8));
      if (flag.startsWith("commit ")) fields.commit_sha = flag.slice(7);
    }
    const rows: JsonValue = result[section] ?? [];
    if (Array.isArray(rows)) rows.push(fields);
    result[section] = rows;
  }
  return result;
}

/** Extract only the explicitly enumerated post IDs; malformed counts must fail a scenario. */
export function readPostedIds(text: string): string[] {
  const match = /^queued (\d+) posts?: (.*)$/u.exec(text);
  if (!match) throw new Error(`Invalid post confirmation: ${text}`);
  const ids = match[2] ? match[2].split(", ") : [];
  if (ids.length !== Number(match[1]) || ids.some((id) => !/^\S+$/u.test(id)))
    throw new Error(`Invalid post IDs: ${text}`);
  return ids;
}
