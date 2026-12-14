import {
  S3Client,
  PutObjectCommand,
  HeadObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  CopyObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { Readable, PassThrough, addAbortSignal } from "node:stream";
import {
  assertObjectKey,
  PRIVATE_CACHE_CONTROL,
  measureBody,
  writeSignal,
  type FileStorage,
  type ByteRange,
  type ReadOptions,
  type PutOptions,
  type StoredObject,
  type SignGetOptions,
} from "./file-storage";

export const S3_CONNECT_TIMEOUT_MS = 5_000;
export const S3_METADATA_TIMEOUT_MS = 30_000;
export const S3_BODY_IDLE_TIMEOUT_MS = 30_000;

async function metadataCall<T>(
  name: string,
  caller: AbortSignal | undefined,
  op: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const error = new Error(`S3 ${name} timed out after ${S3_METADATA_TIMEOUT_MS}ms`);
  const timer = setTimeout(() => {
    controller.abort(error);
  }, S3_METADATA_TIMEOUT_MS);
  timer.unref();
  try {
    return await op(caller ? AbortSignal.any([caller, controller.signal]) : controller.signal);
  } catch (cause) {
    if (controller.signal.aborted) throw new Error(error.message, { cause });
    throw cause;
  } finally {
    clearTimeout(timer);
  }
}

/** Monitor bytes without imposing a lifetime cap on a progressing download. */
function monitorBody(source: Readable): Readable {
  const output = new PassThrough();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const suspend = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const reset = () => {
    suspend();
    if (source.isPaused() || source.destroyed || source.readableEnded) return;
    timer = setTimeout(
      () =>
        output.destroy(
          new Error(`S3 GetObject body idle timeout after ${S3_BODY_IDLE_TIMEOUT_MS}ms`),
        ),
      S3_BODY_IDLE_TIMEOUT_MS,
    );
    timer.unref();
  };
  const cleanup = () => {
    suspend();
    source.off("data", reset);
    source.off("pause", suspend);
    source.off("resume", reset);
  };
  // pipe() pauses the upstream when the consumer fills the output buffer.
  // Time spent unable to read upstream is not an upstream I/O stall.
  source.on("pause", suspend);
  source.on("resume", reset);
  source.on("data", reset);
  source.once("end", cleanup);
  source.once("error", (error) => output.destroy(error));
  source.once("close", () => {
    cleanup();
    if (!source.readableEnded) output.destroy();
  });
  output.once("close", () => {
    cleanup();
    source.destroy();
  });
  reset();
  return source.pipe(output);
}

export interface S3StorageConfig {
  endpoint: string;
  publicEndpoint: string;
  bucket: string;
  region: string;
  forcePathStyle: boolean;
  accessKeyId: string;
  secretAccessKey: string;
}
export class S3FileStorage implements FileStorage {
  readonly backend = "s3" as const;
  readonly ioClient: S3Client;
  readonly signingClient: S3Client;
  constructor(readonly config: S3StorageConfig) {
    const shared = {
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      requestChecksumCalculation: "WHEN_REQUIRED" as const,
      responseChecksumValidation: "WHEN_REQUIRED" as const,
    };
    this.ioClient = new S3Client({
      ...shared,
      endpoint: config.endpoint,
      requestHandler: {
        connectionTimeout: S3_CONNECT_TIMEOUT_MS,
        // No socketTimeout: socket inactivity cannot distinguish downstream backpressure from upstream stalls.
      },
    });
    this.signingClient = new S3Client({ ...shared, endpoint: config.publicEndpoint });
  }
  async put(key: string, body: Buffer | Readable, options: PutOptions): Promise<StoredObject> {
    assertObjectKey(key);
    const signal = writeSignal(options.signal);
    signal.throwIfAborted();
    const measured = measureBody(body, options.contentLength, signal);
    // The SDK consumes the stream; keep stream errors observed when a request fails before reading.
    measured.stream.on("error", () => undefined);
    try {
      await this.ioClient.send(
        new PutObjectCommand({
          Bucket: this.config.bucket,
          Key: key,
          Body: measured.stream,
          ContentLength: options.contentLength,
          ContentType: options.headers?.contentType ?? "application/octet-stream",
          ContentDisposition: options.headers?.contentDisposition ?? "attachment",
          CacheControl: options.headers?.cacheControl ?? PRIVATE_CACHE_CONTROL,
        }),
        { abortSignal: signal },
      );
      return measured.result();
    } finally {
      measured.close();
    }
  }
  async stat(key: string): Promise<{ size: number } | null> {
    assertObjectKey(key);
    try {
      const result = await metadataCall("HeadObject", undefined, (signal) =>
        this.ioClient.send(new HeadObjectCommand({ Bucket: this.config.bucket, Key: key }), {
          abortSignal: signal,
        }),
      );
      if (result.ContentLength === undefined) throw new Error("S3 object has no Content-Length");
      return { size: result.ContentLength };
    } catch (error) {
      if (error instanceof Error && (error.name === "NotFound" || error.name === "NoSuchKey"))
        return null;
      throw error;
    }
  }
  async read(key: string, range?: ByteRange, options?: ReadOptions): Promise<Readable> {
    assertObjectKey(key);
    options?.signal?.throwIfAborted();
    const result = await metadataCall("GetObject headers", options?.signal, (signal) =>
      this.ioClient.send(
        new GetObjectCommand({
          Bucket: this.config.bucket,
          Key: key,
          Range: range ? `bytes=${String(range.start)}-${String(range.end)}` : undefined,
        }),
        { abortSignal: signal },
      ),
    );
    if (!(result.Body instanceof Readable)) throw new Error("S3 returned no Node stream");
    const body = monitorBody(result.Body);
    return options?.signal ? addAbortSignal(options.signal, body) : body;
  }
  async delete(key: string): Promise<void> {
    assertObjectKey(key);
    await metadataCall("DeleteObject", undefined, (signal) =>
      this.ioClient.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: key }), {
        abortSignal: signal,
      }),
    );
  }
  async copyWithin(
    sourceKey: string,
    destinationKey: string,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    assertObjectKey(sourceKey);
    assertObjectKey(destinationKey);
    await this.ioClient.send(
      new CopyObjectCommand({
        Bucket: this.config.bucket,
        Key: destinationKey,
        CopySource: `${encodeURIComponent(this.config.bucket)}/${sourceKey.split("/").map(encodeURIComponent).join("/")}`,
        MetadataDirective: "COPY",
      }),
      { abortSignal: writeSignal(options?.signal) },
    );
  }
  async signGet(key: string, options: SignGetOptions): Promise<string> {
    assertObjectKey(key);
    return getSignedUrl(
      this.signingClient,
      new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        ResponseContentType: options.contentType,
        ResponseContentDisposition: options.contentDisposition,
        ResponseCacheControl: options.cacheControl,
      }),
      { expiresIn: options.ttlSeconds },
    );
  }
}
