import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Garage v2.4.1 multi-platform manifest, verified with docker manifest inspect.
export const GARAGE_IMAGE =
  "dxflrs/garage:v2.4.1@sha256:9c96caa2612d3411acc5b0e6701fb238dbfba33e533a6d7d3d811a4b12d0d020";
export const S3_ENV_KEYS = [
  "UNC_TEST_S3_ENDPOINT",
  "UNC_TEST_S3_PUBLIC_ENDPOINT",
  "UNC_TEST_S3_BUCKET",
  "UNC_TEST_S3_REGION",
  "UNC_TEST_S3_ACCESS_KEY_ID",
  "UNC_TEST_S3_SECRET_ACCESS_KEY",
  "UNC_TEST_S3_ORIGIN",
];

function docker(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 120_000);
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr.resume();
    child.once("error", () => {
      clearTimeout(timer);
      reject(new Error("Docker is unavailable for the S3 test fixture"));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(output);
      else reject(new Error(`Garage fixture Docker ${args[0]} operation failed`));
    });
  });
}
export function externalS3Environment(env) {
  if (!S3_ENV_KEYS.some((key) => env[key])) return null;
  for (const key of S3_ENV_KEYS)
    if (!env[key]?.trim()) throw new Error(`${key} is required in external S3 mode`);
  for (const key of ["UNC_TEST_S3_ENDPOINT", "UNC_TEST_S3_PUBLIC_ENDPOINT", "UNC_TEST_S3_ORIGIN"]) {
    let url;
    try {
      url = new URL(env[key]);
    } catch {
      throw new Error(`${key} must be an HTTP(S) URL`);
    }
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error(`${key} must be an HTTP(S) URL without credentials, query or fragment`);
  }
  if (env.UNC_TEST_S3_ENDPOINT === env.UNC_TEST_S3_PUBLIC_ENDPOINT)
    throw new Error("S3 tests require distinct internal and public endpoints");
  return Object.fromEntries(
    [...S3_ENV_KEYS, "UNC_TEST_S3_ADMIN_ENDPOINT", "UNC_TEST_S3_ADMIN_TOKEN"]
      .filter((key) => env[key])
      .map((key) => [key, env[key]]),
  );
}
export async function startS3Fixture() {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".s3-test-"));
  const name = `unc-s3-${randomUUID()}`;
  const adminToken = randomBytes(32).toString("hex");
  let cleanup;
  let ready = false;
  let cancelled = false;
  const close = () =>
    (cleanup ??= (async () => {
      await docker(["rm", "-f", name]).catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true });
    })());
  const cancel = () => {
    cancelled = true;
    // Bootstrap owns its pending Docker operation until it can remove the resulting container.
    if (ready) void close().finally(() => process.exit(130));
  };
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const config = path.join(root, "garage.toml");
    await fs.writeFile(
      config,
      `metadata_dir = "/tmp/garage/meta"\ndata_dir = "/tmp/garage/data"\ndb_engine = "sqlite"\nreplication_factor = 1\nrpc_bind_addr = "0.0.0.0:3901"\nrpc_public_addr = "127.0.0.1:3901"\nrpc_secret = "${randomBytes(32).toString("hex")}"\n[s3_api]\ns3_region = "garage"\napi_bind_addr = "0.0.0.0:3900"\nroot_domain = ".s3.test"\n[admin]\napi_bind_addr = "0.0.0.0:3903"\nadmin_token = "${adminToken}"\n`,
      { mode: 0o600 },
    );
    const freePort = () =>
      new Promise((resolve, reject) => {
        const server = createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          const port = server.address().port;
          server.close(() => resolve(port));
        });
      });
    const internalPort = await freePort(),
      publicPort = await freePort(),
      adminPort = await freePort();
    await docker([
      "run",
      "-d",
      "--rm",
      "--name",
      name,
      "-p",
      `127.0.0.1:${internalPort}:3900`,
      "-p",
      `127.0.0.1:${publicPort}:3900`,
      "-p",
      `127.0.0.1:${adminPort}:3903`,
      "-v",
      `${config}:/etc/garage.toml:ro`,
      GARAGE_IMAGE,
      "/garage",
      "server",
    ]);
    if (cancelled) throw new Error("Garage fixture cancelled");
    const [info] = JSON.parse(await docker(["inspect", name]));
    const ports = info.NetworkSettings.Ports;
    const endpoint = `http://127.0.0.1:${ports["3900/tcp"][0].HostPort}`;
    const publicEndpoint = `http://127.0.0.1:${ports["3900/tcp"][1].HostPort}`;
    const admin = `http://127.0.0.1:${ports["3903/tcp"][0].HostPort}`;
    const api = async (method, body) => {
      if (cancelled) throw new Error("Garage fixture cancelled");
      const response = await fetch(`${admin}/v2/${method}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok)
        throw new Error(
          `Garage admin operation ${method.split("?")[0]} failed with status ${response.status}`,
        );
      return response.json();
    };
    const until = Date.now() + 60_000;
    let status;
    while (Date.now() < until) {
      if (cancelled) throw new Error("Garage fixture cancelled");
      try {
        status = await api("GetClusterStatus");
        break;
      } catch {
        await delay(250);
      }
    }
    if (!status?.nodes?.[0]?.id)
      throw new Error("Garage fixture did not become ready before its deadline");
    await api("UpdateClusterLayout", {
      roles: [{ id: status.nodes[0].id, zone: "test", capacity: 1_073_741_824, tags: [] }],
    });
    await api("ApplyClusterLayout", { version: 1 });
    const bucketName = `unc-test-${randomUUID()}`;
    const bucket = await api("CreateBucket", { globalAlias: bucketName });
    const key = await api("CreateKey", { name: "unc-test-app" });
    await api("AllowBucketKey", {
      bucketId: bucket.id,
      accessKeyId: key.accessKeyId,
      permissions: { read: true, write: true, owner: false },
    });
    const origin = "https://unc-s3-browser.test";
    await api(`UpdateBucket?id=${encodeURIComponent(bucket.id)}`, {
      corsRules: [
        {
          AllowedOrigin: [origin],
          AllowedMethod: ["GET", "HEAD"],
          AllowedHeader: ["range"],
          ExposeHeader: ["Content-Range", "Content-Length", "Content-Disposition"],
          MaxAgeSeconds: 60,
        },
      ],
    });
    ready = true;
    if (cancelled) throw new Error("Garage fixture cancelled");
    return {
      env: {
        UNC_TEST_S3_ENDPOINT: endpoint,
        UNC_TEST_S3_PUBLIC_ENDPOINT: publicEndpoint,
        UNC_TEST_S3_BUCKET: bucketName,
        UNC_TEST_S3_REGION: "garage",
        UNC_TEST_S3_ACCESS_KEY_ID: key.accessKeyId,
        UNC_TEST_S3_SECRET_ACCESS_KEY: key.secretAccessKey,
        UNC_TEST_S3_ORIGIN: origin,
        UNC_TEST_S3_ADMIN_ENDPOINT: admin,
        UNC_TEST_S3_ADMIN_TOKEN: adminToken,
      },
      close: async () => {
        process.removeListener("SIGINT", cancel);
        process.removeListener("SIGTERM", cancel);
        await close();
      },
    };
  } catch (error) {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
    await close();
    throw error;
  }
}
