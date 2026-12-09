import { randomUUID } from "node:crypto";
import { describe } from "vitest";
import { S3FileStorage, type S3StorageConfig } from "@/server/storage/s3";

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`${name} is required for the S3 test lane`);
  return value;
}

/** Default Vitest runs need no S3 service; the explicit lane must execute its specs. */
export function describeS3(name: string, fn: () => void): void {
  const available = Boolean(process.env.UNC_TEST_S3_ENDPOINT);
  if (!available && process.env.UNC_REQUIRE_S3)
    throw new Error("UNC_REQUIRE_S3 is set but UNC_TEST_S3_ENDPOINT is missing");
  describe.skipIf(!available)(name, fn);
}

export function s3FixtureConfig(): S3StorageConfig {
  return {
    endpoint: required("UNC_TEST_S3_ENDPOINT"),
    publicEndpoint: required("UNC_TEST_S3_PUBLIC_ENDPOINT"),
    bucket: required("UNC_TEST_S3_BUCKET"),
    region: required("UNC_TEST_S3_REGION"),
    forcePathStyle: true,
    accessKeyId: required("UNC_TEST_S3_ACCESS_KEY_ID"),
    secretAccessKey: required("UNC_TEST_S3_SECRET_ACCESS_KEY"),
  };
}

/** Owns only this spec's objects. Teardown never enumerates or deletes the bucket. */
export function createS3Fixture() {
  const config = s3FixtureConfig();
  if (new URL(config.endpoint).origin === new URL(config.publicEndpoint).origin)
    throw new Error("S3 fixture internal and public endpoints must have distinct origins");
  if (config.region !== "garage") throw new Error("S3 fixture region must be garage");
  const storage = new S3FileStorage(config);
  const keys: string[] = [];
  const prefix = `tests/${randomUUID()}`;
  return {
    config,
    storage,
    corsOrigin: required("UNC_TEST_S3_ORIGIN"),
    key(label = "object") {
      const key = `${prefix}/${randomUUID()}/${label}`;
      keys.push(key);
      return key;
    },
    async destroy() {
      try {
        // allSettled gives every reserved key a cleanup attempt even after one failure.
        const results = await Promise.allSettled(keys.map((key) => storage.delete(key)));
        if (results.some((result) => result.status === "rejected"))
          throw new Error("S3 fixture object cleanup failed");
      } finally {
        storage.ioClient.destroy();
        storage.signingClient.destroy();
      }
    },
  };
}
