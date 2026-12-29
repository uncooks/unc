import { Readable, addAbortSignal } from "node:stream";
import {
  assertObjectKey,
  measureBody,
  writeSignal,
  type FileStorage,
  type ByteRange,
  type ReadOptions,
  type ObjectHeaders,
  type PutOptions,
  type SignGetOptions,
  type StoredObject,
} from "@/server/storage/file-storage";
import type { FileStorageBackend } from "@/server/db/schema";
export interface MemoryStorageObject {
  bytes: Buffer;
  headers?: ObjectHeaders;
}
/** Separate instances may share this map to model replicas on one object backend. */
export class MemoryFileStorage implements FileStorage {
  readonly signed: { key: string; options: SignGetOptions }[] = [];
  readonly reads: { key: string; range?: ByteRange }[] = [];
  readonly deletes: string[] = [];
  constructor(
    readonly backend: FileStorageBackend = "local",
    readonly objects = new Map<string, MemoryStorageObject>(),
  ) {}
  async put(key: string, body: Buffer | Readable, options: PutOptions): Promise<StoredObject> {
    assertObjectKey(key);
    const signal = writeSignal(options.signal);
    signal.throwIfAborted();
    const measured = measureBody(body, options.contentLength, signal);
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of measured.stream as AsyncIterable<Buffer>) chunks.push(chunk);
      signal.throwIfAborted();
      this.objects.set(key, { bytes: Buffer.concat(chunks), headers: options.headers });
      return measured.result();
    } finally {
      measured.close();
    }
  }
  stat(key: string): Promise<{ size: number } | null> {
    const object = this.objects.get(key);
    return Promise.resolve(object ? { size: object.bytes.length } : null);
  }
  read(key: string, range?: ByteRange, options?: ReadOptions): Promise<Readable> {
    options?.signal?.throwIfAborted();
    this.reads.push({ key, range });
    const object = this.objects.get(key);
    if (!object) return Promise.reject(new Error("Storage object missing"));
    const stream = Readable.from([
      range ? object.bytes.subarray(range.start, range.end + 1) : object.bytes,
    ]);
    return Promise.resolve(options?.signal ? addAbortSignal(options.signal, stream) : stream);
  }
  delete(key: string): Promise<void> {
    this.deletes.push(key);
    this.objects.delete(key);
    return Promise.resolve();
  }
  copyWithin(
    sourceKey: string,
    destinationKey: string,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    options?.signal?.throwIfAborted();
    const object = this.objects.get(sourceKey);
    if (!object) return Promise.reject(new Error("Storage object missing"));
    this.objects.set(destinationKey, { bytes: Buffer.from(object.bytes), headers: object.headers });
    return Promise.resolve();
  }
  signGet(key: string, options: SignGetOptions): Promise<string> {
    this.signed.push({ key, options });
    return Promise.resolve(`https://storage.example.test/${key}?signed=test`);
  }
}
