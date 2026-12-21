import { randomBytes, X509Certificate } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";

export interface FakeGitLabRequest {
  method: string;
  path: string;
  body: FakeGitLabBody;
  status: number;
  fault?: string;
}

type FakeGitLabBodyValue = null | string | number | boolean;
export type FakeGitLabBody =
  | FakeGitLabBodyValue
  | FakeGitLabBodyValue[]
  | Record<string, FakeGitLabBodyValue>;

export interface FakeGitLabMergeability {
  mergeable: boolean;
  mergeStatus: string;
  detailedMergeStatus: string;
}

export interface FakeGitLabPipeline {
  sha: string;
  id: number;
  jobs: { id: number; name: string; status: string; trace?: string }[];
  status?: string;
}

export interface FakeGitLabReceivePackAttempt {
  method: string;
  path: string;
  rejected: boolean;
}

export interface FakeGitLabWebhook {
  name?: string;
  id: number;
  url: string;
  token?: string;
  signingToken?: string;
  events: Record<string, boolean>;
}

export interface FakeGitLabCommit {
  path: string;
  content: string;
  message: string;
}

export interface FakeGitLabProvider {
  repoUrl: string;
  requests: FakeGitLabRequest[];
  transportEvents: Record<string, string | number | boolean | null>[];
  registeredWebhook: (pathname: string) => FakeGitLabWebhook | null;
  branchHead: (branch: string) => string | null;
  /** Create an absent branch at a commit/ref, without replacing any existing branch. */
  seedBranch: (branch: string, fromRef?: string) => Promise<string>;
  /** Commit externally; fromRef creates a divergent update when it is behind the branch. */
  advanceBranch: (
    branch: string,
    commit?: FakeGitLabCommit & { fromRef?: string },
  ) => Promise<string>;
  /** Fully qualified remote refs and their SHAs, sorted by ref name. */
  remoteRefs: () => Promise<Record<string, string>>;
  branchContainsCommit: (branch: string, sha: string) => boolean;
  mergeRequestState: (iid: number) => "opened" | "merged" | null;
  faultRequests: FakeGitLabRequest[];
  receivePackAttempts: FakeGitLabReceivePackAttempt[];
  /** Hold the next clone/fetch pack request until released or cancelled. */
  holdNextUploadPack: () => { entered: Promise<void>; release: () => void };
  /** Hold the next job trace (failed-job log) response until released or cancelled. */
  holdNextJobTrace: () => { entered: Promise<void>; release: () => void };
  /** Answer the next `count` clone/fetch pack requests with HTTP 503, recorded as faults. */
  failNextUploadPacks: (count: number) => void;
  /** Hold an authenticated push and its physical retries before ref mutation. */
  holdNextPush: () => { entered: Promise<void>; release: () => void; waiting: () => number };
  /** Hold one authenticated hook-create response after the remote hook exists. */
  holdNextWebhookRegistration: () => { entered: Promise<FakeGitLabWebhook>; release: () => void };
  rejectPushes: () => void;
  allowPushes: () => void;
  dropNextCreateResponse: () => void;
  revealCreatedMergeRequest: () => void;
  setMergeability: (iid: number, override: FakeGitLabMergeability | null) => void;
  resetMergeability: (iid: number) => void;
  refuseNextMerge: (refusal: { status: 405 | 409 | 422; message: string }) => void;
  dropNextMergeResponse: () => void;
  revealMergedStatus: () => void;
  failStatusReads: () => void;
  restoreStatusReads: () => void;
  setMemberAccessLevel: (userId: string, accessLevel: number) => void;
  setRequiredCommitSigning: (required: boolean | null) => void;
  setPipeline: (pipeline: FakeGitLabPipeline) => FakeGitLabPipeline;
  pipeline: () => FakeGitLabPipeline | null;
  mergeRequest: (iid: number) => FakeGitLabMergeRequest;
  /** Seed project issues for forge browsing; returns their iids in order. */
  seedIssues: (issues: readonly FakeGitLabIssueSeed[]) => number[];
  /** Append one human note as its own discussion on an issue or merge request. */
  seedDiscussionNote: (
    target: { kind: "issue" | "mr"; iid: number },
    note: { body: string; author: string },
  ) => void;
  mergeOnProvider: (iid: number) => Promise<{ sha: string; mergedAt: string }>;
  advanceMain: (commit: FakeGitLabCommit) => Promise<string>;
  assertNoErrors: () => void;
  close: () => Promise<void>;
}

export interface FakeGitLabIssueSeed {
  title: string;
  description?: string;
  state?: "opened" | "closed";
  confidential?: boolean;
}

interface FakeGitLabIssue {
  id: number;
  iid: number;
  title: string;
  description: string;
  state: "opened" | "closed";
  confidential: boolean;
  web_url: string;
}

interface FakeGitLabDiscussion {
  id: string;
  individual_note: true;
  notes: {
    id: number;
    body: string;
    system: false;
    internal: false;
    author: { id: number; username: string; bot: false };
    created_at: string;
  }[];
}

/** Stable browse metadata: GitLab item projections carry an author, labels and timestamps. */
const FIXTURE_ITEM_METADATA = {
  author: { id: 1, username: "fixture-owner", name: "Fixture Owner", bot: false },
  labels: [] as string[],
  created_at: "2026-01-05T09:00:00Z",
  updated_at: "2026-01-06T09:00:00Z",
};

export interface FakeGitLabCertificateAuthority {
  directory: string;
  certificatePath: string;
}

export interface FakeGitLabMergeRequest {
  title: string;
  description: string;
  id: number;
  iid: number;
  web_url: string;
  sha: string;
  state: "opened" | "merged";
  merge_commit_sha: string | null;
  merged_at: string | null;
  source_branch: string;
  target_branch: string;
}

const PROJECT_API_PATH = "/api/v4/projects/fixture%2Frepository";
const TREE_PATHS = new Set([
  `${PROJECT_API_PATH}/repository/tree?ref=master&recursive=true&per_page=100&page=1`,
  `${PROJECT_API_PATH}/repository/tree?ref=main&recursive=true&per_page=100&page=1`,
]);
const HOOKS_PATH = `${PROJECT_API_PATH}/hooks`;
const HOOK_PATH = new RegExp(`^${HOOKS_PATH}/[^/]+$`);
const MERGE_REQUESTS_PATH = `${PROJECT_API_PATH}/merge_requests`;
const BRANCHES_PATH = `${PROJECT_API_PATH}/repository/branches`;
const REPOSITORY_PATH =
  /^\/fixture\/repository(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;
const PRIVATE_TOKEN = "loopback-fixture-token";
const BROWSE_KEYS = new Set(["state", "per_page", "page", "confidential", "search"]);

/** Forge item browsing pages by 50 and never names a branch, unlike publication lookups. */
function browseList(requestPath: string): { kind: "issue" | "mr"; url: URL } | null {
  const url = new URL(requestPath, "https://127.0.0.1");
  const kind =
    url.pathname === `${PROJECT_API_PATH}/issues`
      ? "issue"
      : url.pathname === MERGE_REQUESTS_PATH
        ? "mr"
        : null;
  if (!kind || url.searchParams.get("per_page") !== "50") return null;
  const keys = [...url.searchParams.keys()];
  if (
    keys.some((key) => !BROWSE_KEYS.has(key)) ||
    !["opened", "closed", "all"].includes(url.searchParams.get("state") ?? "") ||
    !/^[1-9][0-9]*$/.test(url.searchParams.get("page") ?? "") ||
    (kind === "issue") !== (url.searchParams.get("confidential") === "false")
  )
    return null;
  return { kind, url };
}
export const FAKE_GITLAB_CA_DIRECTORY_ENV = "UNC_E2E_GITLAB_CA_DIR";

/** The fake answers bot reads (`/user`, memberships, project listings) for this token only. */
export const FAKE_GITLAB_BOT_TOKEN = "loopback-bot-token";
export const FAKE_GITLAB_BOT_USER_ID = 901;
export const FAKE_GITLAB_BOT_LOGIN = "group_7_bot_e2e";
/** A second direct group membership with a long path, for narrow layouts. */
export const FAKE_GITLAB_BOT_LONG_GROUP =
  "platform-engineering-shared-services/continuous-delivery-pipelines-and-tooling";
const BOT_GROUPS = [
  { id: 7, full_path: "fixture", access_level: 40 },
  { id: 8, full_path: FAKE_GITLAB_BOT_LONG_GROUP, access_level: 30 },
  { id: 9, full_path: "docs", access_level: 20 },
];

/** The bot's view of the fixture host; null answers 404. */
function botAnswer(requestPath: string, repoUrl: string): object | null {
  const pathname = new URL(requestPath, "https://127.0.0.1").pathname;
  if (pathname === "/api/v4/user")
    return { id: FAKE_GITLAB_BOT_USER_ID, username: FAKE_GITLAB_BOT_LOGIN, bot: true };
  if (pathname === "/api/v4/personal_access_tokens/self")
    return {
      user_id: FAKE_GITLAB_BOT_USER_ID,
      active: true,
      revoked: false,
      expires_at: null,
      scopes: ["api", "write_repository"],
    };
  if (pathname === "/api/v4/groups")
    return BOT_GROUPS.map(({ id, full_path }) => ({ id, full_path }));
  const member = /^\/api\/v4\/groups\/(\d+)\/members\/(\d+)$/.exec(pathname);
  if (member) {
    const group = BOT_GROUPS.find((entry) => String(entry.id) === member[1]);
    return group && member[2] === String(FAKE_GITLAB_BOT_USER_ID)
      ? {
          id: FAKE_GITLAB_BOT_USER_ID,
          access_level: group.access_level,
          state: "active",
          expires_at: null,
        }
      : null;
  }
  const project = {
    id: 1,
    path_with_namespace: "fixture/repository",
    http_url_to_repo: `${repoUrl}.git`,
    default_branch: "main",
  };
  // Access through the group only: no direct project membership.
  if (pathname === "/api/v4/projects")
    return [
      { ...project, permissions: { project_access: null, group_access: { access_level: 40 } } },
    ];
  if (pathname === PROJECT_API_PATH) return project;
  return null;
}
const CA_CERTIFICATE_FILE = "ca-cert.pem";
const CA_KEY_FILE = "ca-key.pem";
const CA_MINT_LOCK_TTL_MS = 30_000;

function logOutput(startedAt: number, output: string): void {
  for (const line of output.split(/\r?\n/)) {
    if (line.length === 0) continue;
    const offset = String(Date.now() - startedAt).padStart(5, "0");
    console.log(`[+${offset}ms][git-provider] ${line}`);
  }
}

/** Runs openssl; its output (key-generation dots on success) is logged only when it fails. */
function runOpenSsl(args: string[], startedAt: number): void {
  const result = spawnSync("openssl", args, { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    logOutput(startedAt, result.stdout);
    logOutput(startedAt, result.stderr);
  }
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`openssl ${args[0] ?? ""} exited with status ${String(result.status)}`);
  }
}

