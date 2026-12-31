import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFakeGitLabCertificateAuthority,
  ensureFakeGitLabCertificateAuthority,
  FAKE_GITLAB_CA_DIRECTORY_ENV,
} from "../helpers/fake-gitlab";
import { FAKE_GITHUB_APP_ID, startFakeForgeOAuth } from "../helpers/fake-forge-oauth";
import { FAKE_UNC_CLOUD_CONTROL_KEY_ENV, startFakeUncCloud } from "../helpers/fake-unc-cloud";
import {
  ACCOUNT_SUBDOMAINS_ENV,
  accountSubdomainsScenario,
  selectAccountSubdomains,
} from "./account-subdomains";
import { REMOTE_SCENARIO_ENV, selectRemoteScenario, splitCiSpecs } from "./remote-scenarios";
import {
  acquireLaunchLock,
  claimPort,
  fakeGitLabCaDirectory,
  releaseRunLock,
  resolveBaseURL,
  serverKey,
} from "./server-identity";

async function runPlaywright(args: string[]): Promise<number> {
  const key = serverKey();
  // Runs of one server key share the CA and fake ports. Queue before claiming
  // either port. The exit backstop covers a crash before the finally below.
  const launchLock = acquireLaunchLock(key);
  const release = () => {
    releaseRunLock(launchLock);
  };
  process.once("exit", release);
  const closeFakes: (() => Promise<void>)[] = [];
  let temporaryCa: string | undefined;
  try {
    const caDirectory = process.env[FAKE_GITLAB_CA_DIRECTORY_ENV] ?? fakeGitLabCaDirectory(key);
    const ca =
      caDirectory === null
        ? createFakeGitLabCertificateAuthority()
        : ensureFakeGitLabCertificateAuthority(caDirectory);
    if (caDirectory === null) temporaryCa = ca.directory;
    const callbackOrigin = new URL(resolveBaseURL()).origin;
    const forge = await startFakeForgeOAuth(
      ca.directory,
      claimPort(`${key}#forge-oauth`),
      callbackOrigin,
    );
    closeFakes.push(forge.close);
    const cloud = await startFakeUncCloud(ca.directory, {
      port: claimPort(`${key}#unc-cloud`),
      proofOrigins: [callbackOrigin],
    });
    closeFakes.push(() => cloud.close());
    const env = {
      ...process.env,
      [FAKE_GITLAB_CA_DIRECTORY_ENV]: ca.directory,
      NODE_EXTRA_CA_CERTS: ca.certificatePath,
      UNC_E2E_FORGE_OAUTH_ORIGIN: forge.origin,
      UNC_CLOUD_URL: cloud.origin,
      [FAKE_UNC_CLOUD_CONTROL_KEY_ENV]: cloud.controlKey,
      GITLAB_COM_OAUTH_CLIENT_ID: "e2e-gitlab-client",
      GITLAB_COM_OAUTH_CLIENT_SECRET: "e2e-gitlab-client-secret",
      GITHUB_APP_ID: FAKE_GITHUB_APP_ID,
      GITHUB_APP_SLUG: "e2e-github-app",
      GITHUB_APP_CLIENT_ID: "e2e-github-client",
      GITHUB_APP_CLIENT_SECRET: "e2e-github-client-secret",
      GITHUB_APP_PRIVATE_KEY: fs.readFileSync(`${ca.directory}/ca-key.pem`, "utf8"),
      GITHUB_APP_WEBHOOK_SECRET: "e2e-github-webhook-secret",
    };
    return await runChild("playwright", args, env);
  } finally {
    try {
      const results = await Promise.allSettled(closeFakes.map((close) => close()));
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw new Error("Could not close Playwright OAuth fixtures");
    } finally {
      if (temporaryCa) fs.rmSync(temporaryCa, { recursive: true, force: true });
      release();
      process.off("exit", release);
    }
  }
}

async function runChild(command: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { env, stdio: "inherit" });
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
    child.kill("SIGTERM");
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        resolve(interrupted ? 130 : (code ?? (signal ? 1 : 0)));
      });
    });
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

async function runCiSpecs(runs: NonNullable<ReturnType<typeof splitCiSpecs>>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "unc-e2e-reports-"));
  try {
    const blobs: string[] = [];
    let status = 0;
    for (const [index, run] of runs.entries()) {
      // The launcher sets a URL, real-Git flag and scenario as it derives its
      // server key. None of those mutations belong to another invocation.
      const filename = `run-${String(index)}.zip`;
      const blob = path.join(directory, String(index), filename);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        UNC_E2E_BLOB_REPORT: blob,
        ...(run.accountSubdomains ? { [ACCOUNT_SUBDOMAINS_ENV]: run.accountSubdomains } : {}),
      };
      console.log(`[e2e] ${run.accountSubdomains ?? "default"}: ${run.specs.join(" ")}`);
      const code = await runChild(
        process.execPath,
        [...process.execArgv, fileURLToPath(import.meta.url), "test", ...run.specs],
        env,
      );
      if (code === 130) return code;
      status ||= code;
      if (fs.existsSync(blob)) blobs.push(blob);
      else status ||= 1;
    }
    if (!blobs.length) return status || 1;
    // Playwright extracts resources beside the blobs. Keep that directory
    // under the JUnit artifact so its relative attachment links stay valid.
    const reports = path.resolve("test-results/merged-report");
    fs.rmSync(reports, { recursive: true, force: true });
    fs.mkdirSync(reports, { recursive: true });
    try {
      for (const blob of blobs) fs.copyFileSync(blob, path.join(reports, path.basename(blob)));
      const merged = await runChild(
        "playwright",
        ["merge-reports", "--reporter=junit,html", reports],
        {
          ...process.env,
          PLAYWRIGHT_JUNIT_OUTPUT_FILE: path.resolve("test-results/junit.xml"),
          PLAYWRIGHT_HTML_OPEN: "never",
        },
      );
      return status || merged;
    } finally {
      for (const entry of fs.readdirSync(reports)) {
        if (entry !== "resources")
          fs.rmSync(path.join(reports, entry), { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (
    process.env.CI &&
    !process.env.UNC_E2E_BLOB_REPORT &&
    !process.env[ACCOUNT_SUBDOMAINS_ENV] &&
    !process.env[REMOTE_SCENARIO_ENV] &&
    !process.env.PLAYWRIGHT_BASE_URL &&
    process.env.UNC_TEST_MAP_COVERAGE !== "1"
  ) {
    const runs = splitCiSpecs(args);
    if (runs) {
      process.exitCode = await runCiSpecs(runs);
      return;
    }
  }
  const explicitScenario = accountSubdomainsScenario();
  if (!explicitScenario) selectAccountSubdomains(args);
  // After the tenant selection, so it can refuse the combination, and before the
  // server key, CA and ports are derived.
  selectRemoteScenario(args);
  process.exitCode = await runPlaywright(args);
  if (process.exitCode !== 0 || explicitScenario || !accountSubdomainsScenario()) return;

  // Rollback needs the same dotted hostname but an independent server process.
  delete process.env.PLAYWRIGHT_BASE_URL;
  process.env[ACCOUNT_SUBDOMAINS_ENV] = "rollback";
  process.exitCode = await runPlaywright(args);
}
void main().catch((error: Error) => {
  console.error(error);
  process.exitCode = 1;
});
