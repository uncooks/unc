import { serverEnv } from "@/env/server";
import type { FileStorageBackend } from "@/server/db/schema";
import type { FileStorage } from "./file-storage";
import { LocalFileStorage } from "./local";
import { S3FileStorage, type S3StorageConfig } from "./s3";

export type FileStorageConfig =
  | { backend: "local"; root: string }
  | ({ backend: "s3" } & S3StorageConfig);
export function createFileStorage(config: FileStorageConfig): FileStorage {
  return config.backend === "local" ? new LocalFileStorage(config.root) : new S3FileStorage(config);
}
const instances = new Map<FileStorageBackend, FileStorage>();
export function getFileStorage(
  backend: FileStorageBackend = serverEnv().FILE_STORAGE_BACKEND,
): FileStorage {
  const existing = instances.get(backend);
  if (
    existing &&
    !(existing instanceof LocalFileStorage && existing.root !== serverEnv().UPLOADS_DIR)
  )
    return existing;
  const env = serverEnv();
  let instance: FileStorage;
  if (backend === "local") instance = createFileStorage({ backend, root: env.UPLOADS_DIR });
  else {
    if (
      !env.S3_ENDPOINT ||
      !env.S3_PUBLIC_ENDPOINT ||
      !env.S3_BUCKET ||
      !env.S3_REGION ||
      !env.AWS_ACCESS_KEY_ID ||
      !env.AWS_SECRET_ACCESS_KEY
    )
      throw new Error("S3 storage configuration is incomplete");
    instance = createFileStorage({
      backend,
      endpoint: env.S3_ENDPOINT,
      publicEndpoint: env.S3_PUBLIC_ENDPOINT,
      bucket: env.S3_BUCKET,
      region: env.S3_REGION,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    });
  }
  instances.set(backend, instance);
  return instance;
}
export function setFileStorageForTests(
  backend: FileStorageBackend,
  instance: FileStorage | null,
): void {
  if (instance) instances.set(backend, instance);
  else instances.delete(backend);
}
