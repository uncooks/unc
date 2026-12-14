import fs from "node:fs/promises";
import path from "node:path";
import { Readable, addAbortSignal } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  assertObjectKey,
  assertContentLength,
  measureBody,
  writeSignal,
  type FileStorage,
  type ByteRange,
  type ReadOptions,
  type PutOptions,
  type StoredObject,
  type SignGetOptions,
} from "./file-storage";

function missing(error: Error): boolean {
  return "code" in error && error.code === "ENOENT";
}

export class LocalFileStorage implements FileStorage {
  readonly backend = "local" as const;
  readonly root: string;
  constructor(root: string) {
    this.root = path.resolve(root);
  }

  /** Validate every existing path component before inspecting or opening bytes. */
  async resolveKey(key: string, createParent = false): Promise<string> {
    assertObjectKey(key);
    const target = path.resolve(this.root, key);
    if (!target.startsWith(this.root + path.sep)) throw new Error("Storage path escapes root");
    if (createParent) await fs.mkdir(this.root, { recursive: true });
    try {
      if ((await fs.realpath(this.root)) !== this.root)
        throw new Error("Storage root contains a symlink");
    } catch (error) {
      if (!missing(error as Error) || createParent) throw error;
    }
    const parts = key.split("/");
    let current = this.root;
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i] ?? "");
      if (createParent && i < parts.length - 1)
        await fs.mkdir(current).catch((error: Error) => {
          if (!("code" in error) || error.code !== "EEXIST") throw error;
        });
      const stat = await fs.lstat(current).catch((error: Error) => {
        if (!missing(error)) throw error;
        return null;
      });
      if (stat?.isSymbolicLink()) throw new Error("Storage path contains a symlink");
      if (i < parts.length - 1 && stat && !stat.isDirectory())
        throw new Error("Storage parent is not a directory");
    }
    return target;
  }

  async put(key: string, body: Buffer | Readable, options: PutOptions): Promise<StoredObject> {
    assertContentLength(options.contentLength);
    const signal = writeSignal(options.signal);
    signal.throwIfAborted();
    const target = await this.resolveKey(key, true);
    const partial = await this.resolveKey(`${key}.partial`);
    const measured = measureBody(body, options.contentLength, signal);
    try {
      const handle = await fs.open(partial, "wx");
      try {
        await pipeline(measured.stream, handle.createWriteStream(), { signal });
      } finally {
        await handle.close().catch(() => undefined);
      }
      signal.throwIfAborted();
      await fs.rename(partial, target);
      return measured.result();
    } catch (error) {
      await fs.rm(partial, { force: true });
      throw error;
    } finally {
      measured.close();
    }
  }
  async stat(key: string): Promise<{ size: number } | null> {
    const target = await this.resolveKey(key);
    const stat = await fs.stat(target).catch((error: Error) => {
      if (!missing(error)) throw error;
      return null;
    });
    return stat?.isFile() ? { size: stat.size } : null;
  }
  async read(key: string, range?: ByteRange, options?: ReadOptions): Promise<Readable> {
    options?.signal?.throwIfAborted();
    const handle = await fs.open(await this.resolveKey(key), "r");
    const stream = handle.createReadStream(
      range ? { start: range.start, end: range.end } : undefined,
    );
    return options?.signal ? addAbortSignal(options.signal, stream) : stream;
  }
  async delete(key: string): Promise<void> {
    await fs.rm(await this.resolveKey(key), { force: true });
    await fs.rm(await this.resolveKey(`${key}.partial`), { force: true });
  }
  async copyWithin(
    sourceKey: string,
    destinationKey: string,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    const metadata = await this.stat(sourceKey);
    if (!metadata) throw new Error("Storage source object missing");
    await this.put(destinationKey, await this.read(sourceKey, undefined, options), {
      contentLength: metadata.size,
      signal: options?.signal,
    });
  }
  signGet(_key: string, _options: SignGetOptions): Promise<string> {
    return Promise.reject(new Error("Local storage does not sign URLs"));
  }
}
