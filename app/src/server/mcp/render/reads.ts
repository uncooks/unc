import { formatArtifactRef, parseDocumentTaskRefSource } from "@/lib/unc-ref";
import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import { row, renderGeneric } from "./generic";
import type { ToolRenderers } from "./types";

function str(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}
function obj(value: JsonValue | undefined): JsonObject {
  return value !== undefined && isJsonObject(value) ? value : {};
}
function rows(data: JsonValue, key: string): JsonObject[] {
  if (!isJsonObject(data)) return [];
  const values = data[key];
  return Array.isArray(values) ? values.filter(isJsonObject) : [];
}
function blockFields(data: JsonObject): string {
  const fields: JsonObject = {};
  const blocks: string[] = [];
  const lists: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (value == null) continue;
    if (key === "goal_review" && isJsonObject(value) && Array.isArray(value.requests)) {
      const { requests, ...audit } = value;
      fields[key] = audit;
      if (requests.length === 0) fields["goal_review.requests"] = [];
      for (const request of requests.filter(isJsonObject))
        lists.push(
          row(
            str(request.validationRef),
            typeof request.position === "number"
              ? `request ${String(request.position + 1)}`
              : undefined,
            str(request.status),
            str(request.validationStatus),
            str(request.topic),
            str(request.businessFlow),
            str(request.unableCode),
            str(request.unableReason),
          ),
        );
    } else if (typeof value === "string" && /[\r\n]/u.test(value)) {
      blocks.push(`${key}:\n${value}`);
    } else if (["json", "provider_metadata", "display_metadata", "ref_data"].includes(key)) {
      blocks.push(`${key}:\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`);
    } else fields[key] = value;
  }
  return [renderGeneric(fields), ...lists, ...blocks].filter(Boolean).join("\n");
}

/** Shared by inline responses and typed runtime materialization descriptors. */
export function renderRead(data: JsonValue): string {
  if (!isJsonObject(data)) return renderGeneric(data);
  const { ref, title, path, preview_path, preview_url, ...rest } = data;
  const named = str(ref) ?? "";
  let header: string;
  if (named.includes("/plan/") && path !== undefined) {
    header = `plan: ${named}`;
    const { approval_status, updated_at, ...extra } = rest;
    return [
      header,
      renderGeneric({
        approval: approval_status ?? null,
        updated: updated_at ?? null,
        file: path,
        ...extra,
      }),
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (named.includes("/plan/")) {
    const { task_ref, cycle, created_at, revisions, ...extra } = rest;
    return [
      row(
        named,
        task_ref ? `task ${str(task_ref) ?? ""}` : undefined,
        typeof cycle === "number" ? `cycle ${String(cycle)}` : undefined,
      ),
      renderGeneric({ created: created_at ?? null, ...extra }),
      ...(Array.isArray(revisions) ? revisions.map((ref) => row(str(ref))) : []),
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (named.includes("/document/")) {
    const { kind, source, body, ...extra } = rest;
    const origin = obj(source);
    return [
      row(named, str(title), str(kind)),
      origin.placement
        ? row(
            `source: ${str(origin.placement) ?? ""}${origin.task_ref ? ` ${str(origin.task_ref) ?? ""}` : ""}`,
            str(origin.backing),
          )
        : "",
      renderGeneric({ ...extra, file: path ?? null, body: body ?? null }),
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (named.includes("/artifact/") || named.includes("/wireframe/")) {
    return [
      row(named, str(title)),
      blockFields({ ...rest, file: path ?? null, preview: preview_path ?? preview_url ?? null }),
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (named.includes("/result/") && !named.split("/result/")[1]?.includes("/")) {
    const {
      task_ref,
      cycle,
      state,
      current_attempt_ref,
      attempts,
      created_at,
      updated_at,
      ...extra
    } = rest;
    header = row(
      named,
      task_ref ? `task ${str(task_ref) ?? ""}` : undefined,
      typeof cycle === "number" ? `cycle ${String(cycle)}` : undefined,
      str(state),
    );
    return [
      header,
      renderGeneric({
        "current attempt": current_attempt_ref ?? null,
        attempts: attempts ?? null,
        created: created_at ?? null,
        updated: updated_at ?? null,
        ...extra,
      }),
    ]
      .filter(Boolean)
      .join("\n");
  }
  return [
    row(named, str(title)),
    blockFields({ ...rest, file: path ?? null, preview: preview_path ?? preview_url ?? null }),
  ]
    .filter(Boolean)
    .join("\n");
}
export function renderDocumentDiff(data: JsonValue): string {
  if (!isJsonObject(data)) return renderGeneric(data);
  const { document_ref, from_ref, to_ref, path, body, ...rest } = data;
  const from = parseDocumentTaskRefSource(str(from_ref) ?? "");
  const to = parseDocumentTaskRefSource(str(to_ref) ?? "");
  const label = (ref: ReturnType<typeof parseDocumentTaskRefSource>) =>
    ref?.kind === "documentRevision"
      ? `revision ${String(ref.revision)}`
      : ref?.kind === "documentProposal"
        ? `proposal ${String(ref.proposal)}`
        : "";
  const change =
    from?.kind === "documentRevision" && to?.kind === "documentRevision"
      ? `revision ${String(from.revision)} → ${String(to.revision)}`
      : `${from ? label(from) : "new"} → ${label(to)}`;
  return [
    row(str(document_ref), change),
    renderGeneric({ ...rest, file: path ?? null, body: body ?? null }),
  ]
    .filter(Boolean)
    .join("\n");
}
function write(data: JsonValue): string {
  if (!isJsonObject(data)) return renderGeneric(data);
  const ref = str(data.result_ref) ?? "";
  return ref.includes("/proposal/") ? `proposal ${ref}` : ref;
}
export function renderDocumentList(data: JsonValue): string {
  return (
    rows(data, "documents")
      .map((document) => {
        const backing = obj(document.backing);
        const access = obj(document.access);
        return row(
          str(document.result_ref),
          str(document.title),
          document.kind ? `[${str(document.kind) ?? ""}]` : undefined,
          backing.kind === "provider"
            ? [str(backing.provider), str(backing.entityKind), str(backing.entityDisplayName)]
                .filter(Boolean)
                .join(" ") || "provider"
            : undefined,
          access.edit === false ? `read-only: ${str(access.reason) ?? "not editable"}` : undefined,
        );
      })
      .join("\n") || "none"
  );
}

export const readsRenderers: ToolRenderers = {
  read: renderRead,
  list_documents: renderDocumentList,
  list_document_kinds: (data) =>
    rows(data, "kinds")
      .map((kind) => row(str(kind.name), str(kind.description)))
      .join("\n") || "none",
  create_document_kind: (data) =>
    isJsonObject(data) ? (str(data.name) ?? "") : renderGeneric(data),
  diff_document: renderDocumentDiff,
  create_document: write,
  update_document: write,
  present_wireframe: renderRead,
  present_file: (data, session) => {
    if (!isJsonObject(data)) return renderGeneric(data);
    const ref =
      typeof data.id === "number" ? formatArtifactRef(session.projectSlug, data.id) : undefined;
    return row(ref, data.url === ref ? undefined : str(data.url));
  },
  run_dev_server: (data) =>
    isJsonObject(data)
      ? row(
          str(data.url),
          data.devServerId ? `(dev server ${str(data.devServerId) ?? ""})` : undefined,
        )
      : renderGeneric(data),
  stop_dev_server: () => "stopped",
};
