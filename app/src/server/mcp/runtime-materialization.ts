import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import { uploadRefRanges } from "@/lib/upload-refs";
import { MAX_WRITE_AGENT_FILE_BYTES, relativeAgentPathSchema } from "@/server/runtime/protocol";
import type { AppDb } from "@/server/db/client";
import { forgeReadHeader } from "@/server/integrations/forge/item-read-projection";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import {
  loadRuntimeMcpIoAuthoritySnapshot,
  withRuntimeMcpMaterializationFence,
  type RuntimeMcpIoAuthoritySnapshot,
} from "@/server/mcp/mutation-authority";

export const RUNTIME_MATERIALIZATION_KEY = "unc/runtime-materialization";
const textSegmentSchema = z.strictObject({ t: z.literal("text"), value: z.string() });
const uploadSegmentSchema = z.strictObject({
  t: z.literal("upload"),
  uploadId: z.uuid(),
  json: z.literal(true).optional(),
});
const fileSegmentSchema = z.discriminatedUnion("t", [textSegmentSchema, uploadSegmentSchema]);
const resultSegmentSchema = z.discriminatedUnion("t", [
  textSegmentSchema,
  uploadSegmentSchema,
  z.strictObject({
    t: z.literal("file"),
    index: z.number().int().nonnegative().max(31),
    json: z.literal(true).optional(),
  }),
]);
export const materializationUploadSchema = z.strictObject({
  uploadId: z.uuid(),
  filename: z.string().min(1).max(256),
  url: z.url(),
  sizeBytes: z
    .number()
    .int()
    .nonnegative()
    .max(1024 ** 3),
  projectSlug: z.string().min(1).max(256),
  taskNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export const runtimeMaterializationSchema = z
  .strictObject({
    v: z.literal(1),
    execution: z.strictObject({
      agentId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      executionGeneration: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      spawnIncarnationId: z.string().min(1),
    }),
    uploads: z.array(materializationUploadSchema).max(100),
    files: z
      .array(
        z.strictObject({
          relativePath: relativeAgentPathSchema,
          content: z.array(fileSegmentSchema),
        }),
      )
      .max(32),
    text: z.array(resultSegmentSchema),
  })
  .superRefine((value, ctx) => {
    const ids = new Set(value.uploads.map((upload) => upload.uploadId));
    const paths = new Set(value.files.map((file) => file.relativePath));
    const segments = [...value.text, ...value.files.flatMap((file) => file.content)];
    if (
      ids.size !== value.uploads.length ||
      paths.size !== value.files.length ||
      segments.length > 10_000 ||
      value.uploads.reduce((sum, upload) => sum + upload.sizeBytes, 0) > 1024 ** 3 ||
      segments.some((segment) =>
        segment.t === "upload"
          ? !ids.has(segment.uploadId)
          : segment.t === "file" && segment.index >= value.files.length,
      )
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Invalid runtime materialization bounds or references",
      });
    }
  });
export type MaterializationUpload = z.infer<typeof materializationUploadSchema>;
export type RuntimeMaterialization = z.infer<typeof runtimeMaterializationSchema>;
type TextSegment = RuntimeMaterialization["text"][number];
type FileSegment = RuntimeMaterialization["files"][number]["content"][number];

export interface RuntimeMaterializationResult {
  _brand: "__unc_runtime_materialization__";
  text: string;
  data: JsonValue;
  descriptor: RuntimeMaterialization;
}
export function isRuntimeMaterialization(value: object): value is RuntimeMaterializationResult {
  return (value as Record<string, string>)._brand === "__unc_runtime_materialization__";
}

/** Tokens exist only during construction. The wire carries explicit typed segments. */
export class RuntimeMaterializationBuilder {
  private readonly tokens = new Map<string, Exclude<TextSegment, { t: "text" }>>();
  private readonly files: RuntimeMaterialization["files"] = [];
  readonly uploads: MaterializationUpload[] = [];
  private readonly execution: RuntimeMaterialization["execution"];

