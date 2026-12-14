import { isJsonObject, type JsonValue } from "@/lib/json-value";

/** One ingress batch cannot make the post-ack worker fetch an unbounded file list. */
export const MAX_SLACK_FILES_PER_BATCH = 10;

/** Raw provider nodes inspected per source message before reporting truncation. */
export const MAX_SLACK_FILES_PER_SOURCE_SCAN = 50;

const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;

export const slackAttachmentIssueReasonEnum = [
  "malformed",
  "source_limit",
  "batch_limit",
  "declared_size_too_large",
  "download_unavailable",
  "size_mismatch",
  "download_failed",
  "association_failed",
] as const;

export type SlackAttachmentIssueReason = (typeof slackAttachmentIssueReasonEnum)[number];

export interface SlackAttachmentIssues {
  droppedCount: number;
  reasons: { reason: SlackAttachmentIssueReason; count: number }[];
}

export interface SlackFileSourceKey {
  channelId: string;
  messageTs: string;
}

export interface SlackFileSourceInput {
  key: SlackFileSourceKey;
  files: JsonValue | undefined;
}

export interface SlackFileDescriptor {
  externalFileId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  downloadUrl: string;
}

function addIssue(
  counts: Map<SlackAttachmentIssueReason, number>,
  reason: SlackAttachmentIssueReason,
  count = 1,
): void {
  if (count <= 0) return;
  counts.set(reason, (counts.get(reason) ?? 0) + count);
}

function issueSummary(
  counts: Map<SlackAttachmentIssueReason, number>,
): SlackAttachmentIssues | undefined {
  const reasons = slackAttachmentIssueReasonEnum.flatMap((reason) => {
    const count = counts.get(reason) ?? 0;
    return count > 0 ? [{ reason, count }] : [];
  });
  const droppedCount = reasons.reduce((sum, issue) => sum + issue.count, 0);
  return droppedCount > 0 ? { droppedCount, reasons } : undefined;
}

function stringField(value: Record<string, JsonValue>, key: string): string | null {
  const field = value[key];
  return typeof field === "string" && field.length > 0 ? field : null;
}

/** A Slack Canvas file object (`filetype: "quip"`, `application/vnd.slack-docs`). */
export function isSlackCanvasFile(value: Record<string, JsonValue>): boolean {
  return (
    stringField(value, "filetype") === "quip" ||
    stringField(value, "mimetype") === "application/vnd.slack-docs"
  );
}

/** Basename-only, control-free, bounded name suitable for disk and headers. */
export function sanitizeSlackFilename(raw: string): string | null {
  const normal = raw.normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, " ");
  const basename = normal.split(/[\\/]/).at(-1)?.replace(/\s+/g, " ").trim() ?? "";
  if (basename === "" || /^\.+$/.test(basename)) return null;
  return basename.slice(0, 200);
}

function safeMimeType(raw: string | null): string {
  const essence = raw?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return MIME_RE.test(essence) ? essence : "application/octet-stream";
}

function parseSlackFileSource(source: SlackFileSourceInput): {
  key: SlackFileSourceKey;
  files: SlackFileDescriptor[];
  issues: Map<SlackAttachmentIssueReason, number>;
} {
  const value = source.files;
  const issues = new Map<SlackAttachmentIssueReason, number>();
  if (value === undefined) return { key: source.key, files: [], issues };
  if (!Array.isArray(value)) {
    addIssue(issues, "malformed");
    return { key: source.key, files: [], issues };
  }
  const seen = new Set<string>();
  const out: SlackFileDescriptor[] = [];
  const scanned = value.slice(0, MAX_SLACK_FILES_PER_SOURCE_SCAN);
  addIssue(issues, "source_limit", value.length - scanned.length);
  for (const item of scanned) {
    if (!isJsonObject(item)) {
      addIssue(issues, "malformed");
      continue;
    }
    // A Canvas link's unfurl lists the Canvas as a file. It is a live document,
    // imported through `canvas-import.ts`, never staged as a byte attachment.
    if (isSlackCanvasFile(item)) continue;
    const id = stringField(item, "id");
    const filename = sanitizeSlackFilename(
      stringField(item, "name") ?? stringField(item, "title") ?? "attachment",
    );
    const url = stringField(item, "url_private_download") ?? stringField(item, "url_private");
    const rawSize = item.size;
    if (
      !id ||
      seen.has(id) ||
      !filename ||
      !url ||
      typeof rawSize !== "number" ||
      !Number.isSafeInteger(rawSize) ||
      rawSize < 0
    ) {
      addIssue(issues, "malformed");
      continue;
    }
    seen.add(id);
    out.push({
      externalFileId: id.slice(0, 255),
      filename,
      mimeType: safeMimeType(stringField(item, "mimetype")),
      sizeBytes: rawSize,
      downloadUrl: url,
    });
  }
  return { key: source.key, files: out, issues };
}

/**
 * Parse provider blobs source-by-source, then allocate the global unique-file
 * budget in caller order. Callers pass summons first and backfill newest first.
 */
export function parseSlackFileSources(
  sources: readonly SlackFileSourceInput[],
  maxDownloadBytes = Number.POSITIVE_INFINITY,
): {
  sources: ParsedSlackFileSource[];
  uniqueFiles: SlackFileDescriptor[];
} {
  const parsed = sources.map(parseSlackFileSource);
  const selected = new Map<string, SlackFileDescriptor>();
  const projected = parsed.map((source) => {
    const files: SlackFileDescriptor[] = [];
    for (const file of source.files) {
      if (file.sizeBytes > maxDownloadBytes) {
        addIssue(source.issues, "declared_size_too_large");
        continue;
      }
      const prior = selected.get(file.externalFileId);
      if (prior) {
        files.push(prior);
        continue;
      }
      if (selected.size >= MAX_SLACK_FILES_PER_BATCH) {
        addIssue(source.issues, "batch_limit");
        continue;
      }
      selected.set(file.externalFileId, file);
      files.push(file);
    }
    const attachmentIssues = issueSummary(source.issues);
    return { key: source.key, files, ...(attachmentIssues ? { attachmentIssues } : {}) };
  });
  return { sources: projected, uniqueFiles: [...selected.values()] };
}

/** Parse bounded provider file descriptors from one source message. */
export function parseSlackFiles(value: JsonValue | undefined): SlackFileDescriptor[] {
  return (
    parseSlackFileSources([{ key: { channelId: "source", messageTs: "source" }, files: value }])
      .sources[0]?.files ?? []
  );
}

export interface ParsedSlackFileSource {
  key: SlackFileSourceKey;
  files: SlackFileDescriptor[];
  attachmentIssues?: SlackAttachmentIssues;
}
