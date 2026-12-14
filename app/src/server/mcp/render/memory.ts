import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import { renderGeneric, row } from "./generic";
import type { ToolRenderer, ToolRenderers } from "./types";

function objects(value: JsonValue | undefined): JsonObject[] {
  return Array.isArray(value) ? value.filter(isJsonObject) : [];
}

function field(value: JsonValue | undefined): string | number | undefined {
  return typeof value === "string" || typeof value === "number" ? value : undefined;
}

const renderWrite: ToolRenderer = (data) => {
  if (!isJsonObject(data)) return renderGeneric(data);
  const lines = [row(field(data.id)) || "ok"];
  if (Array.isArray(data.warnings)) {
    for (const warning of data.warnings) lines.push(`warning: ${row(field(warning))}`);
  }
  for (const suggestion of objects(data.suggestions)) {
    lines.push(`possible link: ${row(field(suggestion.id))} — ${row(field(suggestion.region))}`);
  }
  return lines.join("\n");
};

export const memoryRenderers: ToolRenderers = {
  memory_search: (data) => {
    if (!isJsonObject(data)) return renderGeneric(data);
    const lines: string[] = [];
    for (const memory of objects(data.memories)) {
      lines.push(
        row(
          field(memory.ref) ?? field(memory.id),
          `[${field(memory.kind) ?? ""}]`,
          field(memory.description),
        ),
      );
      const snippet = row(field(memory.matchedChunk)).trim();
      if (snippet) lines.push(`      ↳ matched: ${snippet}`);
    }
    return lines.join("\n") || "none";
  },
  save_memory: renderWrite,
  update_memory: renderWrite,
  patch_memory: renderWrite,
  delete_memory: renderWrite,
  list_memory_kinds: (data) =>
    isJsonObject(data)
      ? objects(data.kinds)
          .map((kind) => row(field(kind.project), field(kind.name), field(kind.description)))
          .join("\n") || "none"
      : renderGeneric(data),
  list_memory_projects: (data) =>
    isJsonObject(data)
      ? objects(data.projects)
          .map((project) =>
            row(
              field(project.slug),
              project.host === true ? "host" : "linked",
              `memory ${field(project.memory) ?? "off"}`,
            ),
          )
          .join("\n") || "none"
      : renderGeneric(data),
  repair_memory_conflict: (data) => {
    if (!isJsonObject(data)) return renderGeneric(data);
    if (Array.isArray(data.heads)) {
      return (
        objects(data.heads)
          .map((head) => row(field(head.seq), `version ${field(head.version) ?? ""}`))
          .join("\n") || "none"
      );
    }
    // Keep repair versions explicit and memory bodies verbatim, including the destination body.
    if ("stage_version" in data) {
      const lines = [
        `memory: ${row(field(data.memory))}`,
        `stage_version: ${row(field(data.stage_version))}`,
        `destination_version: ${row(field(data.destination_version))}`,
        `description: ${row(field(data.description))}`,
        `content:\n${field(data.content) ?? ""}`,
      ];
      if (data.current != null && isJsonObject(data.current)) {
        lines.push(
          `current.description: ${row(field(data.current.description))}`,
          `current.visibility: ${row(field(data.current.visibility))}`,
          `current.content:\n${field(data.current.content) ?? ""}`,
        );
      } else lines.push("current: none");
      return lines.join("\n");
    }
    return renderGeneric(data);
  },
};
