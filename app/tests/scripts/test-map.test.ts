import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const TEST_MAP = path.resolve(import.meta.dirname, "../../scripts/test-map.mjs");
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t.test",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t.test",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

// The runtime's layout: a bare clone fetching into refs/remotes/origin/*, with
// no origin/HEAD, and agent branches checked out as linked worktrees.
describe("test:affected default base", () => {
  let root = "";
  let bare = "";
  let coord = "";
  let worker = "";

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
  const affected = (cwd: string, ...args: string[]) =>
    spawnSync(process.execPath, [TEST_MAP, "affected", ...args], {
      cwd,
      env: GIT_ENV,
      encoding: "utf8",
    });

  beforeAll(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "test-map-base-"));
    const origin = path.join(root, "origin");
    mkdirSync(path.join(origin, "src"), { recursive: true });
    git(origin, "init", "-q", "-b", "main");
    writeFileSync(path.join(origin, "src", "a.ts"), "export const a = 1;\n");
    git(origin, "add", ".");
    git(origin, "commit", "-q", "-m", "init");
    bare = path.join(root, "bare.git");
    git(root, "clone", "-q", "--bare", origin, bare);
    git(bare, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    // Git 2.48+ fetch creates refs/remotes/origin/HEAD by default; this layout has none.
    git(bare, "config", "remote.origin.followRemoteHEAD", "never");
    git(bare, "fetch", "-q", "origin");
    coord = path.join(root, "coord");
    worker = path.join(root, "worker");
    git(bare, "worktree", "add", "-q", "-B", "coord", coord, "origin/main");
    git(bare, "config", "branch.coord.remote", "origin");
    git(bare, "config", "branch.coord.merge", "refs/heads/main");
    writeFileSync(path.join(coord, "src", "a.ts"), "export const a = 2;\n");
    git(coord, "commit", "-q", "-am", "coord work");
    git(bare, "worktree", "add", "-q", "-B", "worker", worker, "refs/heads/coord");
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("measures from the remote upstream, committed work included", () => {
    const { status, stderr } = affected(coord);
    expect(stderr).toContain(
      `changes since origin/main (upstream of coord, merge-base ${git(coord, "rev-parse", "origin/main").slice(0, 10)})`,
    );
    expect(status).toBe(0);
  });

  it("measures from a local upstream", () => {
    git(bare, "config", "branch.worker.remote", ".");
    git(bare, "config", "branch.worker.merge", "refs/heads/coord");
    const { status, stderr } = affected(worker);
    expect(stderr).toContain("changes since coord (upstream of worker,");
    expect(status).toBe(0);
  });

  it("lets --base-branch override the upstream", () => {
    const { status, stderr } = affected(coord, "--base-branch", "coord");
    expect(stderr).toContain("changes since coord (--base-branch,");
    expect(status).toBe(0);
  });

  it("refuses an upstream that does not resolve", () => {
    git(bare, "config", "branch.worker.remote", "origin");
    git(bare, "config", "branch.worker.merge", "refs/heads/gone");
    const { status, stderr } = affected(worker);
    expect(stderr).toContain("the upstream of worker, origin/gone, does not exist here");
    expect(status).toBe(1);
  });

  it("falls back to origin/HEAD without an upstream, and refuses without either", () => {
    git(bare, "config", "--remove-section", "branch.worker");
    const missing = affected(worker);
    expect(missing.stderr).toContain("the branch has no upstream and origin/HEAD is not set");
    expect(missing.status).toBe(1);

    git(bare, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const { status, stderr } = affected(worker);
    expect(stderr).toContain("changes since origin/main (origin/HEAD,");
    expect(status).toBe(0);
  });
});

describe("server test-map coverage file URLs", () => {
  const converter = path.resolve(import.meta.dirname, "../../scripts/test-map-server-coverage.mjs");

  it.each(["literal", "encoded", "literal-exact"] as const)(
    "maps called dynamic-route functions with %s script URLs",
    (form) => {
      // The converter's root is the child's cwd, which the OS reports resolved.
      // On macOS the temp dir is behind the /var -> /private/var symlink.
      const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "test-map-server-")));
      try {
        const sourcePath = "src/app/api/trpc/[trpc]/route.ts";
        const sourceFile = path.join(root, sourcePath);
        mkdirSync(path.dirname(sourceFile), { recursive: true });
        const source = "function GET() { return 1; }";
        writeFileSync(sourceFile, source);
        const encoded = pathToFileURL(sourceFile).href;
        const literal = encoded.replaceAll("%5B", "[").replaceAll("%5D", "]");
        const url = form === "encoded" ? encoded : literal;
        const key = form === "literal-exact" ? literal : encoded;
        const coverage = path.join(root, "coverage");
        mkdirSync(coverage);
        writeFileSync(
          path.join(coverage, "labels.jsonl"),
          JSON.stringify({
            spec: "e2e/dynamic-route.spec.ts",
            file: "take.json",
          }) + "\n",
        );
        writeFileSync(
          path.join(coverage, "take.json"),
          JSON.stringify({
            result: [
              {
                url,
                functions: [{ ranges: [{ startOffset: 0, endOffset: source.length, count: 1 }] }],
              },
              { url: "node:internal/example", functions: [] },
            ],
            "source-map-cache": {
              ...(form === "literal-exact" ? { [encoded]: {} } : {}),
              [key]: {
                lineLengths: [source.length],
                data: { version: 3, sources: [encoded], names: [], mappings: "AAAA" },
              },
            },
          }),
        );
        const out = path.join(root, "out.json");
        const run = spawnSync(process.execPath, [converter, coverage, out], {
          cwd: root,
          encoding: "utf8",
        });
        expect(run.status, run.stderr).toBe(0);
        expect(run.stderr).toBe("test-map-server-coverage: 1 specs from 1 takes\n");
        expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
          "e2e/dynamic-route.spec.ts": { [sourcePath]: ["GET"] },
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

it("weights both tenant server modes as one spec without accepting repeated project reports", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "test-map-tenant-"));
  try {
    mkdirSync(path.join(root, "scripts"));
    symlinkSync(
      path.resolve(import.meta.dirname, "../../node_modules"),
      path.join(root, "node_modules"),
      "dir",
    );
    for (const name of ["test-map.mjs", "test-map-scopes.mjs"])
      writeFileSync(
        path.join(root, "scripts", name),
        readFileSync(path.join(path.dirname(TEST_MAP), name)),
      );
    const map = path.join(root, "test-map.json");
    writeFileSync(map, JSON.stringify({ weights: {}, coverage: {} }));
    const report = path.join(root, "merged.xml");
    const enabled =
      '<testsuite name="account-subdomains.spec.ts" hostname="account-subdomains" time="2.5"></testsuite>';
    const rollback =
      '<testsuite name="account-subdomains.spec.ts" hostname="account-subdomains-rollback" time="3.1"></testsuite>';
    const run = () =>
      spawnSync(
        process.execPath,
        [
          path.join(root, "scripts/test-map.mjs"),
          "weights",
          "--lane",
          "test-app-e2e",
          "--shards",
          "1",
          "--forks",
          "2",
          report,
        ],
        { encoding: "utf8" },
      );
    writeFileSync(report, `<testsuites>${enabled}${rollback}</testsuites>`);
    const result = run();
    expect(result.stderr).toContain("weights rewritten");
    expect(result.status).toBe(0);
    expect(JSON.parse(readFileSync(map, "utf8"))).toMatchObject({
      weights: { "test-app-e2e": { "account-subdomains.spec.ts": 5.6 } },
    });
    writeFileSync(report, `<testsuites>${enabled}${rollback}${enabled}</testsuites>`);
    expect(run().stderr).toContain("account-subdomains.spec.ts reported twice");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
