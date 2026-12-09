import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { config as loadEnv } from "dotenv";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { appRelations } from "../src/server/db/schema";
import { assertAppSecretsKeyring, AppSecretError } from "../src/server/app-secrets";
import { AppSecretRotationError, rotateAppSecrets } from "../src/server/app-secrets/rotate";

const SCRIPT_CONNECT_TIMEOUT_MS = 10_000;
const SCRIPT_KEEPALIVE_DELAY_MS = 10_000;
const SCRIPT_QUERY_TIMEOUT_MS = 60_000;

export interface AppSecretsRotateOptions {
  databaseUrl?: string;
  check?: boolean;
  log?: (message: string) => void;
}

/** Returns the process exit code; --check performs SELECTs only. */
export async function runAppSecretsRotation(
  options: AppSecretsRotateOptions = {},
): Promise<number> {
  assertAppSecretsKeyring();
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL;
  if (!databaseUrl) throw new AppSecretError("DATABASE_URL is not set");
  const client = new Client({
    connectionTimeoutMillis: SCRIPT_CONNECT_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: SCRIPT_KEEPALIVE_DELAY_MS,
    query_timeout: SCRIPT_QUERY_TIMEOUT_MS,
    connectionString: databaseUrl,
    application_name: "unc-app-secrets-rotate",
  });
  try {
    await client.connect();
    const result = await rotateAppSecrets(drizzle({ client, relations: appRelations }), {
      check: options.check,
    });
    const log = options.log ?? console.log;
    for (const count of result.counts) {
      log(
        `${count.table}.${count.column}: rotated=${count.rotated} conflicts=${count.conflicts} remaining=${count.remaining}`,
      );
    }
    return result.converged ? 0 : 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  loadEnv({ path: ".env.local", quiet: true });
  loadEnv({ path: ".env", quiet: true });
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--check") || args.length > 1) {
    console.error("Usage: pnpm app-secrets:rotate [--check]");
    process.exitCode = 1;
  } else {
    runAppSecretsRotation({ check: args.includes("--check") })
      .then((code) => {
        process.exitCode = code;
      })
      .catch((error: Error) => {
        console.error(
          error instanceof AppSecretError || error instanceof AppSecretRotationError
            ? error.message
            : "App secret rotation failed",
        );
        process.exitCode = 1;
      });
  }
}