function mintFakeGitLabCertificateAuthority(directory: string): FakeGitLabCertificateAuthority {
  const startedAt = Date.now();
  mkdirSync(directory, { recursive: true });
  const keyPath = path.join(directory, CA_KEY_FILE);
  const certificatePath = path.join(directory, CA_CERTIFICATE_FILE);
  try {
    runOpenSsl(
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certificatePath,
        "-days",
        "2",
        "-subj",
        "/CN=UNC E2E GitLab CA",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
      ],
      startedAt,
    );
    return { directory, certificatePath };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

/** Creates an isolated CA. Unit tests use this when persistence is undesirable. */
export function createFakeGitLabCertificateAuthority(): FakeGitLabCertificateAuthority {
  return mintFakeGitLabCertificateAuthority(mkdtempSync(path.join(tmpdir(), "unc-e2e-gitlab-ca-")));
}

function existingCertificateAuthority(
  directory: string,
  now: number = Date.now(),
): FakeGitLabCertificateAuthority | null {
  const certificatePath = path.join(directory, CA_CERTIFICATE_FILE);
  const keyPath = path.join(directory, CA_KEY_FILE);
  if (!existsSync(certificatePath) || !existsSync(keyPath)) return null;
  try {
    const certificate = new X509Certificate(readFileSync(certificatePath));
    if (Date.parse(certificate.validFrom) > now || Date.parse(certificate.validTo) <= now) {
      return null;
    }
    return { directory, certificatePath };
  } catch {
    return null;
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Reuses the CA attached to a reusable e2e server. Replacement is minted off to
 * the side and installed under a short lock, so another config process never
 * observes half-written key material.
 */
export function ensureFakeGitLabCertificateAuthority(
  directory: string,
): FakeGitLabCertificateAuthority {
  const existing = existingCertificateAuthority(directory);
  if (existing !== null) return existing;

  mkdirSync(path.dirname(directory), { recursive: true });
  const lock = `${directory}.minting`;
  const deadline = Date.now() + CA_MINT_LOCK_TTL_MS + 5_000;
  for (;;) {
    try {
      mkdirSync(lock, { recursive: false });
      break;
    } catch {
      const ready = existingCertificateAuthority(directory);
      if (ready !== null) return ready;
      try {
        if (Date.now() - statSync(lock).mtimeMs > CA_MINT_LOCK_TTL_MS) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        // The lock may have disappeared between mkdir and stat. Retry below.
      }
      if (Date.now() >= deadline) {
        throw new Error(`[e2e] timed out waiting for fake GitLab CA mint lock ${lock}`);
      }
      sleepSync(100);
    }
  }

  const temporary = `${directory}.${String(process.pid)}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    const ready = existingCertificateAuthority(directory);
    if (ready !== null) return ready;
    const minted = mintFakeGitLabCertificateAuthority(temporary);
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(path.dirname(directory), { recursive: true });
    // The lock makes this rename atomic with respect to other config processes.
    // No server reads the files here; Node loads NODE_EXTRA_CA_CERTS at startup.
    renameSync(temporary, directory);
    return {
      directory,
      certificatePath: path.join(directory, path.basename(minted.certificatePath)),
    };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
    rmSync(lock, { recursive: true, force: true });
  }
}

/** Mint a loopback leaf certificate signed by the shared e2e run CA. */
export function createLoopbackTlsCertificate(
  root: string,
  tlsDirectory: string,
  startedAt: number,
  fixtureDnsName?: "github.com",
): {
  key: Buffer;
  cert: Buffer;
} {
  const caKeyPath = path.join(root, "ca-key.pem");
  const caCertificatePath = path.join(root, "ca-cert.pem");
  readFileSync(caKeyPath);
  readFileSync(caCertificatePath);

  const keyPath = path.join(tlsDirectory, "server-key.pem");
  const requestPath = path.join(tlsDirectory, "server.csr");
  const certificatePath = path.join(tlsDirectory, "server-cert.pem");
  const extensionsPath = path.join(tlsDirectory, "server.ext");
  writeFileSync(
    extensionsPath,
    `subjectAltName=IP:127.0.0.1${fixtureDnsName ? `,DNS:${fixtureDnsName},DNS:api.github.com` : ""}\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n`,
  );
  runOpenSsl(
    [
      "req",
      "-new",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      requestPath,
      "-subj",
      "/CN=127.0.0.1",
    ],
    startedAt,
  );
  runOpenSsl(
    [
      "x509",
      "-req",
      "-in",
      requestPath,
      "-CA",
      caCertificatePath,
      "-CAkey",
      caKeyPath,
      "-set_serial",
      `0x${randomBytes(16).toString("hex")}`,
      "-out",
      certificatePath,
      "-days",
      "2",
      "-extfile",
      extensionsPath,
    ],
    startedAt,
  );
  return { key: readFileSync(keyPath), cert: readFileSync(certificatePath) };
}

function readRequestBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    request.once("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    request.once("error", reject);
  });
}

// Keep in sync with runtime/src/provider/gitlab.rs HOOK_EVENTS.
const WEBHOOK_EVENTS = [
  "merge_requests_events",
  "note_events",
  "pipeline_events",
  "job_events",
  "push_events",
  "issues_events",
  "confidential_issues_events",
  "confidential_note_events",
  "releases_events",
  "tag_push_events",
  "deployment_events",
];

function isWebhookBody(body: FakeGitLabBody): body is Record<string, FakeGitLabBodyValue> {
  if (body == null || typeof body !== "object" || Array.isArray(body)) return false;
  const secretField = typeof body.signing_token === "string" ? "signing_token" : "token";
  const secret = body[secretField];
  return (
    Object.keys(body).sort().join(",") ===
      [...WEBHOOK_EVENTS, secretField, "url", ...(body.name === undefined ? [] : ["name"])]
        .sort()
        .join(",") &&
    typeof body.url === "string" &&
    body.url.length > 0 &&
    (body.name === undefined ||
      (typeof body.name === "string" && body.name.startsWith("unc-registration:"))) &&
    typeof secret === "string" &&
    (secretField === "token"
      ? /^[0-9a-f]{64}$/.test(secret)
      : secret.startsWith("whsec_") &&
        Buffer.from(secret.slice(6), "base64").length === 32 &&
        Buffer.from(secret.slice(6), "base64").toString("base64") === secret.slice(6)) &&
    WEBHOOK_EVENTS.every((event) => typeof body[event] === "boolean")
  );
}

function webhookView(hook: FakeGitLabWebhook) {
  return {
    id: hook.id,
    ...(hook.name === undefined ? {} : { name: hook.name }),
    url: hook.url,
    ...hook.events,
    token_present: hook.token !== undefined,
    signing_token_present: hook.signingToken !== undefined,
  };
}

function isMergeRequestBody(body: FakeGitLabBody): body is Record<string, FakeGitLabBodyValue> {
  if (body == null || typeof body !== "object" || Array.isArray(body)) return false;
  return (
    typeof body.source_branch === "string" &&
    body.source_branch.length > 0 &&
    typeof body.target_branch === "string" &&
    body.target_branch.length > 0 &&
    typeof body.title === "string" &&
    body.title.length > 0
  );
}

function hasPrivateToken(request: IncomingMessage): boolean {
  return request.headers["private-token"] === PRIVATE_TOKEN;
}

function hasPushCredentials(
  request: IncomingMessage,
  additionalTokens: readonly string[],
  members: ReadonlyMap<string, number>,
): boolean {
  const header = request.headers.authorization;
  if (!header?.startsWith("Basic ")) return false;
  try {
    const credentials = Buffer.from(header.slice(6), "base64").toString("utf8");
    const linked = /^oauth2:loopback-gitlab-writer-([1-9][0-9]*)$/.exec(credentials)?.[1];
    if (linked) return (members.get(linked) ?? 0) >= 30;
    return [PRIVATE_TOKEN, ...additionalTokens].some(
      (token) => credentials === `x-access-token:${token}`,
    );
  } catch {
    return false;
  }
}

function runCommand(
  command: string,
  args: string[],
  startedAt: number,
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
      logOutput(startedAt, chunk.toString("utf8"));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      logOutput(startedAt, chunk.toString("utf8"));
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout).toString("utf8").trim());
        return;
      }
      reject(
        new Error(
          `${command} ${args.join(" ")} exited with ${code == null ? `signal ${signal ?? "unknown"}` : `status ${String(code)}`}`,
        ),
      );
    });
  });
}

async function seedRepository(root: string, startedAt: number): Promise<string> {
  const seed = path.join(root, "seed");
  const bare = path.join(root, "fixture", "repository.git");
  mkdirSync(seed, { recursive: true });
  mkdirSync(path.dirname(bare), { recursive: true });

  writeFileSync(
    path.join(seed, "README.md"),
    "# Gravy Boat\n\nA tiny controller for a heated serving tray and its refill ladle.\n",
  );
  mkdirSync(path.join(seed, "src", "tray"), { recursive: true });
  writeFileSync(
    path.join(seed, "src", "tray", "thermostat.ts"),
    `const TARGET_CELSIUS = 68;\nconst HYSTERESIS_CELSIUS = 1;\n\nexport function shouldHeat(currentCelsius: number): boolean {\n  return currentCelsius < TARGET_CELSIUS - HYSTERESIS_CELSIUS;\n}\n`,
  );
  writeFileSync(
    path.join(seed, "src", "tray", "ladle.ts"),
    `let lastRefillAt = 0;\n\nexport function shouldRefill(now: number, levelPercent: number): boolean {\n  if (levelPercent >= 20) return false;\n  lastRefillAt = now;\n  return true;\n}\n\nexport function lastRefillTime(): number {\n  return lastRefillAt;\n}\n`,
  );

  await runCommand("git", ["init", "--quiet", "--initial-branch=main", seed], startedAt);
  await runCommand("git", ["-C", seed, "add", "."], startedAt);
  const commitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Gravy Boat Fixture",
    GIT_AUTHOR_EMAIL: "fixture@unc.invalid",
    GIT_COMMITTER_NAME: "Gravy Boat Fixture",
    GIT_COMMITTER_EMAIL: "fixture@unc.invalid",
    GIT_AUTHOR_DATE: "2025-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2025-01-01T00:00:00Z",
  };
  await runCommand("git", ["-C", seed, "commit", "--quiet", "-m", "Seed Gravy Boat"], startedAt, {
    env: commitEnv,
  });
  await runCommand("git", ["init", "--quiet", "--bare", bare], startedAt);
  await runCommand("git", ["-C", seed, "remote", "add", "origin", bare], startedAt);
  await runCommand("git", ["-C", seed, "push", "--quiet", "origin", "main"], startedAt);
  await runCommand("git", ["-C", bare, "symbolic-ref", "HEAD", "refs/heads/main"], startedAt);
  await runCommand("git", ["-C", bare, "config", "http.receivepack", "true"], startedAt);
  return bare;
}

function parseCgiHeaders(buffer: Buffer): { end: number; separatorLength: number } | undefined {
  const crlf = buffer.indexOf("\r\n\r\n");
  if (crlf >= 0) return { end: crlf, separatorLength: 4 };
  const lf = buffer.indexOf("\n\n");
  return lf >= 0 ? { end: lf, separatorLength: 2 } : undefined;
}

function requestHeader(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join(", ") : (value ?? "");
}

function serveGit(
  request: IncomingMessage,
  response: ServerResponse,
  bareRepository: string,
  serverPort: number,
  route: RegExpExecArray,
  startedAt: number,
  errors: Error[],
  additionalPushTokens: readonly string[],
  members: ReadonlyMap<string, number>,
): Promise<void> {
  return new Promise((resolve) => {
    const operation = route[1];
    const url = new URL(request.url ?? "", "https://127.0.0.1");
    const isReceivePack =
      operation === "git-receive-pack" || url.searchParams.get("service") === "git-receive-pack";
    if (isReceivePack && !hasPushCredentials(request, additionalPushTokens, members)) {
      response.writeHead(401, {
        "www-authenticate": 'Basic realm="UNC e2e GitLab"',
        "content-type": "text/plain",
      });
      response.end("Authentication required\n");
      resolve();
      return;
    }

    const child = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: path.dirname(path.dirname(bareRepository)),
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: `/fixture/repository.git/${operation ?? ""}`,
        REQUEST_METHOD: request.method ?? "GET",
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: requestHeader(request.headers["content-type"]),
        CONTENT_LENGTH: requestHeader(request.headers["content-length"]),
        REMOTE_USER: isReceivePack ? "e2e" : "",
        REMOTE_ADDR: "127.0.0.1",
        SERVER_PROTOCOL: "HTTP/1.1",
        SERVER_NAME: "127.0.0.1",
        SERVER_PORT: String(serverPort),
        ...(request.headers["git-protocol"]
          ? { HTTP_GIT_PROTOCOL: requestHeader(request.headers["git-protocol"]) }
          : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let headersParsed = false;
    let headerBuffer = Buffer.alloc(0);
    let stderr = "";

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderr += text;
      logOutput(startedAt, text);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (headersParsed) {
        response.write(chunk);
        return;
      }
      headerBuffer = Buffer.concat([headerBuffer, chunk]);
      const boundary = parseCgiHeaders(headerBuffer);
      if (!boundary) return;

      let status = 200;
      for (const line of headerBuffer.subarray(0, boundary.end).toString("latin1").split(/\r?\n/)) {
        const colon = line.indexOf(":");
        if (colon < 1) continue;
        const name = line.slice(0, colon);
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else response.setHeader(name, value);
      }
      response.writeHead(status);
      headersParsed = true;
      const bodyStart = boundary.end + boundary.separatorLength;
      if (bodyStart < headerBuffer.length) response.write(headerBuffer.subarray(bodyStart));
      headerBuffer = Buffer.alloc(0);
    });
    child.once("error", (error) => {
      errors.push(error);
      if (!response.headersSent) response.writeHead(500, { "content-type": "text/plain" });
      if (!response.writableEnded) response.end("git http-backend failed\n");
      resolve();
    });
    child.once("close", (code, signal) => {
      if (code !== 0) {
        errors.push(
          new Error(
            `git http-backend exited with ${code == null ? `signal ${signal ?? "unknown"}` : `status ${String(code)}`}${stderr ? `: ${stderr.trim()}` : ""}`,
          ),
        );
        if (!response.headersSent) response.writeHead(500, { "content-type": "text/plain" });
      } else if (!headersParsed) {
        errors.push(new Error("git http-backend returned no CGI headers"));
        if (!response.headersSent) response.writeHead(500, { "content-type": "text/plain" });
      }
      if (!response.writableEnded) response.end();
      resolve();
    });
    request.once("error", (error) => child.stdin.destroy(error));
    request.pipe(child.stdin);
  });
}

/** A loopback HTTPS GitLab API and smart-Git server for e2e fixtures. */
export async function startFakeGitLabProvider(
  options: { signingTokens?: boolean; additionalPushTokens?: readonly string[] } = {},
): Promise<FakeGitLabProvider> {
  const startedAt = Date.now();
  const caDirectory = process.env[FAKE_GITLAB_CA_DIRECTORY_ENV];
  if (!caDirectory) {
    throw new Error(`${FAKE_GITLAB_CA_DIRECTORY_ENV} must point to the Playwright run CA`);
  }

  const root = mkdtempSync(path.join(tmpdir(), "unc-e2e-gitlab-"));
  const tlsDirectory = path.join(root, "tls");
  mkdirSync(tlsDirectory, { recursive: true });
  try {
    const tls = createLoopbackTlsCertificate(caDirectory, tlsDirectory, startedAt);
    const bareRepository = await seedRepository(root, startedAt);
    const requests: FakeGitLabRequest[] = [];
    let requiredCommitSigning: boolean | null = false;
    const errors: Error[] = [];
    const transportEvents: FakeGitLabProvider["transportEvents"] = [];
    const socketIds = new WeakMap<object, number>();
    const requestSockets = new WeakSet<object>();
    let nextSocketId = 0;
    const socketId = (socket: object) => {
      let id = socketIds.get(socket);
      if (id === undefined) {
        id = ++nextSocketId;
        socketIds.set(socket, id);
      }
      return id;
    };
    const memberAccess = new Map<string, number>();
    const mergeRequests: FakeGitLabMergeRequest[] = [];
    let nextHookId = 7001;
    const hooks = new Map<number, FakeGitLabWebhook>();
    const faultRequests: FakeGitLabRequest[] = [];
    const receivePackAttempts: FakeGitLabReceivePackAttempt[] = [];
    const mergeability = new Map<number, FakeGitLabMergeability>();
    const hiddenCreated = new Set<number>();
    const hiddenMerged = new Set<number>();
    let pendingPushHold:
      | { enter: () => void; released: Promise<void>; waiting: number }
      | undefined;
    const pushHoldReleases = new Set<() => void>();
    let pendingUploadHold:
      | { enter: () => void; released: Promise<void>; release: () => void }
      | undefined;
    const uploadHoldReleases = new Set<() => void>();
    let pendingTraceHold:
      | { enter: () => void; released: Promise<void>; release: () => void }
      | undefined;
    const traceHoldReleases = new Set<() => void>();
    let failingUploadPacks = 0;
    let pendingWebhookHold:
      | { enter: (hook: FakeGitLabWebhook) => void; released: Promise<boolean> }
      | undefined;
    const webhookHoldReleases = new Set<() => void>();
    let rejectPushes = false;
    let dropCreate = false;
    let dropMerge = false;
    let statusReadsFail = false;
    let mergeRefusal: { status: 405 | 409 | 422; message: string } | null = null;
    let pipeline: FakeGitLabPipeline | null = null;
    const pipelines = new Map<number, FakeGitLabPipeline>();
    let nextNoteId = 10001;
    const issues: FakeGitLabIssue[] = [];
    const discussions = new Map<string, FakeGitLabDiscussion[]>();
    let nextDiscussionNoteId = 20001;
    const notes = new Map<number, { id: number; mr: number; body: string }>();
    const commitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "GitLab Fixture",
      GIT_AUTHOR_EMAIL: "fixture@unc.invalid",
      GIT_COMMITTER_NAME: "GitLab Fixture",
      GIT_COMMITTER_EMAIL: "fixture@unc.invalid",
    };

    function getMergeRequest(iid: number): FakeGitLabMergeRequest {
      const mr = mergeRequests.find((row) => row.iid === iid);
      if (!mr) throw new Error(`Merge request ${String(iid)} does not exist`);
      return mr;
    }

    function pipelineView(fixture: FakeGitLabPipeline) {
      return {
        id: fixture.id,
        sha: fixture.sha,
        source: "push",
        ref:
          mergeRequests.find((mr) => branchHead(mr.source_branch) === fixture.sha)?.source_branch ??
          "main",
        status:
          fixture.status ??
          fixture.jobs.find((job) => job.status === "failed")?.status ??
          fixture.jobs.find((job) => job.status === "running")?.status ??
          "success",
      };
    }

    function mergeRequestView(mr: FakeGitLabMergeRequest) {
      const sha = mr.state === "merged" ? mr.sha : branchHead(mr.source_branch);
      if (!sha) throw new Error(`Source branch missing: ${mr.source_branch}`);
      // Every read follows the current source ref, including republication on a reused MR.
      mr.sha = sha;
      const target = branchHead(mr.target_branch);
      if (!target) throw new Error(`Target branch missing: ${mr.target_branch}`);
      const computed = spawnSync(
        "git",
        ["-C", bareRepository, "merge-tree", "--write-tree", target, sha],
        { encoding: "utf8" },
      );
      if (computed.error) throw computed.error;
      if (computed.status !== 0 && computed.status !== 1) throw new Error(computed.stderr);
      const status = mergeability.get(mr.iid) ?? {
        mergeable: computed.status === 0,
        mergeStatus: computed.status === 0 ? "can_be_merged" : "cannot_be_merged",
        detailedMergeStatus: computed.status === 0 ? "mergeable" : "conflict",
      };
      return {
        ...FIXTURE_ITEM_METADATA,
        ...mr,
        source_project_id: 1,
        target_project_id: 1,
        ...(hiddenMerged.has(mr.iid)
          ? { state: "opened", merged_at: null, merge_commit_sha: null }
          : {}),
        mergeable: status.mergeable,
        merge_status: status.mergeStatus,
        detailed_merge_status: status.detailedMergeStatus,
        head_pipeline:
          pipeline?.sha === sha
            ? {
                id: pipeline.id,
                sha: pipeline.sha,
                status:
                  pipeline.status ??
                  pipeline.jobs.find((job) => job.status === "failed")?.status ??
                  pipeline.jobs.find((job) => job.status === "running")?.status ??
                  "success",
                ref: mr.source_branch,
              }
            : null,
      };
    }

    async function mergeOnProvider(iid: number): Promise<{ sha: string; mergedAt: string }> {
      const mr = getMergeRequest(iid);
      if (mr.state !== "merged") {
        const source = branchHead(mr.source_branch);
        const target = branchHead(mr.target_branch);
        if (!source || !target) throw new Error("Merge branch missing");
        const tree = await runCommand(
          "git",
          ["-C", bareRepository, "merge-tree", "--write-tree", target, source],
          startedAt,
        );
        const sha = await runCommand(
          "git",
          [
            "-C",
            bareRepository,
            "commit-tree",
            tree,
            "-p",
            target,
            "-p",
            source,
            "-m",
            `Merge fixture request ${String(iid)}`,
          ],
          startedAt,
          { env: commitEnv },
        );
        await runCommand(
          "git",
          ["-C", bareRepository, "update-ref", `refs/heads/${mr.target_branch}`, sha, target],
          startedAt,
        );
        mr.state = "merged";
        mr.sha = source;
        mr.merge_commit_sha = sha;
        mr.merged_at = new Date().toISOString();
      }
      if (!mr.merge_commit_sha || !mr.merged_at) throw new Error("Merged request missing receipt");
      return { sha: mr.merge_commit_sha, mergedAt: mr.merged_at };
    }

    async function checkedBranchRef(branch: string): Promise<string> {
      const ref = `refs/heads/${branch}`;
      await runCommand("git", ["check-ref-format", ref], startedAt);
      return ref;
    }

    async function resolveCommit(ref: string): Promise<string> {
      return runCommand(
        "git",
        ["-C", bareRepository, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
        startedAt,
      );
    }

    async function seedBranch(branch: string, fromRef = "main"): Promise<string> {
      const ref = await checkedBranchRef(branch);
      const sha = await resolveCommit(fromRef);
      await runCommand("git", ["-C", bareRepository, "update-ref", ref, sha, ""], startedAt);
      return sha;
    }

    let externalCommits = 0;
    async function advanceBranch(
      branch: string,
      commit?: FakeGitLabCommit & { fromRef?: string },
    ): Promise<string> {
      const ref = await checkedBranchRef(branch);
      const before = branchHead(branch);
      if (!before) throw new Error(`Branch missing: ${branch}`);
      const parent = await resolveCommit(commit?.fromRef ?? ref);
      externalCommits++;
      const change = commit ?? {
        path: "fixture-external-change.txt",
        content: `External change ${externalCommits} on ${branch}\n`,
        message: `External change ${externalCommits}`,
      };
      const directory = mkdtempSync(path.join(root, "advance-branch-"));
      try {
        await runCommand(
          "git",
          ["clone", "--quiet", "--no-checkout", bareRepository, directory],
          startedAt,
        );
        await runCommand(
          "git",
          ["-C", directory, "checkout", "--quiet", "--detach", parent],
          startedAt,
        );
        const file = path.resolve(directory, change.path);
        if (!file.startsWith(`${directory}${path.sep}`))
          throw new Error("Commit path must be inside repository");
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, change.content);
        await runCommand("git", ["-C", directory, "add", "--", change.path], startedAt);
        await runCommand("git", ["-C", directory, "commit", "-m", change.message], startedAt, {
          env: commitEnv,
        });
        const sha = await runCommand("git", ["-C", directory, "rev-parse", "HEAD"], startedAt);
        // Provider activity has its own credentials and bypasses the publication-push hook.
        await runCommand("git", ["-C", bareRepository, "fetch", directory, sha], startedAt);
        await runCommand("git", ["-C", bareRepository, "update-ref", ref, sha, before], startedAt);
        return sha;
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }

    async function remoteRefs(): Promise<Record<string, string>> {
      const refs = await runCommand(
        "git",
        [
          "-C",
          bareRepository,
          "for-each-ref",
          "--sort=refname",
          "--format=%(refname) %(objectname)",
        ],
        startedAt,
      );
      return Object.fromEntries(refs ? refs.split("\n").map((line) => line.split(" ")) : []);
    }

    function advanceMain(commit: FakeGitLabCommit): Promise<string> {
      return advanceBranch("main", commit);
    }

    function branchHead(branch: string): string | null {
      const result = spawnSync(
        "git",
        ["--git-dir", bareRepository, "show-ref", "--verify", "--hash", `refs/heads/${branch}`],
        { encoding: "utf8" },
      );
      if (result.error) throw result.error;
      if (result.status === 1 || result.status === 128) return null;
      if (result.status !== 0) throw new Error(result.stderr);
      return result.stdout.trim();
    }

    function record(
      method: string,
      requestPath: string,
      body: FakeGitLabBody,
      status: number,
      response: ServerResponse,
      payload?: object | FakeGitLabBody,
      expectedMissing = false,
      fault?: string,
    ): void {
      const path = response.req.url ?? requestPath;
      const entry = { method, path, body, status, ...(fault ? { fault } : {}) };
      requests.push(entry);
      if (fault) faultRequests.push(entry);
      if (status >= 400 && !expectedMissing && !fault) {
        errors.push(new Error(`Fake GitLab returned ${String(status)} for ${method} ${path}`));
      }
      if (status === 204) {
        response.writeHead(status);
        response.end();
        return;
      }
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(payload ?? {}));
    }

    function loseResponse(
      method: string,
      requestPath: string,
      body: FakeGitLabBody,
      response: ServerResponse,
      fault: string,
    ): void {
      const entry = { method, path: response.req.url ?? requestPath, body, status: 0, fault };
      requests.push(entry);
      faultRequests.push(entry);
      response.destroy();
    }

    const server: Server = createServer(tls, (request, response) => {
      requestSockets.add(request.socket);
      const id = socketId(request.socket);
      const context = { socketId: id, method: request.method ?? "GET", path: request.url ?? "" };
      transportEvents.push({ event: "request", ...context });
      request.on("aborted", () => transportEvents.push({ event: "request-aborted", ...context }));
      response.on("finish", () =>
        transportEvents.push({ event: "response-finish", ...context, status: response.statusCode }),
      );
      response.on("close", () =>
        transportEvents.push({
          event: "response-close",
          ...context,
          finished: response.writableFinished,
        }),
      );
      void (async () => {
        const method = request.method ?? "GET";
        // GitLab accepts the immutable ID and encoded path for this same repository.
        const requestPath = (request.url ?? "").replace(
          /^\/api\/v4\/projects\/1(?=\/|\?|$)/,
          PROJECT_API_PATH,
        );
        const gitRoute = REPOSITORY_PATH.exec(new URL(requestPath, "https://127.0.0.1").pathname);
        if (gitRoute) {
          const address = server.address();
          if (address == null || typeof address === "string") {
            throw new Error("Fake GitLab has no TCP port for git http-backend");
          }
          if (method === "POST" && gitRoute[1] === "git-upload-pack" && failingUploadPacks > 0) {
            failingUploadPacks--;
            record(
              method,
              requestPath,
              null,
              503,
              response,
              { message: "503 Service Unavailable" },
              false,
              "upload-pack-unavailable",
            );
            return;
          }
          if (method === "POST" && gitRoute[1] === "git-upload-pack" && pendingUploadHold) {
            const hold = pendingUploadHold;
            pendingUploadHold = undefined;
            hold.enter();
            try {
              if (!response.destroyed)
                await new Promise<void>((resolve) => {
                  const finish = () => {
                    response.off("close", finish);
                    resolve();
                  };
                  response.once("close", finish);
                  void hold.released.then(finish);
                });
            } finally {
              hold.release();
            }
            if (response.destroyed) return;
          }
          if (method === "POST" && gitRoute[1] === "git-receive-pack") {
            receivePackAttempts.push({ method, path: requestPath, rejected: rejectPushes });
            if (
              pendingPushHold &&
              hasPushCredentials(request, options.additionalPushTokens ?? [], memberAccess)
            ) {
              const hold = pendingPushHold;
              hold.waiting++;
              hold.enter();
              try {
                if (!response.destroyed)
                  await new Promise<void>((resolve) => {
                    const finish = () => {
                      response.off("close", finish);
                      resolve();
                    };
                    response.once("close", finish);
                    void hold.released.then(finish);
                  });
              } finally {
                hold.waiting--;
              }
              if (response.destroyed) return;
            }
            if (rejectPushes) {
              const entry = {
                method,
                path: requestPath,
                body: null,
                status: 200,
                fault: "reject-push",
              };
              faultRequests.push(entry);
            }
          }
          await serveGit(
            request,
            response,
            bareRepository,
            address.port,
            gitRoute,
            startedAt,
            errors,
            options.additionalPushTokens ?? [],
            memberAccess,
          );
          return;
        }

        const rawBody = await readRequestBody(request);
        let body: FakeGitLabBody = null;
        if (rawBody.length > 0) {
          try {
            body = JSON.parse(rawBody) as FakeGitLabBody;
          } catch {
            record(method, requestPath, rawBody, 400, response, { message: "Invalid JSON" });
            return;
          }
        }

        if (method === "GET" && request.headers["private-token"] === FAKE_GITLAB_BOT_TOKEN) {
          const address = server.address();
          const port = address == null || typeof address === "string" ? 0 : address.port;
          const answer = botAnswer(
            requestPath,
            `https://127.0.0.1:${String(port)}/fixture/repository`,
          );
          record(
            method,
            requestPath,
            body,
            answer ? 200 : 404,
            response,
            answer ?? { message: "404 Not found" },
            answer === null,
          );
          return;
        }

        if (
          method === "GET" &&
          (requestPath === PROJECT_API_PATH ||
            requestPath === "/api/v4/user" ||
            requestPath === "/api/v4/personal_access_tokens/self")
        ) {
          if (!hasPrivateToken(request)) {
            record(method, requestPath, body, 401, response, { message: "Invalid setup token" });
            return;
          }
          const value =
            requestPath === PROJECT_API_PATH
              ? {
                  id: 1,
                  path_with_namespace: "fixture/repository",
                  web_url: repoUrl,
                  default_branch: "main",
                  archived: false,
                  repository_access_level: "private",
                  namespace: { id: 7, full_path: "fixture", kind: "group", parent_id: null },
                }
              : requestPath === "/api/v4/user"
                ? {
                    id: 1,
                    username: "fixture-owner",
                    email: "fixture-owner@unc.invalid",
                    bot: false,
                  }
                : {
                    user_id: 1,
                    active: true,
                    revoked: false,
                    expires_at: null,
                    scopes: ["api", "write_repository"],
                  };
          record(method, requestPath, body, 200, response, value);
          return;
        }

        const member = new RegExp(`^${PROJECT_API_PATH}/members/(?:all/)?([1-9][0-9]*)$`).exec(
          requestPath,
        );
        if (method === "GET" && member) {
          if (!hasPrivateToken(request)) {
            record(
              method,
              requestPath,
              body,
              401,
              response,
              { message: "Invalid permission token" },
              true,
            );
            return;
          }
          const accessLevel = memberAccess.get(member[1] ?? "");
          record(
            method,
            requestPath,
            body,
            accessLevel === undefined ? 404 : 200,
            response,
            accessLevel === undefined
              ? { message: "Member not found" }
              : {
                  id: Number(member[1]),
                  access_level: accessLevel,
                  state: "active",
                  created_at: "2020-01-01T00:00:00.000Z",
                  expires_at: null,
                },
            accessLevel === undefined,
          );
          return;
        }

        if (method === "GET" && requestPath === `${PROJECT_API_PATH}/push_rule`) {
          if (!hasPrivateToken(request)) {
            record(method, requestPath, body, 401, response, {
              message: "Invalid branch rule token",
            });
            return;
          }
          record(
            method,
            requestPath,
            body,
            requiredCommitSigning === null ? 403 : 200,
            response,
            requiredCommitSigning === null
              ? { message: "Signing policy is not visible" }
              : { reject_unsigned_commits: requiredCommitSigning },
            false,
            requiredCommitSigning === null ? "push-rule-not-visible" : undefined,
          );
          return;
        }

        if (
          (method === "GET" && requestPath.startsWith(`${BRANCHES_PATH}/`)) ||
          (method === "POST" && requestPath === BRANCHES_PATH)
        ) {
          if (!hasPrivateToken(request)) {
            record(method, requestPath, body, 401, response, { message: "Invalid branch token" });
            return;
          }
          if (method === "GET") {
            const name = decodeURIComponent(requestPath.slice(BRANCHES_PATH.length + 1));
            const head = branchHead(name);
            record(
              method,
              requestPath,
              body,
              head ? 200 : 404,
              response,
              head ? { name, commit: { id: head } } : { message: "404 Branch Not Found" },
              !head,
            );
            return;
          }
          if (
            body == null ||
            Array.isArray(body) ||
            typeof body !== "object" ||
            typeof body.branch !== "string" ||
            typeof body.ref !== "string" ||
            !(/^[0-9a-f]{40}$/.test(body.ref)
              ? spawnSync("git", ["-C", bareRepository, "cat-file", "-t", body.ref], {
                  encoding: "utf8",
                }).stdout.trim() === "commit"
              : branchHead(body.ref))
          ) {
            record(method, requestPath, body, 400, response, {
              message: "Invalid branch creation",
            });
            return;
          }
          await runCommand(
            "git",
            ["--git-dir", bareRepository, "check-ref-format", `refs/heads/${body.branch}`],
            startedAt,
          );
          await runCommand(
            "git",
            [
              "--git-dir",
              bareRepository,
              "branch",
              "--",
              body.branch,
              /^[0-9a-f]{40}$/.test(body.ref) ? body.ref : `refs/heads/${body.ref}`,
            ],
            startedAt,
          );
          const head = branchHead(body.branch);
          if (!head) throw new Error("Created branch has no bare-repo ref");
          record(method, requestPath, body, 201, response, {
            name: body.branch,
            commit: { id: head },
          });
          return;
        }

        if (method === "GET" && new URL(requestPath, "https://127.0.0.1").pathname === HOOKS_PATH) {
          if (!hasPrivateToken(request) || body !== null) {
            record(method, requestPath, body, 401, response, {
              message: "Invalid webhook listing",
            });
          } else {
            record(method, requestPath, body, 200, response, [...hooks.values()].map(webhookView));
          }
          return;
        }

        if (
          (method === "POST" && requestPath === HOOKS_PATH) ||
          (method === "PUT" && HOOK_PATH.test(requestPath))
        ) {
          if (
            !hasPrivateToken(request) ||
            request.headers["content-type"] !== "application/json" ||
            !isWebhookBody(body)
          ) {
            record(method, requestPath, body, 400, response, {
              message: "Invalid webhook request",
            });
            return;
          }
          const id = method === "POST" ? nextHookId++ : Number(requestPath.split("/").at(-1));
          const previous = hooks.get(id);
          if (method === "PUT" && !previous) {
            record(method, requestPath, body, 404, response, { message: "Webhook missing" });
            return;
          }
          const hook: FakeGitLabWebhook = {
            id,
            url: body.url as string,
            ...(typeof body.name === "string"
              ? { name: body.name }
              : previous?.name
                ? { name: previous.name }
                : {}),
            events: Object.fromEntries(
              WEBHOOK_EVENTS.map((event) => [event, body[event] === true]),
            ),
            ...(previous?.token ? { token: previous.token } : {}),
            ...(previous?.signingToken ? { signingToken: previous.signingToken } : {}),
          };
          if (typeof body.token === "string") hook.token = body.token;
          if (typeof body.signing_token === "string" && options.signingTokens !== false)
            hook.signingToken = body.signing_token;
          hooks.set(id, hook);
          if (method === "POST" && pendingWebhookHold) {
            const hold = pendingWebhookHold;
            pendingWebhookHold = undefined;
            hold.enter({ ...hook, events: { ...hook.events } });
            await hold.released;
          }
          record(
            method,
            requestPath,
            body,
            method === "POST" ? 201 : 200,
            response,
            webhookView(hook),
          );
          return;
        }

        if (method === "GET" && HOOK_PATH.test(requestPath)) {
          const hook = hooks.get(Number(requestPath.split("/").at(-1)));
          if (!hasPrivateToken(request) || body !== null) {
            record(method, requestPath, body, 401, response, { message: "Invalid webhook read" });
          } else if (hook) record(method, requestPath, body, 200, response, webhookView(hook));
          else record(method, requestPath, body, 404, response, { message: "Webhook missing" });
          return;
        }

        if (method === "DELETE" && HOOK_PATH.test(requestPath)) {
          if (!hasPrivateToken(request) || body !== null) {
            record(method, requestPath, body, 400, response, {
              message: "Invalid webhook deletion",
            });
            return;
          }
          const deleted = hooks.delete(Number(requestPath.split("/").at(-1)));
          record(
            method,
            requestPath,
            body,
            deleted ? 204 : 404,
            response,
            deleted ? undefined : { message: "Webhook missing" },
            !deleted,
          );
          return;
        }

        const pinnedTree = /^ref=([0-9a-f]{40})&recursive=true&per_page=100&page=1$/.exec(
          requestPath.startsWith(PROJECT_API_PATH + "/repository/tree?")
            ? (requestPath.split("?")[1] ?? "")
            : "",
        )?.[1];
        if (method === "GET" && (TREE_PATHS.has(requestPath) || pinnedTree)) {
          if (!hasPrivateToken(request) || body !== null) {
            record(method, requestPath, body, 400, response, { message: "Invalid tree request" });
            return;
          }
          const paths = pinnedTree
            ? (
                await runCommand(
                  "git",
                  ["-C", bareRepository, "ls-tree", "-r", "--name-only", pinnedTree],
                  startedAt,
                )
              )
                .split("\n")
                .filter(Boolean)
            : [];
          response.setHeader("x-next-page", "");
          record(
            method,
            requestPath,
            body,
            200,
            response,
            paths.map((path) => ({ type: "blob", path })),
          );
          return;
        }

        const browse = browseList(requestPath);
        if (method === "GET" && browse) {
          if (!hasPrivateToken(request) || body !== null) {
            record(method, requestPath, body, 400, response, { message: "Invalid item list" });
            return;
          }
          const { kind, url } = browse;
          const state = url.searchParams.get("state");
          const search = url.searchParams.get("search")?.toLowerCase();
          const page = Number(url.searchParams.get("page"));
          const rows =
            kind === "issue"
              ? issues
                  .filter((issue) => !issue.confidential)
                  .map((issue) => ({ ...FIXTURE_ITEM_METADATA, ...issue }))
              : mergeRequests.map(mergeRequestView);
          const matches = rows.filter(
            (row) =>
              (state === "all" || row.state === state) &&
              (!search || row.title.toLowerCase().includes(search)),
          );
          response.setHeader("x-next-page", matches.length > page * 50 ? String(page + 1) : "");
          record(
            method,
            requestPath,
            body,
            200,
            response,
            matches.slice((page - 1) * 50, page * 50),
          );
          return;
        }

        const issueLookup = new RegExp(`^${PROJECT_API_PATH}/issues/([1-9][0-9]*)$`).exec(
          requestPath,
        );
        if (method === "GET" && issueLookup) {
          const issue = issues.find((row) => row.iid === Number(issueLookup[1]));
          if (!hasPrivateToken(request) || body !== null || !issue) {
            record(method, requestPath, body, issue ? 400 : 404, response, {
              message: "404 Issue Not Found",
            });
            return;
          }
          record(method, requestPath, body, 200, response, { ...FIXTURE_ITEM_METADATA, ...issue });
          return;
        }

        const discussionLookup = new RegExp(
          `^${PROJECT_API_PATH}/(issues|merge_requests)/([1-9][0-9]*)/discussions\\?per_page=100&page=([1-9][0-9]*)$`,
        ).exec(requestPath);
        if (method === "GET" && discussionLookup) {
          const kind = discussionLookup[1] === "issues" ? "issue" : "mr";
          const iid = Number(discussionLookup[2]);
          const exists =
            kind === "issue"
              ? issues.some((row) => row.iid === iid)
              : mergeRequests.some((row) => row.iid === iid);
          if (!hasPrivateToken(request) || body !== null || !exists) {
            record(method, requestPath, body, exists ? 400 : 404, response, {
              message: "Invalid discussion lookup",
            });
            return;
          }
          const page = Number(discussionLookup[3]);
          const rows = discussions.get(`${kind}:${String(iid)}`) ?? [];
          response.setHeader("x-next-page", rows.length > page * 100 ? String(page + 1) : "");
          record(
            method,
            requestPath,
            body,
            200,
            response,
            rows.slice((page - 1) * 100, page * 100),
          );
          return;
        }

        if (method === "GET" && requestPath.startsWith(`${MERGE_REQUESTS_PATH}?`)) {
          const url = new URL(requestPath, "https://127.0.0.1");
          const state = url.searchParams.get("state");
          const keys = [...url.searchParams.keys()];
          const recovery =
            state === "all" &&
            url.searchParams.get("per_page") === "25" &&
            url.searchParams.get("order_by") === "created_at" &&
            url.searchParams.get("sort") === "desc" &&
            !!url.searchParams.get("source_branch") &&
            /^[1-9][0-9]*$/.test(url.searchParams.get("page") ?? "") &&
            keys.length === 6;
          const allowed = [
            "state",
            "per_page",
            "source_branch",
            "target_branch",
            "page",
            "with_merge_status_recheck",
          ];
          if (
            !hasPrivateToken(request) ||
            body !== null ||
            !["all", "opened"].includes(state ?? "") ||
            (!recovery &&
              (url.searchParams.get("per_page") !== "100" ||
                !url.searchParams.get("target_branch") ||
                keys.some((key) => !allowed.includes(key)))) ||
            (state === "all" && !url.searchParams.get("source_branch"))
          ) {
            record(method, requestPath, body, 400, response, {
              message: "Invalid merge request list",
            });
            return;
          }
          const matches = mergeRequests.filter(
            (mr) =>
              (recovery || mr.target_branch === url.searchParams.get("target_branch")) &&
              (!url.searchParams.has("source_branch") ||
                mr.source_branch === url.searchParams.get("source_branch")) &&
              (state !== "opened" || mergeRequestView(mr).state === "opened"),
          );
          const affected = matches.some(
            (mr) => hiddenCreated.has(mr.iid) || hiddenMerged.has(mr.iid),
          );
          const page = Number(url.searchParams.get("page") ?? "1");
          const visible = matches.filter((mr) => !hiddenCreated.has(mr.iid));
          // Creation order is monotonic by iid, including ties on created_at.
          if (recovery) visible.reverse();
          const size = recovery ? 25 : 100;
          response.setHeader("x-next-page", visible.length > page * size ? String(page + 1) : "");
          record(
            method,
            requestPath,
            body,
            200,
            response,
            visible.slice((page - 1) * size, page * size).map(mergeRequestView),
            false,
            affected ? "hidden-mr-status" : undefined,
          );
          return;
        }

        const mergeRequestLookup = new RegExp(
          `^${MERGE_REQUESTS_PATH}/([1-9][0-9]*)(?:\\?with_merge_status_recheck=true)?$`,
        ).exec(requestPath);
        if (method === "PUT" && mergeRequestLookup) {
          if (!hasPrivateToken(request) || request.headers["content-type"] !== "application/json") {
            record(method, requestPath, body, 401, response, { message: "Invalid update token" });
            return;
          }
          if (
            body === null ||
            typeof body !== "object" ||
            Array.isArray(body) ||
            Object.keys(body).length === 0 ||
            Object.entries(body).some(
              ([key, value]) =>
                !["title", "description"].includes(key) || typeof value !== "string",
            )
          ) {
            record(method, requestPath, body, 400, response, {
              message: "Invalid merge request update",
            });
            return;
          }
          const mr = mergeRequests.find((row) => row.iid === Number(mergeRequestLookup[1]));
          if (!mr) {
            record(method, requestPath, body, 404, response, {
              message: "Merge request does not exist",
            });
            return;
          }
          if (typeof body.title === "string") mr.title = body.title;
          if (typeof body.description === "string") mr.description = body.description;
          record(method, requestPath, body, 200, response, mergeRequestView(mr));
          return;
        }
        if (method === "GET" && mergeRequestLookup) {
          if (!hasPrivateToken(request) || body !== null) {
            record(method, requestPath, body, 400, response, {
              message: "Invalid merge request lookup",
            });
            return;
          }
          if (statusReadsFail) {
            record(
              method,
              requestPath,
              body,
              503,
              response,
              { message: "Status reads held" },
              false,
              "fail-status-read",
            );
            return;
          }
          const mr = mergeRequests.find((row) => row.iid === Number(mergeRequestLookup[1]));
          if (!mr) {
            record(method, requestPath, body, 404, response, {
              message: "Merge request does not exist",
            });
            return;
          }
          record(
            method,
            requestPath,
            body,
            200,
            response,
            mergeRequestView(mr),
            false,
            hiddenMerged.has(mr.iid) ? "hidden-merged-status" : undefined,
          );
          return;
        }

        const noteTarget = new RegExp(`^${MERGE_REQUESTS_PATH}/([1-9][0-9]*)/notes$`).exec(
          requestPath,
        );
        if (method === "POST" && noteTarget) {
          if (
            !hasPrivateToken(request) ||
            body === null ||
            typeof body !== "object" ||
            Array.isArray(body) ||
            Object.keys(body).join(",") !== "body" ||
            typeof body.body !== "string" ||
            body.body.length === 0
          ) {
            record(method, requestPath, body, 400, response, { message: "Invalid note" });
            return;
          }
          if (!mergeRequests.some((mr) => mr.iid === Number(noteTarget[1]))) {
            record(method, requestPath, body, 404, response, { message: "Merge request missing" });
            return;
          }
          const note = { id: nextNoteId++, mr: Number(noteTarget[1]), body: body.body };
          notes.set(note.id, note);
          record(method, requestPath, body, 201, response, {
            id: note.id,
            body: body.body,
            author: { id: 1, username: "fixture-owner" },
          });
          return;
        }

        const noteLookup = new RegExp(
          `^${MERGE_REQUESTS_PATH}/([1-9][0-9]*)/notes/([1-9][0-9]*)$`,
        ).exec(requestPath);
        if (noteLookup && ["GET", "PUT", "DELETE"].includes(method)) {
          if (!hasPrivateToken(request)) {
            record(method, requestPath, body, 401, response, { message: "Invalid note token" });
            return;
          }
          const note = notes.get(Number(noteLookup[2]));
          if (!note || note.mr !== Number(noteLookup[1])) {
            record(method, requestPath, body, 404, response, { message: "Note missing" });
            return;
          }
          if (method === "PUT") {
            if (
              body === null ||
              typeof body !== "object" ||
              Array.isArray(body) ||
              Object.keys(body).join(",") !== "body" ||
              typeof body.body !== "string" ||
              body.body.length === 0
            ) {
              record(method, requestPath, body, 400, response, { message: "Invalid note update" });
              return;
            }
            note.body = body.body;
          } else if (body !== null) {
            record(method, requestPath, body, 400, response, { message: "Unexpected note body" });
            return;
          }
          if (method === "DELETE") {
            notes.delete(note.id);
            record(method, requestPath, body, 204, response);
          } else
            record(method, requestPath, body, 200, response, {
              id: note.id,
              body: note.body,
              author: { id: 1, username: "fixture-owner" },
            });
          return;
        }

        if (method === "GET" && requestPath.startsWith(`${PROJECT_API_PATH}/pipelines?`)) {
          const url = new URL(requestPath, "https://127.0.0.1");
          const sha = url.searchParams.get("sha") ?? "";
          if (
            !hasPrivateToken(request) ||
            body !== null ||
            !/^[a-f0-9]{40}$/.test(sha) ||
            url.searchParams.get("order_by") !== "id" ||
            url.searchParams.get("sort") !== "desc" ||
            url.searchParams.get("per_page") !== "100" ||
            [...url.searchParams.keys()].some(
              (key) => !["sha", "order_by", "sort", "per_page", "page"].includes(key),
            )
          ) {
            record(method, requestPath, body, 400, response, { message: "Invalid pipeline list" });
            return;
          }
          const page = Number(url.searchParams.get("page") ?? "1");
          const matches = [...pipelines.values()]
            .filter((fixture) => fixture.sha === sha)
            .sort((a, b) => b.id - a.id);
          response.setHeader("x-next-page", matches.length > page * 100 ? String(page + 1) : "");
          record(
            method,
            requestPath,
            body,
            200,
            response,
            matches.slice((page - 1) * 100, page * 100).map(pipelineView),
          );
          return;
        }

        const pipelineDetail = new RegExp(`^${PROJECT_API_PATH}/pipelines/([1-9][0-9]*)$`).exec(
          requestPath,
        );
        if (method === "GET" && pipelineDetail && hasPrivateToken(request) && body === null) {
          const fixture = pipelines.get(Number(pipelineDetail[1]));
          record(
            method,
            requestPath,
            body,
            fixture ? 200 : 404,
            response,
            fixture ? { ...pipelineView(fixture), tag: false } : { message: "404 Not found" },
          );
          return;
        }

        const commit = new RegExp(`^${PROJECT_API_PATH}/repository/commits/([a-f0-9]{40})$`).exec(
          requestPath,
        );
        if (method === "GET" && commit && hasPrivateToken(request) && body === null) {
          const sha = commit[1] ?? "";
          const parents = spawnSync(
            "git",
            ["-C", bareRepository, "show", "-s", "--format=%P", sha],
            { encoding: "utf8" },
          );
          if (parents.error) throw parents.error;
          record(
            method,
            requestPath,
            body,
            parents.status === 0 ? 200 : 404,
            response,
            parents.status === 0
              ? { id: sha, parent_ids: parents.stdout.trim().split(" ").filter(Boolean) }
              : { message: "404 Commit Not Found" },
          );
          return;
        }

        const jobLookup = new RegExp(`^${PROJECT_API_PATH}/jobs/([1-9][0-9]*)(/trace)?$`).exec(
          requestPath,
        );
        const pipelineLookup = new RegExp(
          `^${PROJECT_API_PATH}/pipelines/([1-9][0-9]*)/(jobs|bridges|test_report_summary|test_report)(?:\\?.*)?$`,
        ).exec(requestPath);
        if (method === "GET" && (jobLookup || pipelineLookup)) {
          if (!hasPrivateToken(request) || body !== null) {
            record(method, requestPath, body, 401, response, { message: "Invalid CI token" });
            return;
          }
          if (jobLookup) {
            const fixture = [...pipelines.values()].find((p) =>
              p.jobs.some((job) => job.id === Number(jobLookup[1])),
            );
            const job = fixture?.jobs.find((job) => job.id === Number(jobLookup[1]));
            if (fixture && job) {
              if (jobLookup[2] && pendingTraceHold) {
                const hold = pendingTraceHold;
                pendingTraceHold = undefined;
                hold.enter();
                try {
                  if (!response.destroyed)
                    await new Promise<void>((resolve) => {
                      const finish = () => {
                        response.off("close", finish);
                        resolve();
                      };
                      response.once("close", finish);
                      void hold.released.then(finish);
                    });
                } finally {
                  hold.release();
                }
                if (response.destroyed) return;
              }
              if (jobLookup[2]) {
                requests.push({ method, path: request.url ?? requestPath, body, status: 200 });
                response.writeHead(200, { "content-type": "text/plain" });
                response.end(job.trace ?? `Job ${job.name}: ${job.status}\n`);
              } else
                record(method, requestPath, body, 200, response, {
                  ...job,
                  pipeline: { id: fixture.id },
                });
              return;
            }
          } else if (pipelineLookup) {
            const fixture = pipelines.get(Number(pipelineLookup[1]));
            if (fixture) {
              const url = new URL(requestPath, "https://127.0.0.1");
              const page = Number(url.searchParams.get("page") ?? "1");
              const jobs = pipelineLookup[2] === "jobs";
              response.setHeader(
                "x-next-page",
                jobs && fixture.jobs.length > page * 100 ? String(page + 1) : "",
              );
              record(
                method,
                requestPath,
                body,
                200,
                response,
                jobs
                  ? fixture.jobs.slice((page - 1) * 100, page * 100)
                  : pipelineLookup[2] === "bridges"
                    ? []
                    : { test_suites: [] },
              );
              return;
            }
          }
          record(method, requestPath, body, 404, response, {
            message: "CI fixture does not exist",
          });
          return;
        }

        const mergeRequestMerge = new RegExp(`^${MERGE_REQUESTS_PATH}/([1-9][0-9]*)/merge$`).exec(
          requestPath,
        );
        if (method === "PUT" && mergeRequestMerge) {
          if (
            !hasPrivateToken(request) ||
            request.headers["content-type"] !== "application/json" ||
            body == null ||
            typeof body !== "object" ||
            Array.isArray(body) ||
            Object.keys(body).join(",") !== "sha" ||
            typeof body.sha !== "string"
          ) {
            record(method, requestPath, body, 400, response, {
              message: "Invalid merge request merge",
            });
            return;
          }
          const mergeRequest = mergeRequests.find(
            (row) => row.iid === Number(mergeRequestMerge[1]),
          );
          if (!mergeRequest) {
            record(method, requestPath, body, 404, response, {
              message: "Merge request does not exist",
            });
            return;
          }
          const sourceHead = branchHead(mergeRequest.source_branch);
          const targetHead = branchHead(mergeRequest.target_branch);
          if (!sourceHead || !targetHead || body.sha !== sourceHead) {
            record(method, requestPath, body, 409, response, {
              message: "Merge request head changed",
            });
            return;
          }
          if (mergeRefusal) {
            const refusal = mergeRefusal;
            mergeRefusal = null;
            record(
              method,
              requestPath,
              body,
              refusal.status,
              response,
              { message: refusal.message },
              false,
              "refuse-merge",
            );
            return;
          }
          await mergeOnProvider(mergeRequest.iid);
          if (dropMerge) {
            dropMerge = false;
            hiddenMerged.add(mergeRequest.iid);
            loseResponse(method, requestPath, body, response, "drop-merge-response");
            return;
          }
          record(method, requestPath, body, 200, response, mergeRequestView(mergeRequest));
          return;
        }

        if (method === "POST" && requestPath === MERGE_REQUESTS_PATH) {
          if (
            !hasPrivateToken(request) ||
            request.headers["content-type"] !== "application/json" ||
            !isMergeRequestBody(body)
          ) {
            record(method, requestPath, body, 400, response, {
              message: "Invalid merge request creation",
            });
            return;
          }
          const sourceBranch = body.source_branch as string;
          const targetBranch = body.target_branch as string;
          const refuseDuplicate = () => {
            if (
              !mergeRequests.some(
                (mr) =>
                  mr.state === "opened" &&
                  mr.source_branch === sourceBranch &&
                  mr.target_branch === targetBranch,
              )
            )
              return false;
            record(
              method,
              requestPath,
              body,
              409,
              response,
              {
                message: "Another open merge request already exists for this source branch",
              },
              true,
            );
            return true;
          };
          if (refuseDuplicate()) return;
          let sha: string;
          try {
            sha = await runCommand(
              "git",
              [
                "-C",
                bareRepository,
                "rev-parse",
                "--verify",
                `refs/heads/${sourceBranch}^{commit}`,
              ],
              startedAt,
            );
          } catch {
            record(method, requestPath, body, 422, response, {
              message: `Source branch does not exist: ${sourceBranch}`,
            });
            return;
          }
          if (refuseDuplicate()) return;
          const mergeRequest: FakeGitLabMergeRequest = {
            title: body.title as string,
            description: typeof body.description === "string" ? body.description : "",
            id: 9001 + mergeRequests.length,
            iid: 1 + mergeRequests.length,
            web_url: `${repoUrl}/-/merge_requests/${String(1 + mergeRequests.length)}`,
            sha,
            state: "opened",
            merge_commit_sha: null,
            merged_at: null,
            source_branch: sourceBranch,
            target_branch: targetBranch,
          };
          mergeRequests.push(mergeRequest);
          if (dropCreate) {
            dropCreate = false;
            hiddenCreated.add(mergeRequest.iid);
            loseResponse(method, requestPath, body, response, "drop-create-response");
            return;
          }
          record(method, requestPath, body, 201, response, mergeRequestView(mergeRequest));
          return;
        }

        record(method, requestPath, body, 500, response, {
          message: "Unexpected fake GitLab request",
        });
      })().catch((error) => {
        const err = error instanceof Error ? error : new Error(String(error));
        errors.push(err);
        if (!response.headersSent) {
          requests.push({
            method: request.method ?? "GET",
            path: request.url ?? "",
            body: null,
            status: 500,
          });
          response.writeHead(500, { "content-type": "application/json" });
        }
        if (!response.writableEnded) response.end(JSON.stringify({ message: "Fake GitLab error" }));
      });
    });

    server.on("clientError", (error, socket) => {
      const detail = error as Error & { code?: string; bytesParsed?: number; rawPacket?: Buffer };
      transportEvents.push({
        event: "client-error",
        socketId: socketId(socket),
        message: error.message,
        code: detail.code ?? null,
        bytesParsed: detail.bytesParsed ?? null,
        rawPacketHex: detail.rawPacket?.toString("hex") ?? null,
        bytesRead:
          "bytesRead" in socket && typeof socket.bytesRead === "number" ? socket.bytesRead : null,
        bytesWritten:
          "bytesWritten" in socket && typeof socket.bytesWritten === "number"
            ? socket.bytesWritten
            : null,
      });
      // A TLS preconnect may close before sending any HTTP bytes. Keep its
      // transport evidence without classifying it as a failed provider request.
      const emptyReset =
        detail.code === "ECONNRESET" &&
        "bytesRead" in socket &&
        socket.bytesRead === 0 &&
        "bytesWritten" in socket &&
        socket.bytesWritten === 0 &&
        !requestSockets.has(socket);
      if (!emptyReset) errors.push(error);
      if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    });
    server.on("error", (error) => errors.push(error));

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const address = server.address();
    if (address == null || typeof address === "string") {
      server.close();
      throw new Error("Fake GitLab did not bind a TCP port");
    }

    const repoUrl = `https://127.0.0.1:${String(address.port)}/fixture/repository`;
    return {
      repoUrl,
      requests,
      setRequiredCommitSigning: (required) => {
        requiredCommitSigning = required;
      },
      transportEvents,
      registeredWebhook: (pathname) => {
        const hook = [...hooks.values()].find((hook) => new URL(hook.url).pathname === pathname);
        return hook ? { ...hook, events: { ...hook.events } } : null;
      },
      faultRequests,
      receivePackAttempts,
      holdNextWebhookRegistration: () => {
        if (webhookHoldReleases.size)
          throw new Error("A webhook registration hold is already armed");
        const entered = Promise.withResolvers<FakeGitLabWebhook>();
        const resumed = Promise.withResolvers<boolean>();
        const release = () => {
          if (!webhookHoldReleases.delete(release)) return;
          if (pendingWebhookHold?.released === resumed.promise) pendingWebhookHold = undefined;
          resumed.resolve(true);
        };
        webhookHoldReleases.add(release);
        pendingWebhookHold = { enter: entered.resolve, released: resumed.promise };
        return { entered: entered.promise, release };
      },
      holdNextUploadPack: () => {
        if (uploadHoldReleases.size) throw new Error("An upload-pack hold is already armed");
        let enter!: () => void;
        let resume!: () => void;
        const entered = new Promise<void>((resolve) => {
          enter = resolve;
        });
        const released = new Promise<void>((resolve) => {
          resume = resolve;
        });
        const release = () => {
          if (!uploadHoldReleases.delete(release)) return;
          if (pendingUploadHold?.released === released) pendingUploadHold = undefined;
          resume();
        };
        uploadHoldReleases.add(release);
        pendingUploadHold = { enter, released, release };
        return { entered, release };
      },
      holdNextJobTrace: () => {
        if (traceHoldReleases.size) throw new Error("A job trace hold is already armed");
        let enter!: () => void;
        let resume!: () => void;
        const entered = new Promise<void>((resolve) => {
          enter = resolve;
        });
        const released = new Promise<void>((resolve) => {
          resume = resolve;
        });
        const release = () => {
          if (!traceHoldReleases.delete(release)) return;
          if (pendingTraceHold?.released === released) pendingTraceHold = undefined;
          resume();
        };
        traceHoldReleases.add(release);
        pendingTraceHold = { enter, released, release };
        return { entered, release };
      },
      failNextUploadPacks: (count) => {
        failingUploadPacks = count;
      },
      holdNextPush: () => {
        if (pushHoldReleases.size) throw new Error("An authenticated push hold is already armed");
        let enter!: () => void;
        let resume!: () => void;
        const entered = new Promise<void>((resolve) => {
          enter = resolve;
        });
        const released = new Promise<void>((resolve) => {
          resume = resolve;
        });
        const release = () => {
          if (!pushHoldReleases.delete(release)) return;
          if (pendingPushHold?.released === released) pendingPushHold = undefined;
          resume();
        };
        pushHoldReleases.add(release);
        const hold = { enter, released, waiting: 0 };
        pendingPushHold = hold;
        return { entered, release, waiting: () => hold.waiting };
      },
      rejectPushes: () => {
        rejectPushes = true;
        writeFileSync(
          path.join(bareRepository, "hooks", "pre-receive"),
          "#!/bin/sh\necho 'Publication push rejected by fixture' >&2\nexit 1\n",
          { mode: 0o755 },
        );
      },
      allowPushes: () => {
        rejectPushes = false;
        rmSync(path.join(bareRepository, "hooks", "pre-receive"), { force: true });
      },
      dropNextCreateResponse: () => {
        dropCreate = true;
      },
      revealCreatedMergeRequest: () => {
        hiddenCreated.clear();
      },
      setMergeability: (iid, override) => {
        getMergeRequest(iid);
        if (override) mergeability.set(iid, { ...override });
        else mergeability.delete(iid);
      },
      resetMergeability: (iid) => {
        mergeability.delete(iid);
      },
      refuseNextMerge: (refusal) => {
        mergeRefusal = { ...refusal };
      },
      dropNextMergeResponse: () => {
        dropMerge = true;
      },
      revealMergedStatus: () => {
        hiddenMerged.clear();
      },
      failStatusReads: () => {
        statusReadsFail = true;
      },
      restoreStatusReads: () => {
        statusReadsFail = false;
      },
      setMemberAccessLevel: (userId, accessLevel) => {
        if (!/^[1-9][0-9]*$/.test(userId) || ![0, 5, 10, 15, 20, 30, 40, 50].includes(accessLevel))
          throw new Error("Invalid fixture GitLab member permission");
        memberAccess.set(userId, accessLevel);
      },
      setPipeline: (fixture) => {
        pipeline = structuredClone(fixture);
        pipelines.set(pipeline.id, pipeline);
        return structuredClone(pipeline);
      },
      pipeline: () => (pipeline ? structuredClone(pipeline) : null),
      mergeRequest: (iid) => ({ ...getMergeRequest(iid) }),
      seedIssues: (seeds) =>
        seeds.map((seed) => {
          const iid = issues.length + 1;
          issues.push({
            id: 5000 + iid,
            iid,
            title: seed.title,
            description: seed.description ?? "",
            state: seed.state ?? "opened",
            confidential: seed.confidential ?? false,
            web_url: `${repoUrl}/-/issues/${String(iid)}`,
          });
          return iid;
        }),
      seedDiscussionNote: (target, note) => {
        const key = `${target.kind}:${String(target.iid)}`;
        const id = nextDiscussionNoteId++;
        discussions.set(key, [
          ...(discussions.get(key) ?? []),
          {
            id: `discussion-${String(id)}`,
            individual_note: true,
            notes: [
              {
                id,
                body: note.body,
                system: false,
                internal: false,
                author: { id: 2, username: note.author, bot: false },
                created_at: "2026-01-07T09:00:00Z",
              },
            ],
          },
        ]);
      },
      mergeOnProvider,
      advanceMain,
      seedBranch,
      advanceBranch,
      remoteRefs,
      branchHead,
      branchContainsCommit: (branch, sha) => {
        const result = spawnSync(
          "git",
          ["--git-dir", bareRepository, "merge-base", "--is-ancestor", sha, `refs/heads/${branch}`],
          { encoding: "utf8" },
        );
        if (result.error) throw result.error;
        if (result.status !== 0 && result.status !== 1) throw new Error(result.stderr);
        return result.status === 0;
      },
      mergeRequestState: (iid) => mergeRequests.find((row) => row.iid === iid)?.state ?? null,
      assertNoErrors: () => {
        if (errors.length === 0) return;
        throw new AggregateError(errors, errors.map((error) => error.message).join("\n"));
      },
      close: () =>
        new Promise<void>((resolve, reject) => {
          for (const release of pushHoldReleases) release();
          for (const release of uploadHoldReleases) release();
          for (const release of webhookHoldReleases) release();
          server.close((error) => {
            rmSync(root, { recursive: true, force: true });
            if (error) reject(error);
            else resolve();
          });
        }),
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
