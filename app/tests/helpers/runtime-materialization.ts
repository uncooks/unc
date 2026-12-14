import type { JsonValue } from "@/lib/json-value";
import { okJson } from "@/server/mcp/register-tools";
import {
  RUNTIME_MATERIALIZATION_KEY,
  isRuntimeMaterialization,
  runtimeMaterializationSchema,
  type RuntimeMaterialization,
} from "@/server/mcp/runtime-materialization";

/** Decode the private wire descriptor without relying on a runtime command mock. */
export function materializationOf(response: object): RuntimeMaterialization {
  const result = response as { _meta?: Record<string, JsonValue> };
  return runtimeMaterializationSchema.parse(result._meta?.[RUNTIME_MATERIALIZATION_KEY]);
}

export function renderMaterialization(
  descriptor: RuntimeMaterialization,
  root = `/repos/agents/${descriptor.execution.agentId}`,
) {
  const uploadPaths = new Map(
    descriptor.uploads.map((upload) => [
      upload.uploadId,
      `${root}/${upload.projectSlug}/upload/${upload.taskNumber}/${upload.uploadId}/${upload.filename}`,
    ]),
  );
  const render = (segments: RuntimeMaterialization["text"]) =>
    segments
      .map((segment) => {
        if (segment.t === "text") return segment.value;
        const path =
          segment.t === "file"
            ? `${root}/${descriptor.files[segment.index]?.relativePath ?? "missing-file"}`
            : uploadPaths.get(segment.uploadId);
        if (path === undefined) throw new Error("upload reference missing");
        return segment.json ? JSON.stringify(path).slice(1, -1) : path;
      })
      .join("");
  return {
    text: render(descriptor.text),
    files: descriptor.files.map((file) => ({
      relativePath: file.relativePath,
      content: render(file.content),
    })),
  };
}

/** Minimal result boundary for tests that register one tool without its event journal runner. */
export function materializationToolResult(value: JsonValue) {
  if (typeof value === "object" && value !== null && isRuntimeMaterialization(value)) {
    return {
      content: [{ type: "text" as const, text: value.text }],
      _meta: { [RUNTIME_MATERIALIZATION_KEY]: value.descriptor },
    };
  }
  return okJson(value);
}

/** Test-only semantic view of the human read format; JSON is decoded only for raw user-content blocks or mock/machine responses. */
export function readPresentationFields(text: string): Record<string, JsonValue> {
  if (text.startsWith("{")) return JSON.parse(text) as Record<string, JsonValue>;
  const out: Record<string, JsonValue> = {};
  const aliases: Record<string, string> = {
    file: "path",
    preview: "preview_path",
    plan: "ref",
    approval: "approval_status",
    updated: "updated_at",
    created: "created_at",
    "current attempt": "current_attempt_ref",
  };
  const set = (key: string, value: JsonValue) => {
    const parts = (aliases[key] ?? key).split(".");
    let target = out;
    for (const part of parts.slice(0, -1)) {
      const existing = target[part];
      const nested: Record<string, JsonValue> =
        existing !== null && typeof existing === "object" && !Array.isArray(existing)
          ? existing
          : {};
      target[part] = nested;
      target = nested;
    }
    const last = parts.at(-1);
    if (last) target[last] = value;
  };
  const lines = text.split("\n");
  const head = lines[0]?.split("\t") ?? [];
  if (head[0]?.startsWith("unc://")) {
    out.ref = head[0];
    if (head[0].includes("/plan/"))
      out.revisions = lines.slice(1).filter((line) => line.startsWith("unc://"));
    if (head[1]?.includes(" → ")) {
      const [from, to] = head[1].split(" → ");
      out.document_ref = head[0];
      out.from_ref = from ?? "";
      out.to_ref = to ?? "";
    }
    if (head[1] && !head[1].startsWith("task ")) out.title = head[1];
    if (head[0].includes("/document/") && head[2]) out.kind = head[2];
  }
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (line.startsWith("source: ") && line.includes("\t")) {
      const [origin, backing] = line.slice(8).split("\t");
      const [placement, task] = (origin ?? "").split(" ");
      out.source = { placement: placement ?? "", task_ref: task ?? null, backing: backing ?? "" };
      continue;
    }
    const match = /^([a-zA-Z_][\w. ]*):(?: (.*))?$/u.exec(line);
    if (!match?.[1]) continue;
    const key = match[1];
    let value = match[2];
    if (value === undefined && key === "body") {
      value = lines.slice(index + 1).join("\n");
      index = lines.length;
    }
    if (value === undefined) {
      const body: string[] = [];
      while (index + 1 < lines.length && !/^[a-zA-Z_][\w. ]*:/u.test(lines[index + 1] ?? ""))
        body.push(lines[++index] ?? "");
      value = body.join("\n");
    }
    if (["json", "provider_metadata", "display_metadata", "ref_data"].includes(key)) {
      set(key, JSON.parse(value) as JsonValue);
    } else if (value === "yes" || value === "no") set(key, value === "yes");
    else if (
      ["revisions", "attempts", "item_refs", "validationRefs", "artifact_refs"].includes(
        key.split(".").at(-1) ?? "",
      )
    )
      set(key, value === "none" ? [] : value.split(", "));
    else if (/^\d+$/u.test(value)) set(key, Number(value));
    else set(key, value);
  }
  return out;
}
