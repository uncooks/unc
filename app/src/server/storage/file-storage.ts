import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { FileStorageBackend } from "@/server/db/schema";

export const WRITE_TIMEOUT_MS = 30 * 60 * 1000;
export const PRIVATE_CACHE_CONTROL = "private, no-store";
export interface ObjectHeaders {
  contentType: string;
  contentDisposition: string;
  cacheControl: string;
}
export interface PutOptions {
  contentLength: number;
  headers?: ObjectHeaders;
  signal?: AbortSignal;
}
export interface StoredObject {
  size: number;
  sha256: string;
}
export interface ByteRange {
  start: number;
  end: number;
}
export interface ReadOptions {
  signal?: AbortSignal;
}
export interface SignGetOptions extends ObjectHeaders {
  ttlSeconds: number;
}
export interface FileStorage {
  readonly backend: FileStorageBackend;
  put(key: string, body: Buffer | Readable, options: PutOptions): Promise<StoredObject>;
  stat(key: string): Promise<{ size: number } | null>;
  read(key: string, range?: ByteRange, options?: ReadOptions): Promise<Readable>;
  delete(key: string): Promise<void>;
  copyWithin(
    sourceKey: string,
    destinationKey: string,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  signGet(key: string, options: SignGetOptions): Promise<string>;
}

export function assertObjectKey(key: string): void {
  if (
    !key ||
    key.includes("\\") ||
    key.includes("\0") ||
    key.startsWith("/") ||
    key.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error("Invalid storage object key");
  }
}
export function writeSignal(signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(WRITE_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}
export function assertContentLength(length: number): void {
  if (!Number.isSafeInteger(length) || length < 0)
    throw new Error("A valid contentLength is required");
}

/** Enforces advertised length and computes the digest without buffering the object. */
export function measureBody(body: Buffer | Readable, length: number, signal: AbortSignal) {
  assertContentLength(length);
  const source = Buffer.isBuffer(body) ? Readable.from([body]) : body;
  const hash = createHash("sha256");
  let size = 0;
  let complete = false;
  // Observe errors even if the request aborts before its consumer starts reading.
  source.on("error", () => undefined);
  const stream = Readable.from(
    (async function* () {
      for await (const chunk of source as AsyncIterable<Buffer>) {
        signal.throwIfAborted();
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += bytes.length;
        if (size > length) throw new Error("Storage body exceeds contentLength");
        hash.update(bytes);
        yield bytes;
      }
      if (size !== length) throw new Error("Storage body differs from contentLength");
      complete = true;
    })(),
    { objectMode: false, signal },
  );
  stream.on("error", () => undefined);
  const abort = () => {
    source.destroy(new Error("Storage write aborted"));
  };
  signal.addEventListener("abort", abort, { once: true });
  return {
    stream,
    result: (): StoredObject => {
      signal.throwIfAborted();
      if (!complete) throw new Error("Storage body has not finished");
      return { size, sha256: hash.digest("hex") };
    },
    close: () => {
      signal.removeEventListener("abort", abort);
      stream.destroy();
      source.destroy();
    },
  };
}
