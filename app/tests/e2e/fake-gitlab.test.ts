import { connect } from "node:tls";
import { createConnection } from "node:net";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent, ProxyAgent, request } from "undici";
import { X509Certificate } from "node:crypto";
import { verifyGitlabWebhook } from "@/server/api/gitlab-webhook-signature";
import { createGitLabWebhooks } from "../../e2e/helpers/gitlab-webhooks";
import { startGithubGitProxy } from "../../e2e/harness/github-git-proxy";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createFakeGitLabCertificateAuthority,
  ensureFakeGitLabCertificateAuthority,
  FAKE_GITLAB_CA_DIRECTORY_ENV,
  startFakeGitLabProvider,
  type FakeGitLabProvider,
} from "../../e2e/helpers/fake-gitlab";

const PROJECT_PATH = "/api/v4/projects/fixture%2Frepository";
const PRIVATE_TOKEN = "loopback-fixture-token";
const startedAt = Date.now();

function fingerprint(certificatePath: string): string {
  return new X509Certificate(readFileSync(certificatePath)).fingerprint256;
}

describe("fake GitLab certificate authority", () => {
  it("reuses the valid CA stored for a server", () => {
    const root = mkdtempSync(path.join(tmpdir(), "unc-fake-gitlab-stable-ca-"));
    const directory = path.join(root, "server.gitlab-ca");
    try {
      const first = ensureFakeGitLabCertificateAuthority(directory);
      const firstCertificate = readFileSync(first.certificatePath);
      const second = ensureFakeGitLabCertificateAuthority(directory);

      expect(second).toEqual(first);
      expect(readFileSync(second.certificatePath)).toEqual(firstCertificate);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("mints a new CA after the stored certificate expires", () => {
    const root = mkdtempSync(path.join(tmpdir(), "unc-fake-gitlab-expired-ca-"));
    const directory = path.join(root, "server.gitlab-ca");
    try {
      const first = ensureFakeGitLabCertificateAuthority(directory);
      const firstFingerprint = fingerprint(first.certificatePath);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 3 * 24 * 60 * 60 * 1000);

      const replacement = ensureFakeGitLabCertificateAuthority(directory);

      expect(fingerprint(replacement.certificatePath)).not.toBe(firstFingerprint);
    } finally {
      vi.useRealTimers();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function runGit(args: string[], environment: Partial<NodeJS.ProcessEnv> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      env: { ...process.env, GIT_SSL_NO_VERIFY: "1", GIT_TERMINAL_PROMPT: "0", ...environment },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const log = (chunk: Buffer) => {
      const offset = String(Date.now() - startedAt).padStart(5, "0");
      for (const line of chunk.toString("utf8").split(/\r?\n/)) {
        if (line) console.log(`[+${offset}ms][git-provider] ${line}`);
      }
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
      log(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr.push(chunk);
      log(chunk);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve(Buffer.concat(stdout).toString("utf8").trim());
      else
        reject(
          new Error(`git ${args.join(" ")} failed: ${Buffer.concat(stderr).toString("utf8")}`),
        );
    });
  });
}

describe("fake GitLab provider", () => {
  let provider: FakeGitLabProvider | undefined;
  let caDirectory: string;
  let dispatcher: Agent;
  let previousCaDirectory: string | undefined;
  const repositories: string[] = [];

  beforeAll(() => {
    previousCaDirectory = process.env[FAKE_GITLAB_CA_DIRECTORY_ENV];
    const ca = createFakeGitLabCertificateAuthority();
    caDirectory = ca.directory;
    process.env[FAKE_GITLAB_CA_DIRECTORY_ENV] = ca.directory;
    dispatcher = new Agent({ connect: { ca: readFileSync(ca.certificatePath, "utf8") } });
  });

  afterEach(async () => {
    await provider?.close();
    provider = undefined;
    for (const root of repositories.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  afterAll(async () => {
    await dispatcher.close();
    rmSync(caDirectory, { recursive: true, force: true });
    if (previousCaDirectory === undefined) delete process.env.UNC_E2E_GITLAB_CA_DIR;
    else process.env[FAKE_GITLAB_CA_DIRECTORY_ENV] = previousCaDirectory;
  });

  function origin(): string {
    if (!provider) throw new Error("Fake GitLab is not running");
    return new URL(provider.repoUrl).origin;
  }

  async function api(
    requestPath: string,
    options: {
      method?: "GET" | "POST" | "PUT" | "DELETE";
      body?: object;
      authenticated?: boolean;
      token?: string;
    } = {},
  ) {
    const result = await request(`${origin()}${requestPath}`, {
      method: options.method ?? "GET",
      dispatcher,
      headers: {
        ...(options.token !== undefined || options.authenticated
          ? { "PRIVATE-TOKEN": options.token ?? PRIVATE_TOKEN }
          : {}),
        ...(options.body ? { "content-type": "application/json" } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });
    const text = await result.body.text();
    return {
      status: result.statusCode,
      headers: result.headers,
      text,
      json: text ? (JSON.parse(text) as object) : undefined,
    };
  }

  const mergeRequestsPath = `${PROJECT_PATH}/merge_requests`;
  const statusPath = (iid = 1) => `${mergeRequestsPath}/${iid}?with_merge_status_recheck=true`;
  const siblingPath = `${mergeRequestsPath}?state=opened&target_branch=main&per_page=100&page=1&with_merge_status_recheck=true`;
  const listPath = (branch: string) =>
    `${mergeRequestsPath}?state=all&source_branch=${encodeURIComponent(branch)}&target_branch=main&per_page=100`;

  it("checks explicit human membership through immutable repository identity", async () => {
    provider = await startFakeGitLabProvider();
    const memberPath = "/api/v4/projects/1/members/all/42";
    expect((await api(memberPath, { authenticated: true })).status).toBe(404);
    provider.setMemberAccessLevel("42", 40);
    expect((await api(memberPath)).status).toBe(401);
    expect(await api(memberPath, { authenticated: true })).toMatchObject({
      status: 200,
      json: { id: 42, access_level: 40 },
    });
    provider.setMemberAccessLevel("42", 20);
    expect((await api(memberPath, { authenticated: true })).json).toMatchObject({
      access_level: 20,
    });
    expect((await api("/api/v4/projects/1/members/all/43", { authenticated: true })).status).toBe(
      404,
    );
    provider.assertNoErrors();
  });

  it("serves the same repository by immutable ID and records the actual request path", async () => {
    provider = await startFakeGitLabProvider();
    const idPath = "/api/v4/projects/1";
    for (const requestPath of [PROJECT_PATH, idPath]) {
      expect(await api(requestPath, { authenticated: true })).toMatchObject({
        status: 200,
        json: { id: 1, path_with_namespace: "fixture/repository" },
      });
    }
    const lookup = listPath("unc/id-addressed/coordinator").replace(PROJECT_PATH, idPath);
    expect(await api(lookup, { authenticated: true })).toMatchObject({ status: 200, json: [] });
    expect(provider.requests.map(({ path }) => path)).toEqual([PROJECT_PATH, idPath, lookup]);
  });

  async function repositoryFixture({ rejectPushes = false } = {}) {
    const live = await startFakeGitLabProvider();
    provider = live;
    if (rejectPushes) live.rejectPushes();
    const root = mkdtempSync(path.join(tmpdir(), "unc-fake-gitlab-controls-"));
    repositories.push(root);
    const clone = path.join(root, "repository");
    const branch = "agent/publish-controls";
    await runGit(["clone", "--quiet", live.repoUrl, clone]);
    await runGit(["-C", clone, "config", "user.name", "Scripted Agent"]);
    await runGit(["-C", clone, "config", "user.email", "agent@unc.invalid"]);
    await runGit(["-C", clone, "checkout", "--quiet", "-b", branch]);
    const authenticated = new URL(live.repoUrl);
    authenticated.username = "x-access-token";
    authenticated.password = PRIVATE_TOKEN;
    await runGit(["-C", clone, "remote", "set-url", "origin", authenticated.toString()]);
    const commit = async (content: string, file = "change.txt") => {
      writeFileSync(path.join(clone, file), content);
      await runGit(["-C", clone, "add", file]);
      await runGit(["-C", clone, "commit", "--quiet", "-m", "Update fixture branch"]);
      return runGit(["-C", clone, "rev-parse", "HEAD"]);
    };
    const sha = await commit("Publish this branch.\n");
    return {
      live,
      clone,
      branch,
      sha,
      commit,
      push: () => runGit(["-C", clone, "push", "--quiet", "origin", branch]),
      create: () =>
        api(mergeRequestsPath, {
          method: "POST",
          authenticated: true,
          body: { source_branch: branch, target_branch: "main", title: "Publish controls" },
        }),
    };
  }

  it("holds authenticated push attempts before ref mutation without blocking provider reads", async () => {
    const f = await repositoryFixture();
    const hold = f.live.holdNextPush();
    const push = f.push();
    let retry: Promise<string> | undefined;
    try {
      await hold.entered;
      expect(hold.waiting()).toBe(1);
      retry = request(`${f.live.repoUrl}/git-receive-pack`, {
        method: "POST",
        dispatcher,
        headers: {
          authorization: `Basic ${Buffer.from(`x-access-token:${PRIVATE_TOKEN}`).toString("base64")}`,
          "content-type": "application/x-git-receive-pack-request",
        },
        body: "0000",
      }).then((response) => response.body.text());
      await expect.poll(hold.waiting).toBe(2);
      expect(f.live.branchHead(f.branch)).toBeNull();
      expect(f.live.receivePackAttempts.some((row) => row.method === "POST" && !row.rejected)).toBe(
        true,
      );
      expect(() => f.live.holdNextPush()).toThrow("already armed");
      expect(await api(PROJECT_PATH, { authenticated: true })).toMatchObject({
        status: 200,
        json: { id: 1 },
      });
    } finally {
      hold.release();
      await retry;
    }
    await push;
    expect(f.live.branchHead(f.branch)).toBe(f.sha);
    hold.release();
    const next = f.live.holdNextPush();
    next.release();
    f.live.assertNoErrors();
  });

  it("clones and pushes canonical GitHub URLs through isolated verified TLS without rewriting origin", async () => {
    const token = "forge-fixture-token-not-a-credential";
    provider = await startFakeGitLabProvider({ additionalPushTokens: [token] });
    const live = provider;
    const proxy = await startGithubGitProxy();
    const canonical = "https://github.com/e2e/proxy";
    const root = mkdtempSync(path.join(tmpdir(), "unc-github-git-proxy-"));
    repositories.push(root);
    const clone = path.join(root, "repository");
    const environment = {
      GIT_SSL_NO_VERIFY: "0",
      GIT_SSL_CAINFO: path.join(caDirectory, "ca-cert.pem"),
      HTTPS_PROXY: proxy.url,
      HTTP_PROXY: proxy.url,
      https_proxy: proxy.url,
      http_proxy: proxy.url,
      NO_PROXY: "",
      no_proxy: "",
    };
    try {
      proxy.bindRepository(canonical, live.repoUrl);
      await runGit(["clone", "--quiet", canonical, clone], environment);
      expect(await runGit(["-C", clone, "remote", "get-url", "origin"], environment)).toBe(
        canonical,
      );
      await runGit(["-C", clone, "config", "user.name", "Scripted Agent"], environment);
      await runGit(["-C", clone, "config", "user.email", "agent@unc.invalid"], environment);
      await runGit(["-C", clone, "checkout", "--quiet", "-b", "fixture/proxy"], environment);
      writeFileSync(path.join(clone, "change.txt"), "Real canonical-origin publication.\n");
      await runGit(["-C", clone, "add", "change.txt"], environment);
      await runGit(["-C", clone, "commit", "--quiet", "-m", "Proxy fixture"], environment);
      const sha = await runGit(["-C", clone, "rev-parse", "HEAD"], environment);
      const held = live.holdNextPush();
      const abort = new AbortController();
      const proxied = new ProxyAgent({
        uri: proxy.url,
        requestTls: { ca: readFileSync(path.join(caDirectory, "ca-cert.pem")) },
      });
      const abandoned = request(`${canonical}/git-receive-pack`, {
        method: "POST",
        dispatcher: proxied,
        signal: abort.signal,
        headers: {
          authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
          "content-type": "application/x-git-receive-pack-request",
        },
        body: "0000",
      });
      const settled = Promise.allSettled([abandoned]);
      try {
        await held.entered;
        expect(held.waiting()).toBe(1);
        abort.abort();
        await expect(abandoned).rejects.toThrow();
        await expect.poll(held.waiting).toBe(0);
        expect(live.branchHead("fixture/proxy")).toBeNull();
      } finally {
        abort.abort();
        held.release();
        await settled;
        await proxied.close();
      }
      await runGit(
        [
          "-C",
          clone,
          "-c",
          `http.extraHeader=Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
          "push",
          "--quiet",
          "origin",
          "fixture/proxy",
        ],
        environment,
      );
      expect(live.branchHead("fixture/proxy")).toBe(sha);
      expect(live.branchContainsCommit("fixture/proxy", sha)).toBe(true);
      expect(proxy.requests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: "/e2e/proxy/git-upload-pack",
            method: "POST",
            status: 200,
          }),
          expect.objectContaining({
            path: "/e2e/proxy/git-receive-pack",
            method: "POST",
            status: 200,
          }),
        ]),
      );
      await expect(
        runGit(["ls-remote", "https://github.com/unregistered/repo"], environment),
      ).rejects.toThrow("not found");
      await expect(
        runGit(["ls-remote", "https://example.invalid/repo"], environment),
      ).rejects.toThrow("403");
      proxy.assertNoErrors();
      live.assertNoErrors();
    } finally {
      await proxy.dispose();
    }
  });

  it("records real MR notes and lists only the requested SHA's configured pipelines", async () => {
    const repo = await repositoryFixture();
    await repo.push();
    expect((await repo.create()).status).toBe(201);
    const notePath = "/api/v4/projects/1/merge_requests/1/notes";
    expect(
      await api(notePath, {
        method: "POST",
        authenticated: true,
        body: { body: "The task is complete." },
      }),
    ).toMatchObject({
      status: 201,
      json: { id: 10001, body: "The task is complete.", author: { id: 1 } },
    });
    repo.live.setPipeline({ id: 31, sha: repo.sha, jobs: [] });
    expect(await api(`${notePath}/10001`, { authenticated: true })).toMatchObject({
      status: 200,
      json: { id: 10001, body: "The task is complete." },
    });
    expect(
      await api(`${notePath}/10001`, {
        method: "PUT",
        authenticated: true,
        body: { body: "Accepted Result." },
      }),
    ).toMatchObject({
      status: 200,
      json: { id: 10001, body: "Accepted Result." },
    });
    expect(await api(`${notePath}/10001`, { method: "DELETE", authenticated: true })).toMatchObject(
      { status: 204 },
    );
    const list = (sha: string) =>
      `/api/v4/projects/1/pipelines?sha=${sha}&order_by=id&sort=desc&per_page=100&page=1`;
    expect(await api(list(repo.sha), { authenticated: true })).toMatchObject({
      status: 200,
      json: [{ id: 31, sha: repo.sha, source: "push", ref: repo.branch, status: "success" }],
    });
    expect(await api(list("0".repeat(40)), { authenticated: true })).toMatchObject({
      status: 200,
      json: [],
    });
    expect(repo.live.requests.find(({ path }) => path === notePath)).toMatchObject({
      method: "POST",
      body: { body: "The task is complete." },
      status: 201,
    });
    expect(() => {
      repo.live.assertNoErrors();
    }).not.toThrow();
  });

  it("retains empty pre-request reset evidence without a provider failure", async () => {
    provider = await startFakeGitLabProvider();
    const transport = createConnection({ port: Number(new URL(origin()).port), host: "127.0.0.1" });
    const socket = connect({ socket: transport, rejectUnauthorized: false });
    await once(socket, "secureConnect");
    transport.resetAndDestroy();
    await once(socket, "close");
    await vi.waitFor(() => {
      expect(provider?.transportEvents).toContainEqual(
        expect.objectContaining({
          event: "client-error",
          code: "ECONNRESET",
          bytesRead: 0,
          bytesWritten: 0,
        }),
      );
    });
    expect(provider.requests).toEqual([]);
    expect(() => provider?.assertNoErrors()).not.toThrow();
  });

  it.each(["malformed", "request reset"])("keeps %s as a provider failure", async (kind) => {
    provider = await startFakeGitLabProvider();
    const socket = connect({
      port: Number(new URL(origin()).port),
      host: "127.0.0.1",
      rejectUnauthorized: false,
    });
    await once(socket, "secureConnect");
    if (kind === "malformed") {
      socket.resume();
      socket.write("INVALID HTTP\r\n\r\n");
    } else {
      socket.write(
        "POST /api/v4/projects/1/merge_requests HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\nx",
      );
      await vi.waitFor(() => {
        expect(provider?.transportEvents.some((event) => event.event === "request")).toBe(true);
      });
      socket.destroy();
    }
    await once(socket, "close");
    await vi.waitFor(() => {
      expect(() => provider?.assertNoErrors()).toThrow();
    });
  });

  it("authenticates and records repository probing and token-owner lookup", async () => {
    provider = await startFakeGitLabProvider();
    const project = await api(PROJECT_PATH, { authenticated: true });
    expect(project.status).toBe(200);
    expect(project.json).toEqual({
      id: 1,
      path_with_namespace: "fixture/repository",
      default_branch: "main",
      web_url: provider.repoUrl,
      http_url_to_repo: `${provider.repoUrl}.git`,
      archived: false,
      repository_access_level: "private",
      namespace: { id: 7, full_path: "fixture", kind: "group", parent_id: null },
    });
    const owner = await api("/api/v4/user", { authenticated: true });
    expect(owner.status).toBe(200);
    expect(owner.json).toEqual({
      id: 1,
      username: "fixture-owner",
      email: "fixture-owner@unc.invalid",
      bot: false,
    });
    expect(provider.requests).toEqual([
      { method: "GET", path: PROJECT_PATH, body: null, status: 200 },
      { method: "GET", path: "/api/v4/user", body: null, status: 200 },
    ]);
    const probe = provider.transportEvents.find(
      (event) => event.event === "request" && event.path === PROJECT_PATH,
    );
    expect(probe?.socketId).toEqual(expect.any(Number));
    expect(provider.transportEvents).toContainEqual({
      event: "response-finish",
      socketId: probe?.socketId,
      method: "GET",
      path: PROJECT_PATH,
      status: 200,
    });
    expect(() => provider?.assertNoErrors()).not.toThrow();
  });

  it("seeds and externally advances a chosen branch without introducing extra remote refs", async () => {
    const live = await startFakeGitLabProvider();
    provider = live;
    const main = live.branchHead("main");
    expect(main).toMatch(/^[a-f0-9]{40}$/);
    const branch = "feature/existing-pr";
    const initial = await live.seedBranch(branch, "refs/heads/main");
    expect(initial).toBe(main);
    expect(await live.remoteRefs()).toEqual({
      "refs/heads/feature/existing-pr": main,
      "refs/heads/main": main,
    });
    const advanced = await live.advanceBranch(branch);
    expect(advanced).not.toBe(initial);
    expect(live.branchContainsCommit(branch, initial)).toBe(true);
    const next = await live.advanceBranch(branch);
    expect(next).not.toBe(advanced);
    expect(live.branchContainsCommit(branch, advanced)).toBe(true);
    const refs = await live.remoteRefs();
    expect(refs).toEqual({ "refs/heads/feature/existing-pr": next, "refs/heads/main": main });
    const advertised = await runGit(["ls-remote", "--refs", live.repoUrl]);
    expect(
      Object.fromEntries(advertised.split("\n").map((line) => line.split("\t").reverse())),
    ).toEqual(refs);
    expect(live.requests).toEqual([]);
    live.assertNoErrors();
  });

  it("seeds from a SHA and can replace a branch with a divergent external commit", async () => {
    const live = await startFakeGitLabProvider();
    provider = live;
    const base = await live.seedBranch("feature/existing-pr");
    const first = await live.advanceBranch("feature/existing-pr");
    const divergent = await live.advanceBranch("feature/existing-pr", {
      fromRef: base,
      path: "external.txt",
      content: "An independent change from the initial head.\n",
      message: "External divergent change",
    });
    expect(live.branchHead("feature/existing-pr")).toBe(divergent);
    expect(live.branchContainsCommit("feature/existing-pr", base)).toBe(true);
    expect(live.branchContainsCommit("feature/existing-pr", first)).toBe(false);
    expect(await live.seedBranch("feature/frozen", first)).toBe(first);
    expect(live.branchHead("feature/frozen")).toBe(first);
    expect(await live.remoteRefs()).toEqual({
      "refs/heads/feature/existing-pr": divergent,
      "refs/heads/feature/frozen": first,
      "refs/heads/main": base,
    });
    live.assertNoErrors();
  });

  it("refuses invalid or existing branches, missing start points and escaped commit paths without changing refs", async () => {
    const live = await startFakeGitLabProvider();
    provider = live;
    const before = await live.remoteRefs();
    await expect(live.seedBranch("../invalid")).rejects.toThrow();
    await expect(live.seedBranch("main")).rejects.toThrow();
    await expect(live.seedBranch("feature/missing", "does-not-exist")).rejects.toThrow();
    await expect(live.advanceBranch("does-not-exist")).rejects.toThrow("Branch missing");
    await expect(live.advanceBranch("../invalid")).rejects.toThrow();
    await expect(
      live.advanceBranch("main", {
        path: "../outside.txt",
        content: "Must not be written.\n",
        message: "Invalid path",
      }),
    ).rejects.toThrow("Commit path must be inside repository");
    expect(await live.remoteRefs()).toEqual(before);
    live.assertNoErrors();
  });

  for (const requestPath of [PROJECT_PATH, "/api/v4/user"]) {
    it.each([undefined, "wrong-setup-token"])(
      `rejects setup credential %s at ${requestPath}`,
      async (token) => {
        provider = await startFakeGitLabProvider();
        const response = await api(requestPath, { token });
        expect(response.status).toBe(401);
        expect(response.json).toEqual({ message: "Invalid setup token" });
        expect(provider.requests).toEqual([
          { method: "GET", path: requestPath, body: null, status: 401 },
        ]);
        expect(() => provider?.assertNoErrors()).toThrow(
          `Fake GitLab returned 401 for GET ${requestPath}`,
        );
      },
    );
  }

  it("authenticates and records the signed-commit push rule", async () => {
    provider = await startFakeGitLabProvider();
    const requestPath = `${PROJECT_PATH}/push_rule`;
    expect(await api(requestPath, { authenticated: true })).toMatchObject({
      status: 200,
      json: { reject_unsigned_commits: false },
    });
    expect(provider.requests).toEqual([
      { method: "GET", path: requestPath, body: null, status: 200 },
    ]);
    expect(() => provider?.assertNoErrors()).not.toThrow();
    expect(await api(requestPath, { token: "wrong-token" })).toMatchObject({
      status: 401,
      json: { message: "Invalid branch rule token" },
    });
    expect(() => provider?.assertNoErrors()).toThrow(
      `Fake GitLab returned 401 for GET ${requestPath}`,
    );
  });

  it("rejects only pushes while held and records the successful retry", async () => {
    const repo = await repositoryFixture({ rejectPushes: true });
    const mainBefore = repo.live.branchHead("main");
    await expect(repo.push()).rejects.toThrow(/pre-receive hook declined|rejected/);
    expect(repo.live.branchHead(repo.branch)).toBeNull();
    expect(repo.live.branchHead("main")).toBe(mainBefore);
    expect(() => {
      repo.live.assertNoErrors();
    }).not.toThrow();

    repo.live.allowPushes();
    await repo.push();
    expect(repo.live.branchHead(repo.branch)).toBe(repo.sha);
    expect(
      repo.live.receivePackAttempts
        .filter((attempt) => attempt.method === "POST")
        .map((attempt) => attempt.rejected),
    ).toEqual([true, false]);
    expect(() => {
      repo.live.assertNoErrors();
    }).not.toThrow();
  });

  it("hides a created MR after response loss until explicitly revealed", async () => {
    const repo = await repositoryFixture();
    await repo.push();
    repo.live.dropNextCreateResponse();
    await expect(repo.create()).rejects.toThrow();
    for (let index = 0; index < 3; index += 1) {
      expect((await api(listPath(repo.branch), { authenticated: true })).json).toEqual([]);
      expect((await api(siblingPath, { authenticated: true })).json).toEqual([]);
    }
    expect(repo.live.mergeRequestState(1)).toBe("opened");
    expect(
      repo.live.requests.filter((row) => row.method === "POST" && row.path === mergeRequestsPath),
    ).toHaveLength(1);
    expect(repo.live.faultRequests.length).toBeGreaterThanOrEqual(7);
    expect(repo.live.faultRequests.every((row) => typeof row.fault === "string")).toBe(true);
    expect(() => {
      repo.live.assertNoErrors();
    }).not.toThrow();

    repo.live.revealCreatedMergeRequest();
    expect((await api(listPath(repo.branch), { authenticated: true })).json).toEqual([
      expect.objectContaining({ iid: 1, sha: repo.sha, source_branch: repo.branch }),
    ]);
    expect((await api(siblingPath, { authenticated: true })).json).toEqual([
      expect.objectContaining({ iid: 1 }),
    ]);
    expect(() => {
      repo.live.assertNoErrors();
    }).not.toThrow();
  });

  it("refreshes the source SHA on both MR reads after a second push", async () => {
    const repo = await repositoryFixture();
    await repo.push();
    expect(await repo.create()).toMatchObject({
      status: 201,
      json: {
        id: 9001,
        iid: 1,
        source_project_id: 1,
        target_project_id: 1,
        web_url: `${repo.live.repoUrl}/-/merge_requests/1`,
      },
    });
    const replacement = await repo.commit("Publish the replacement head.\n");
    await repo.push();
    expect(replacement).not.toBe(repo.sha);
    for (const requestPath of [`${mergeRequestsPath}/1`, statusPath()]) {
      expect((await api(requestPath, { authenticated: true })).json).toMatchObject({
        iid: 1,
        sha: replacement,
        state: "opened",
        web_url: `${repo.live.repoUrl}/-/merge_requests/1`,
      });
    }
    expect(
      repo.live.requests.filter((row) => row.method === "POST" && row.path === mergeRequestsPath),
    ).toHaveLength(1);
    expect(() => {
      repo.live.assertNoErrors();
    }).not.toThrow();
  });

  it("shares mergeability overrides across list and GET and restores real computation", async () => {
    const repo = await repositoryFixture();
    await repo.push();
    await repo.create();
    repo.live.setMergeability(1, {
      mergeable: false,
      mergeStatus: "cannot_be_merged",
      detailedMergeStatus: "conflict",
    });
    for (const requestPath of [`${mergeRequestsPath}/1`, statusPath()]) {
      expect((await api(requestPath, { authenticated: true })).json).toMatchObject({
        merge_status: "cannot_be_merged",
        detailed_merge_status: "conflict",
      });
    }
    expect((await api(siblingPath, { authenticated: true })).json).toEqual([
      expect.objectContaining({
        merge_status: "cannot_be_merged",
        detailed_merge_status: "conflict",
      }),
    ]);
    repo.live.resetMergeability(1);
    expect((await api(statusPath(), { authenticated: true })).json).toMatchObject({
      merge_status: "can_be_merged",
      detailed_merge_status: "mergeable",
    });
    expect(() => {
      repo.live.assertNoErrors();
    }).not.toThrow();
  });

  it("keeps a refused merge open and allows a fresh merge request", async () => {
    const repo = await repositoryFixture();
    await repo.push();
    await repo.create();
    const mainBefore = repo.live.branchHead("main");
    repo.live.refuseNextMerge({ status: 405, message: "Resolve conflicts before merging" });
    const refused = await api(`${mergeRequestsPath}/1/merge`, {
      method: "PUT",
      authenticated: true,
      body: { sha: repo.sha },
    });
    expect(refused.status).toBe(405);
    expect(refused.json).toEqual({ message: "Resolve conflicts before merging" });
    expect(repo.live.branchHead("main")).toBe(mainBefore);
    expect(repo.live.mergeRequestState(1)).toBe("opened");
    expect(() => {
      repo.live.assertNoErrors();
    }).not.toThrow();

    const retried = await api(`${mergeRequestsPath}/1/merge`, {
      method: "PUT",
      authenticated: true,
      body: { sha: repo.sha },
    });
    expect(retried.status).toBe(200);
    expect(retried.json).toMatchObject({ state: "merged", sha: repo.sha });
    expect(repo.live.branchHead("main")).not.toBe(mainBefore);
    expect(() => {
      repo.live.assertNoErrors();
    }).not.toThrow();
  });

  it("preserves the actual merge behind a lost response until status is revealed", async () => {
    const repo = await repositoryFixture();
    await repo.push();
    await repo.create();
    const mainBefore = repo.live.branchHead("main");
    repo.live.dropNextMergeResponse();
    await expect(
      api(`${mergeRequestsPath}/1/merge`, {
        method: "PUT",
        authenticated: true,
        body: { sha: repo.sha },
      }),
    ).rejects.toThrow();
    expect(repo.live.branchHead("main")).not.toBe(mainBefore);
    expect(repo.live.mergeRequestState(1)).toBe("merged");
    for (const requestPath of [`${mergeRequestsPath}/1`, statusPath()]) {
      expect((await api(requestPath, { authenticated: true })).json).toMatchObject({
        state: "opened",
        merged_at: null,
        merge_commit_sha: null,
      });
    }
    expect((await api(listPath(repo.branch), { authenticated: true })).json).toEqual([
      expect.objectContaining({ state: "opened", merged_at: null, merge_commit_sha: null }),
    ]);
    expect(() => {
      repo.live.assertNoErrors();
    }).not.toThrow();

    repo.live.revealMergedStatus();
    expect((await api(statusPath(), { authenticated: true })).json).toMatchObject({
      state: "merged",
      merge_commit_sha: repo.live.branchHead("main"),
      merged_at: repo.live.mergeRequest(1).merged_at,
    });
    expect(
      repo.live.requests.filter((row) => row.method === "PUT" && row.path.endsWith("/merge")),
    ).toHaveLength(1);
    expect((await api(siblingPath, { authenticated: true })).json).toEqual([]);
    expect(() => {
      repo.live.assertNoErrors();
    }).not.toThrow();
  });

  it("holds status read failures until release without excusing unknown routes", async () => {
    const repo = await repositoryFixture();
    await repo.push();
    await repo.create();
    repo.live.failStatusReads();
    for (const requestPath of [`${mergeRequestsPath}/1`, statusPath(), statusPath()]) {
      expect((await api(requestPath, { authenticated: true })).status).toBe(503);
    }
    expect(repo.live.faultRequests).toHaveLength(3);
    expect(() => {
      repo.live.assertNoErrors();
    }).not.toThrow();
    repo.live.restoreStatusReads();
    expect((await api(statusPath(), { authenticated: true })).status).toBe(200);
    expect((await api(`${mergeRequestsPath}/1`, { authenticated: true })).status).toBe(200);
    expect(() => {
      repo.live.assertNoErrors();
    }).not.toThrow();
    expect((await api(`${PROJECT_PATH}/unknown`, { authenticated: true })).status).toBe(500);
    expect(() => {
      repo.live.assertNoErrors();
    }).toThrow(/Unexpected|returned 500/);
  });

  it("merges a provider action into real main and exposes its actual timestamp", async () => {
    const repo = await repositoryFixture();
    await repo.push();
    await repo.create();
    const merged = await repo.live.mergeOnProvider(1);
    expect(merged.sha).toBe(repo.live.branchHead("main"));
    expect(new Date(merged.mergedAt).getTime()).toBeGreaterThan(0);
    expect((await api(statusPath(), { authenticated: true })).json).toMatchObject({
      state: "merged",
      sha: repo.sha,
      merge_commit_sha: merged.sha,
      merged_at: merged.mergedAt,
    });
    await runGit(["-C", repo.clone, "fetch", "--quiet", "origin", "main"]);
    await expect(
      runGit(["-C", repo.clone, "merge-base", "--is-ancestor", repo.sha, "origin/main"]),
    ).resolves.toBe("");
    expect(await runGit(["-C", repo.clone, "show", "origin/main:change.txt"])).toBe(
      "Publish this branch.",
    );
    const replayed = await repo.live.mergeOnProvider(1);
    expect(replayed).toEqual(merged);
    expect(repo.live.requests.filter((row) => row.method === "PUT")).toEqual([]);
    expect(() => {
      repo.live.assertNoErrors();
    }).not.toThrow();
  });

  it("advances real main and recomputes conflicting mergeability after reset", async () => {
    const repo = await repositoryFixture();
    const target = "src/tray/thermostat.ts";
    const sourceSha = await repo.commit("export const target = 60;\n", target);
    await repo.push();
    await repo.create();
    const mainBefore = repo.live.branchHead("main");
    const drift = await repo.live.advanceMain({
      path: target,
      content: "export const target = 70;\n",
      message: "Change the base thermostat target",
    });
    expect(drift).toBe(repo.live.branchHead("main"));
    expect(drift).not.toBe(mainBefore);
    expect(repo.live.branchHead(repo.branch)).toBe(sourceSha);
    expect((await api(siblingPath, { authenticated: true })).json).toEqual([
      expect.objectContaining({ detailed_merge_status: "conflict", sha: sourceSha }),
    ]);
    repo.live.setMergeability(1, {
      mergeable: true,
      mergeStatus: "can_be_merged",
      detailedMergeStatus: "mergeable",
    });
    expect((await api(statusPath(), { authenticated: true })).json).toMatchObject({
      detailed_merge_status: "mergeable",
    });
    repo.live.setMergeability(1, null);
    expect((await api(statusPath(), { authenticated: true })).json).toMatchObject({
      detailed_merge_status: "conflict",
    });
    await runGit(["-C", repo.clone, "fetch", "--quiet", "origin", "main"]);
    expect(await runGit(["-C", repo.clone, "show", `origin/main:${target}`])).toBe(
      "export const target = 70;",
    );
    expect(await runGit(["-C", repo.clone, "log", "-1", "--format=%s", "origin/main"])).toBe(
      "Change the base thermostat target",
    );
    expect(() => {
      repo.live.assertNoErrors();
    }).not.toThrow();
  });

  it("serves matching pipeline, job, trace and report fixtures for a published head", async () => {
    const repo = await repositoryFixture();
    await repo.push();
    await repo.create();
    const jobs = [{ id: 71, name: "thermostat-check", status: "failed" }];
    const pipeline = repo.live.setPipeline({ sha: repo.sha, id: 31, jobs });
    expect(pipeline).toMatchObject({ sha: repo.sha, id: 31, jobs });
    const mr = await api(`${mergeRequestsPath}/1`, { authenticated: true });
    expect(mr.json).toMatchObject({
      head_pipeline: { id: 31, sha: repo.sha, status: "failed" },
    });
    const immutablePath = "/api/v4/projects/1";
    expect(await api(`${immutablePath}/pipelines/31`, { authenticated: true })).toMatchObject({
      status: 200,
      json: { id: 31, sha: repo.sha, status: "failed", tag: false },
    });
    const parent = await runGit(["-C", repo.clone, "rev-parse", "HEAD^"]);
    expect(
      await api(`${immutablePath}/repository/commits/${repo.sha}`, { authenticated: true }),
    ).toMatchObject({ status: 200, json: { id: repo.sha, parent_ids: [parent] } });
    const listedJobs = await api(`${PROJECT_PATH}/pipelines/31/jobs?per_page=100&page=1`, {
      authenticated: true,
    });
    expect(listedJobs.status).toBe(200);
    expect(listedJobs.json).toEqual(jobs);
    expect(listedJobs.headers["x-next-page"]).toBe("");
    expect((await api(`${PROJECT_PATH}/jobs/71`, { authenticated: true })).json).toMatchObject({
      id: 71,
      name: "thermostat-check",
      status: "failed",
      pipeline: { id: 31 },
    });
    const trace = await request(`${origin()}${PROJECT_PATH}/jobs/71/trace`, {
      dispatcher,
      headers: { "PRIVATE-TOKEN": PRIVATE_TOKEN },
    });
    expect(trace.statusCode).toBe(200);
    expect(await trace.body.text()).not.toBe("");
    for (const suffix of ["test_report_summary", "test_report"]) {
      const response = await api(`${PROJECT_PATH}/pipelines/31/${suffix}`, { authenticated: true });
      expect(response.status).toBe(200);
      expect(response.json).toMatchObject({ test_suites: [] });
    }
    repo.live.setPipeline({
      sha: repo.sha,
      id: 32,
      jobs: [{ id: 72, name: "thermostat-check", status: "success" }],
    });
    expect((await api(statusPath(), { authenticated: true })).json).toMatchObject({
      head_pipeline: { id: 32, sha: repo.sha, status: "success" },
    });
    expect(() => {
      repo.live.assertNoErrors();
    }).not.toThrow();
    expect(
      await api(`${immutablePath}/repository/commits/${"0".repeat(40)}`, { authenticated: true }),
    ).toMatchObject({ status: 404, json: { message: "404 Commit Not Found" } });
    expect(() => {
      repo.live.assertNoErrors();
    }).toThrow("Fake GitLab returned 404");
  });

  it("serves the seeded main branch over smart HTTPS Git", async () => {
    provider = await startFakeGitLabProvider();
    const root = mkdtempSync(path.join(tmpdir(), "unc-fake-gitlab-clone-"));
    const clone = path.join(root, "repository");
    const held = provider.holdNextUploadPack();
    try {
      let completed = false;
      const cloning = runGit(["clone", "--quiet", provider.repoUrl, clone]).then(() => {
        completed = true;
      });
      try {
        await held.entered;
        expect(completed).toBe(false);
        expect(() => provider?.holdNextUploadPack()).toThrow("already armed");
        expect((await api(PROJECT_PATH, { authenticated: true })).status).toBe(200);
      } finally {
        held.release();
      }
      await cloning;
      held.release();
      const next = provider.holdNextUploadPack();
      next.release();
      expect(await runGit(["-C", clone, "branch", "--show-current"])).toBe("main");
      expect(await runGit(["-C", clone, "log", "-1", "--format=%s"])).toBe("Seed Gravy Boat");
      expect(readFileSync(path.join(clone, "README.md"), "utf8")).toContain("Gravy Boat");
      expect(readFileSync(path.join(clone, "src/tray/thermostat.ts"), "utf8")).toContain(
        "HYSTERESIS_CELSIUS",
      );
      expect(readFileSync(path.join(clone, "src/tray/ladle.ts"), "utf8")).toContain("shouldRefill");
      expect(() => provider?.assertNoErrors()).not.toThrow();
    } finally {
      held.release();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a concurrent duplicate open-MR create after resolving the pushed ref", async () => {
    const repository = await repositoryFixture();
    await repository.push();
    const responses = await Promise.all([repository.create(), repository.create()]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    expect(repository.live.mergeRequestState(1)).toBe("opened");
    expect(repository.live.mergeRequestState(2)).toBeNull();
    expect(() => {
      repository.live.assertNoErrors();
    }).not.toThrow();
  });

  it("uses the pushed bare ref, rejects duplicate open MRs and updates the existing MR", async () => {
    provider = await startFakeGitLabProvider();
    const root = mkdtempSync(path.join(tmpdir(), "unc-fake-gitlab-push-"));
    const clone = path.join(root, "repository");
    const branch = "agent/wider-window";
    const listPath = `${PROJECT_PATH}/merge_requests?state=all&source_branch=agent%2Fwider-window&target_branch=main&per_page=100`;
    const body = {
      source_branch: branch,
      target_branch: "main",
      title: "Widen the serving window",
    };
    try {
      await runGit(["clone", "--quiet", `${provider.repoUrl}.git`, clone]);
      await runGit(["-C", clone, "checkout", "--quiet", "-b", branch]);
      await runGit(["-C", clone, "config", "user.name", "Scripted Agent"]);
      await runGit(["-C", clone, "config", "user.email", "agent@unc.invalid"]);
      writeFileSync(path.join(clone, "change.txt"), "real pushed content\n");
      await runGit(["-C", clone, "add", "change.txt"]);
      await runGit(["-C", clone, "commit", "--quiet", "-m", "Widen serving window"]);
      const pushedSha = await runGit(["-C", clone, "rev-parse", "HEAD"]);
      const authenticated = new URL(`${provider.repoUrl}.git`);
      authenticated.username = "x-access-token";
      authenticated.password = PRIVATE_TOKEN;
      await runGit(["-C", clone, "remote", "set-url", "origin", authenticated.toString()]);
      await runGit(["-C", clone, "push", "--quiet", "origin", branch]);

      expect((await api(listPath, { authenticated: true })).json).toEqual([]);
      const created = await api(`${PROJECT_PATH}/merge_requests`, {
        method: "POST",
        authenticated: true,
        body,
      });
      expect(created.status).toBe(201);
      expect(created.json).toMatchObject({
        id: 9001,
        iid: 1,
        sha: pushedSha,
        state: "opened",
        source_branch: branch,
        target_branch: "main",
      });
      const duplicate = await api(`${PROJECT_PATH}/merge_requests`, {
        method: "POST",
        authenticated: true,
        body,
      });
      expect(duplicate.status).toBe(409);
      expect(duplicate.json).toEqual({
        message: "Another open merge request already exists for this source branch",
      });
      expect(provider.mergeRequestState(2)).toBeNull();
      const updated = await api(`${PROJECT_PATH}/merge_requests/1`, {
        method: "PUT",
        authenticated: true,
        body: { title: "Reviewed window", description: "The Result summary and Plan." },
      });
      expect(updated.status).toBe(200);
      expect(updated.json).toMatchObject({
        title: "Reviewed window",
        description: "The Result summary and Plan.",
      });
      expect((await api(listPath, { authenticated: true })).json).toEqual([updated.json]);
      expect(provider.requests).toHaveLength(5);
      expect(() => provider?.assertNoErrors()).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("records an unknown merge-request sub-route as an error", async () => {
    provider = await startFakeGitLabProvider();
    const requestPath = `${PROJECT_PATH}/merge_requests/1/notes`;
    expect((await api(requestPath, { authenticated: true })).status).toBe(500);
    expect(provider.requests).toEqual([
      { method: "GET", path: requestPath, body: null, status: 500 },
    ]);
    expect(() => provider?.assertNoErrors()).toThrow(
      `Fake GitLab returned 500 for GET ${requestPath}`,
    );
  });

  it("fails loudly when merge-request creation names a missing source ref", async () => {
    provider = await startFakeGitLabProvider();
    const response = await api(`${PROJECT_PATH}/merge_requests`, {
      method: "POST",
      authenticated: true,
      body: { source_branch: "missing", target_branch: "main", title: "Missing ref" },
    });
    expect(response.status).toBe(422);
    expect(response.json).toEqual({ message: "Source branch does not exist: missing" });
    expect(() => provider?.assertNoErrors()).toThrow(
      `Fake GitLab returned 422 for POST ${PROJECT_PATH}/merge_requests`,
    );
  });

  it("holds one real webhook registration response without hiding the remote cleanup target", async () => {
    provider = await startFakeGitLabProvider();
    const held = provider.holdNextWebhookRegistration();
    const body = {
      url: "https://unc.e2e.invalid/api/webhooks/held-registration",
      token: "a".repeat(64),
      merge_requests_events: true,
      note_events: true,
      pipeline_events: true,
      job_events: true,
      push_events: true,
      issues_events: true,
      confidential_issues_events: true,
      confidential_note_events: true,
      releases_events: true,
      tag_push_events: true,
      deployment_events: true,
    };
    let answered = false;
    const creating = api(`${PROJECT_PATH}/hooks`, {
      method: "POST",
      authenticated: true,
      body,
    }).then((result) => {
      answered = true;
      return result;
    });
    try {
      const hook = await held.entered;
      expect(answered).toBe(false);
      expect(provider.registeredWebhook("/api/webhooks/held-registration")).toMatchObject({
        id: hook.id,
        url: body.url,
      });
      expect((await api(`${PROJECT_PATH}/hooks`, { authenticated: true })).json).toEqual([
        expect.objectContaining({ id: hook.id }),
      ]);
      expect(() => provider?.holdNextWebhookRegistration()).toThrow("already armed");
      held.release();
      expect((await creating).status).toBe(201);
      expect(
        (
          await api(`${PROJECT_PATH}/hooks/${String(hook.id)}`, {
            method: "DELETE",
            authenticated: true,
          })
        ).status,
      ).toBe(204);
      expect(provider.registeredWebhook("/api/webhooks/held-registration")).toBeNull();
      provider.assertNoErrors();
    } finally {
      held.release();
      await creating;
    }
  });

  it("keeps webhook registration, event updates, cleanup, and repository tree contracts", async () => {
    provider = await startFakeGitLabProvider();
    const eventBody = {
      url: "https://unc.e2e.invalid/api/webhooks/project-id",
      merge_requests_events: true,
      note_events: true,
      pipeline_events: true,
      job_events: true,
      push_events: true,
      issues_events: true,
      confidential_issues_events: true,
      confidential_note_events: true,
      releases_events: true,
      tag_push_events: true,
      deployment_events: true,
    };
    const webhookBody = { ...eventBody, token: "a".repeat(64) };
    expect(
      (
        await api(`${PROJECT_PATH}/hooks`, {
          method: "POST",
          authenticated: true,
          body: webhookBody,
        })
      ).json,
    ).toEqual({ id: 7001, ...eventBody, token_present: true, signing_token_present: false });
    expect(
      (
        await api(`${PROJECT_PATH}/hooks/7001`, {
          method: "PUT",
          authenticated: true,
          body: webhookBody,
        })
      ).status,
    ).toBe(200);
    const treePath = `${PROJECT_PATH}/repository/tree?ref=master&recursive=true&per_page=100&page=1`;
    const tree = await api(treePath, { authenticated: true });
    expect(tree.headers["x-next-page"]).toBe("");
    expect(tree.json).toEqual([]);
    expect(
      (await api(`${PROJECT_PATH}/hooks/7001`, { method: "DELETE", authenticated: true })).status,
    ).toBe(204);
    expect(provider.requests).toEqual([
      { method: "POST", path: `${PROJECT_PATH}/hooks`, body: webhookBody, status: 201 },
      { method: "PUT", path: `${PROJECT_PATH}/hooks/7001`, body: webhookBody, status: 200 },
      { method: "GET", path: treePath, body: null, status: 200 },
      { method: "DELETE", path: `${PROJECT_PATH}/hooks/7001`, body: null, status: 204 },
    ]);
    expect(() => provider?.assertNoErrors()).not.toThrow();
  });

  it.each([true, false])(
    "negotiates signing support %s with disabled candidates and authenticated deliveries",
    async (signingTokens) => {
      const fixtureProvider = await startFakeGitLabProvider({ signingTokens });
      provider = fixtureProvider;
      const projectId = "signing-fixture";
      const remoteId = "signing-remote";
      const accountId = "signing-account";
      const pathname = `/api/webhooks/${projectId}/${remoteId}`;
      const url = `https://unc.e2e.invalid${pathname}`;
      const signing = `whsec_${Buffer.alloc(32, 53).toString("base64")}`;
      const legacy = "b".repeat(64);
      const disabled = {
        url,
        merge_requests_events: false,
        note_events: false,
        pipeline_events: false,
        job_events: false,
        push_events: false,
        issues_events: false,
        confidential_issues_events: false,
        confidential_note_events: false,
        releases_events: false,
        tag_push_events: false,
        deployment_events: false,
      };
      const created = await api(`${PROJECT_PATH}/hooks`, {
        method: "POST",
        authenticated: true,
        body: { ...disabled, signing_token: signing },
      });
      expect(created.status).toBe(201);
      expect(created.json).toMatchObject({
        id: 7001,
        push_events: false,
        signing_token_present: signingTokens,
        token_present: false,
      });
      expect(provider.registeredWebhook(pathname)?.events.push_events).toBe(false);
      const registerHook = vi.fn(() => Promise.resolve({ outcome: "registered" as const }));
      const client = {
        project: {
          get: { query: vi.fn(() => Promise.resolve({ accountId })) },
        },
        projectRemotes: {
          get: {
            query: vi.fn(() =>
              Promise.resolve({
                remotes: [
                  { id: "sibling", repoUrl: `${fixtureProvider.repoUrl}-next` },
                  { id: remoteId, repoUrl: fixtureProvider.repoUrl },
                ],
              }),
            ),
          },
          hookStatus: {
            query: vi.fn(() =>
              Promise.resolve({
                isSet: true,
                registrationPending: false,
                version: "fixture-version",
              }),
            ),
          },
          registerHook: { mutate: registerHook },
        },
      };
      const hooks = createGitLabWebhooks({ provider, baseURL: "http://127.0.0.1" });
      await expect(hooks.ensureRegistered(client, projectId)).rejects.toThrow(
        "No enabled authenticated fake GitLab webhook",
      );
      if (!signingTokens) {
        expect(
          (
            await api(`${PROJECT_PATH}/hooks/7001`, {
              method: "PUT",
              authenticated: true,
              body: { ...disabled, token: legacy },
            })
          ).json,
        ).toMatchObject({ token_present: true, signing_token_present: false, push_events: false });
      }
      const secretBody = signingTokens ? { signing_token: signing } : { token: legacy };
      const enabled = {
        url,
        merge_requests_events: true,
        note_events: true,
        pipeline_events: true,
        job_events: true,
        push_events: true,
        issues_events: true,
        confidential_issues_events: true,
        confidential_note_events: true,
        releases_events: true,
        tag_push_events: true,
        deployment_events: true,
      };
      expect(
        (
          await api(`${PROJECT_PATH}/hooks/7001`, {
            method: "PUT",
            authenticated: true,
            body: { ...enabled, ...secretBody },
          })
        ).status,
      ).toBe(200);
      const listed = await api(`${PROJECT_PATH}/hooks?per_page=100&page=1`, {
        authenticated: true,
      });
      expect(listed.json).toEqual([
        {
          id: 7001,
          ...enabled,
          token_present: !signingTokens,
          signing_token_present: signingTokens,
        },
      ]);
      expect(JSON.stringify(listed.json)).not.toContain(signing);
      expect(JSON.stringify(listed.json)).not.toContain(legacy);
      const selected = signingTokens ? signing : legacy;
      expect(await hooks.ensureRegistered(client, projectId)).toEqual({
        projectId,
        remoteId,
        pathname,
        token: selected,
      });
      expect(client.project.get.query).toHaveBeenLastCalledWith({ id: projectId });
      expect(client.projectRemotes.get.query).toHaveBeenLastCalledWith({ accountId, projectId });
      expect(client.projectRemotes.hookStatus.query).toHaveBeenLastCalledWith({
        accountId,
        projectId,
        remoteId,
      });
      expect(registerHook).not.toHaveBeenCalled();
      await provider.seedBranch("human-review-note");
      expect(
        (
          await api(mergeRequestsPath, {
            method: "POST",
            authenticated: true,
            body: {
              source_branch: "human-review-note",
              target_branch: "main",
              title: "Reviewed change",
            },
          })
        ).status,
      ).toBe(201);
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((destination, init) => {
        expect(destination).toBe(`http://127.0.0.1${pathname}`);
        const headers = new Headers(init?.headers);
        if (typeof init?.body !== "string") throw new Error("Expected the raw webhook body");
        expect(verifyGitlabWebhook(init.body, selected, headers)).toBe(true);
        expect(headers.get("x-gitlab-token")).toBe(signingTokens ? null : legacy);
        expect(headers.has("webhook-signature")).toBe(signingTokens);
        return Promise.resolve(new Response("{}", { status: 200 }));
      });
      try {
        const delivery = await hooks.deliver(hooks.pushHook());
        expect(delivery.status).toBe(200);
        expect(JSON.parse(delivery.body)).toMatchObject({
          project: { id: 1, web_url: provider.repoUrl, path_with_namespace: "fixture/repository" },
        });
        const replay = await hooks.replay(delivery);
        expect(replay.uuid).toBe(delivery.uuid);
        expect(replay.body).toBe(delivery.body);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const authored = "@unc please retain the entire review.\n\nSecond paragraph.";
        const note = await hooks.deliver(
          hooks.noteHook({ id: 501, text: authored, author: { id: 42, username: "reviewer" } }),
        );
        expect(note.event).toBe("Note Hook");
        expect(JSON.parse(note.body)).toMatchObject({
          user: { id: 42, username: "reviewer" },
          object_attributes: {
            id: 501,
            author_id: 42,
            note: authored,
            noteable_type: "MergeRequest",
          },
        });
        const noteReplay = await hooks.replay(note);
        expect(noteReplay.body).toBe(note.body);
        expect(noteReplay.uuid).toBe(note.uuid);
        expect(fetchMock).toHaveBeenCalledTimes(4);
        await api(`${PROJECT_PATH}/hooks/7001`, {
          method: "PUT",
          authenticated: true,
          body: { ...disabled, ...secretBody },
        });
        expect(() => hooks.deliver(hooks.pushHook())).toThrow("subscription is disabled");
      } finally {
        fetchMock.mockRestore();
      }
      expect(
        (
          await api(`${PROJECT_PATH}/hooks/7001`, {
            method: "DELETE",
            authenticated: true,
          })
        ).status,
      ).toBe(204);
      expect(provider.registeredWebhook(pathname)).toBeNull();
      expect((await api(`${PROJECT_PATH}/hooks`, { authenticated: true })).json).toEqual([]);
      provider.assertNoErrors();
    },
  );

  it("rejects malformed webhook setup", async () => {
    provider = await startFakeGitLabProvider();
    const response = await api(`${PROJECT_PATH}/hooks`, {
      method: "POST",
      authenticated: true,
      body: { url: "https://unc.e2e.invalid/wrong-shape" },
    });
    expect(response.status).toBe(400);
    expect(() => provider?.assertNoErrors()).toThrow(
      `Fake GitLab returned 400 for POST ${PROJECT_PATH}/hooks`,
    );
  });
});