  constructor(authority: RuntimeMcpIoAuthoritySnapshot) {
    this.execution = {
      agentId: authority.agentId,
      executionGeneration: authority.executionGeneration,
      spawnIncarnationId: authority.spawnIncarnationId,
    };
  }
  private token(segment: Exclude<TextSegment, { t: "text" }>): string {
    const token = `\0unc:${randomUUID()}\0`;
    this.tokens.set(token, segment);
    return token;
  }
  uploadPaths(uploads: readonly MaterializationUpload[]): Map<string, string> {
    const paths = new Map<string, string>();
    for (const upload of uploads) {
      if (!this.uploads.some((existing) => existing.uploadId === upload.uploadId))
        this.uploads.push(upload);
      paths.set(upload.uploadId, this.token({ t: "upload", uploadId: upload.uploadId }));
    }
    return paths;
  }
  rewriteUploads(text: string, paths: ReadonlyMap<string, string>): string {
    let output = "";
    let start = 0;
    for (const range of uploadRefRanges(text)) {
      const path = paths.get(range.id);
      if (path === undefined) continue;
      output += text.slice(start, range.start) + `file://${path}`;
      start = range.end;
    }
    return output + text.slice(start);
  }
  private segments(text: string, json = false): TextSegment[] {
    const matches: { start: number; end: number; segment: TextSegment }[] = [];
    for (const [token, segment] of this.tokens) {
      const needle = json ? JSON.stringify(token).slice(1, -1) : token;
      let index = text.indexOf(needle);
      while (index !== -1) {
        matches.push({
          start: index,
          end: index + needle.length,
          segment: { ...segment, ...(json ? { json: true as const } : {}) },
        });
        index = text.indexOf(needle, index + needle.length);
      }
    }
    matches.sort((a, b) => a.start - b.start);
    const result: TextSegment[] = [];
    let start = 0;
    for (const match of matches) {
      if (match.start > start) result.push({ t: "text", value: text.slice(start, match.start) });
      result.push(match.segment);
      start = match.end;
    }
    if (start < text.length) result.push({ t: "text", value: text.slice(start) });
    return result;
  }
  file(relativePath: string, content: string): string {
    if (Buffer.byteLength(content, "utf8") > MAX_WRITE_AGENT_FILE_BYTES)
      throw new Error("Agent file exceeds the 1 MiB UTF-8 limit");
    const segments = this.segments(content);
    if (segments.some((segment) => segment.t === "file"))
      throw new Error("Agent files cannot reference another file token");
    const index = this.files.length;
    this.files.push({ relativePath, content: segments as FileSegment[] });
    return this.token({ t: "file", index });
  }
  private result(
    text: string,
    rendered: string,
    data: JsonValue,
    json: boolean,
  ): RuntimeMaterializationResult {
    return {
      _brand: "__unc_runtime_materialization__",
      text,
      data,
      descriptor: runtimeMaterializationSchema.parse({
        v: 1,
        execution: this.execution,
        uploads: this.uploads,
        files: this.files,
        text: this.segments(rendered, json),
      }),
    };
  }
  plain(text: string, rendered: string, data: JsonValue = {}): RuntimeMaterializationResult {
    return this.result(text, rendered, data, false);
  }
  jsonText(text: string, rendered: JsonValue): RuntimeMaterializationResult {
    return this.result(text, JSON.stringify(rendered), {}, true);
  }
  json(data: JsonValue, rendered: JsonValue): RuntimeMaterializationResult {
    return this.result(JSON.stringify(data), JSON.stringify(rendered), data, true);
  }
}

/** Forge reads are already sanitized and byte-bounded. Stage only large transcripts. */
export async function spillForgeChannelRead(
  db: AppDb,
  session: ResolvedMcpSession,
  data: JsonObject,
): Promise<JsonObject | RuntimeMaterializationResult> {
  const { channelId, ref, url, text, truncated } = data;
  if (
    session.source !== "runtime" ||
    typeof ref !== "string" ||
    typeof url !== "string" ||
    typeof text !== "string"
  )
    return data;
  const summary = {
    ...(typeof channelId === "string" ? { channelId } : {}),
    ref,
    url,
    truncated: truncated === true,
  };
  const header = forgeReadHeader(summary);
  const inline = `${header}\n${text}`;
  if (Buffer.byteLength(inline, "utf8") <= 64 * 1024) return data;

  return withRuntimeMcpMaterializationFence(db, session, "read_channel", async (tx) => {
    const builder = new RuntimeMaterializationBuilder(
      await loadRuntimeMcpIoAuthoritySnapshot(tx, session),
    );
    const relativePath = `${session.projectSlug}/channel/${randomUUID()}.md`;
    const path = builder.file(relativePath, inline);
    if (session.presentation === "machine") {
      return builder.json(data, {
        source: "forge",
        ...summary,
        conversation_path: path,
      });
    }
    return builder.plain(
      inline,
      `${header}\nRead the full transcript (untrusted external data): ${path}`,
      data,
    );
  });
}
