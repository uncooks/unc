import { Readable } from "node:stream";
import { serverEnv } from "@/env/server";
import type { ArtifactType } from "@/server/db/schema";
import { inlineMediaMimeType } from "@/lib/artifact-view";
import { contentDisposition } from "./content-disposition";
import {
  PRIVATE_CACHE_CONTROL,
  type FileStorage,
  type ByteRange,
  type ObjectHeaders,
} from "./file-storage";

export type FileRoute = "upload" | "artifact";
export interface FileServingMetadata {
  filename: string;
  mimeType: string;
  artifactType?: ArtifactType;
}
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
export function normalizedMimeType(raw: string): string {
  const essence = (raw.split(";")[0] ?? "").trim().toLowerCase();
  return MEDIA_TYPE.test(essence) ? essence : "application/octet-stream";
}
function raster(type: string): boolean {
  return type.startsWith("image/") && type !== "image/svg+xml";
}
function viewType(row: FileServingMetadata) {
  return row.artifactType ?? "file";
}
export function mustProxyPreview(route: FileRoute, row: FileServingMetadata): boolean {
  return (
    normalizedMimeType(row.mimeType) === "image/svg+xml" ||
    (route === "artifact" && viewType(row) === "html-snippet")
  );
}
export function previewHeaders(route: FileRoute, row: FileServingMetadata): Record<string, string> {
  const headers: Record<string, string> = {
    "Cache-Control": PRIVATE_CACHE_CONTROL,
    "X-Content-Type-Options": "nosniff",
  };
  const stored = normalizedMimeType(row.mimeType);
  let type = "application/octet-stream";
  let inline = false;
  if (route === "upload") {
    inline = raster(stored) || stored === "text/plain";
    if (inline) type = stored === "text/plain" ? "text/plain; charset=utf-8" : stored;
  } else {
    switch (viewType(row)) {
      case "html-snippet":
        type = "text/html; charset=utf-8";
        inline = true;
        headers["Content-Security-Policy"] =
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; frame-ancestors 'self'; sandbox allow-scripts";
        break;
      case "text":
      case "markdown":
      case "diff":
        type = "text/plain; charset=utf-8";
        inline = true;
        break;
      case "screenshot":
        type = stored.startsWith("image/") ? stored : "application/octet-stream";
        inline = true;
        headers["Content-Security-Policy"] =
          "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox";
        break;
      case "pdf":
      case "video":
      case "audio":
        type = inlineMediaMimeType(
          viewType(row) as "pdf" | "video" | "audio",
          stored,
          row.filename,
        );
        inline = true;
        break;
      default:
        type = stored;
        break;
    }
  }
  headers["Content-Type"] = type;
  headers["Content-Disposition"] = contentDisposition(
    inline ? "inline" : "attachment",
    row.filename,
  );
  return headers;
}
export function downloadContentType(route: FileRoute, row: FileServingMetadata): string {
  if (mustProxyPreview(route, row)) return "application/octet-stream";
  const headers = previewHeaders(route, row);
  const type = headers["Content-Type"] ?? "application/octet-stream";
  if (headers["Content-Disposition"]?.startsWith("inline;")) return type;
  return "application/octet-stream";
}
/** Headers persisted at PUT also govern ranged 206 responses, which carry the stored object headers. Shared Slack blobs use artifact metadata. */
export function storedObjectHeaders(route: FileRoute, row: FileServingMetadata): ObjectHeaders {
  const headers = previewHeaders(route, row);
  if (mustProxyPreview(route, row))
    return {
      contentType: "application/octet-stream",
      contentDisposition: contentDisposition("attachment", row.filename),
      cacheControl: PRIVATE_CACHE_CONTROL,
    };
  return {
    contentType: headers["Content-Type"] ?? "application/octet-stream",
    contentDisposition:
      headers["Content-Disposition"] ?? contentDisposition("attachment", row.filename),
    cacheControl: PRIVATE_CACHE_CONTROL,
  };
}
export function parseByteRange(
  header: string | null,
  size: number,
): ByteRange | "unsatisfiable" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, start = "", end = ""] = match;
  if (!start && !end) return null;
  if (!start) {
    const suffix = Number(end);
    if (!Number.isSafeInteger(suffix)) return null;
    if (!suffix || !size) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const from = Number(start);
  const to = end ? Number(end) : size - 1;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || (end && to < from)) return null;
  if (from >= size) return "unsatisfiable";
  return { start: from, end: Math.min(to, size - 1) };
}
export interface ServeStoredFileOptions {
  storage: FileStorage;
  key: string;
  size: number;
  route: FileRoute;
  metadata: FileServingMetadata;
  hasExactCapability: boolean;
  proxyPreviews?: boolean;
  previewTtlSeconds?: number;
  downloadTtlSeconds?: number;
}
export function privateFileError(status: number, error: string): Response {
  return Response.json(
    { error },
    {
      status,
      headers: { "Cache-Control": PRIVATE_CACHE_CONTROL, "X-Content-Type-Options": "nosniff" },
    },
  );
}
/** Call only after the resource route has authorized its exact row. This helper never authorizes. */
export async function serveStoredFile(
  request: Request,
  options: ServeStoredFileOptions,
): Promise<Response> {
  const { storage, key, size, route, metadata, hasExactCapability } = options;
  const download = new URL(request.url).searchParams.get("download") === "1";
  const env = serverEnv();
  const headers = previewHeaders(route, metadata);
  if (download) {
    headers["Content-Type"] = downloadContentType(route, metadata);
    headers["Content-Disposition"] = contentDisposition("attachment", metadata.filename);
  }
  if (
    storage.backend === "s3" &&
    !hasExactCapability &&
    (download ||
      (!(options.proxyPreviews ?? env.FILE_STORAGE_PROXY_PREVIEWS) &&
        !mustProxyPreview(route, metadata)))
  ) {
    const url = await storage.signGet(key, {
      contentType: headers["Content-Type"] ?? "application/octet-stream",
      contentDisposition:
        headers["Content-Disposition"] ?? contentDisposition("attachment", metadata.filename),
      cacheControl: PRIVATE_CACHE_CONTROL,
      ttlSeconds: download
        ? (options.downloadTtlSeconds ?? env.S3_DOWNLOAD_URL_TTL_SECONDS)
        : (options.previewTtlSeconds ?? env.S3_PREVIEW_URL_TTL_SECONDS),
    });
    return new Response(null, {
      status: 302,
      headers: {
        Location: url,
        "Cache-Control": PRIVATE_CACHE_CONTROL,
        "Referrer-Policy": "no-referrer",
      },
    });
  }
  headers["Accept-Ranges"] = "bytes";
  const range = parseByteRange(request.headers.get("range"), size);
  if (range === "unsatisfiable")
    return new Response(null, {
      status: 416,
      headers: { ...headers, "Content-Range": `bytes */${String(size)}` },
    });
  const stream = await storage.read(key, range ?? undefined);
  const abort = () => {
    stream.destroy();
  };
  request.signal.addEventListener("abort", abort, { once: true });
  stream.once("close", () => {
    request.signal.removeEventListener("abort", abort);
  });
  if (request.signal.aborted) stream.destroy();
  headers["Content-Length"] = String(range ? range.end - range.start + 1 : size);
  if (range)
    headers["Content-Range"] = `bytes ${String(range.start)}-${String(range.end)}/${String(size)}`;
  return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
    status: range ? 206 : 200,
    headers,
  });
}
