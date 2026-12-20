import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { z } from "zod";
import { readAgentAudit } from "./helpers/agent-script";
import { loginViaApi, skipEmptyWelcome } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { createTrpcClient } from "./helpers/trpc-client";

const git = promisify(execFile);
const sessionMetadata = z.object({
  sessionId: z.uuid(),
  sessionPath: z.string(),
  cwd: z.string(),
  resumedId: z.uuid().nullable(),
  inheritedMessages: z.array(z.unknown()),
});
const parkManifest = z.object({
  baseURL: z.url(),
  projectId: z.string(),
  taskId: z.string(),
  user: z.object({ email: z.email(), password: z.string(), accountId: z.string() }),
  runtimeId: z.string(),
  repoUrl: z.url(),
  baseBranch: z.string(),
  agentId: z.number().int().positive(),
  generation: z.number().int().nonnegative(),
  incarnation: z.uuid(),
  worktreePath: z.string(),
  worktree: z.object({ path: z.string(), device: z.string(), inode: z.string() }),
  branch: z.string(),
  head: z.string().regex(/^[0-9a-f]{40}$/),
  sessionId: z.uuid(),
  fakeAgentDir: z.string(),
  fakeSession: sessionMetadata,
});

const wireEntry = z.object({
  sequence: z.number(),
  direction: z.string(),
  message: z.object({
    command: z
      .object({ type: z.string(), agentId: z.string().optional() })
      .passthrough()
      .optional(),
    signal: z.object({ type: z.string(), agentId: z.string().optional() }).passthrough().optional(),
  }),
});

async function checkout(path: string) {
  const identity = await stat(path, { bigint: true });
  const readGit = async (...args: string[]) =>
    (
      await git("git", args, { cwd: path, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } })
    ).stdout.trim();
  return {
    path,
    device: String(identity.dev),
    inode: String(identity.ino),
    branch: await readGit("symbolic-ref", "--short", "HEAD"),
    head: await readGit("rev-parse", "HEAD"),
    dirty: await readGit("status", "--porcelain"),
  };
}

test("ordinary Resume adopts an acknowledged v35 checkout and Claude session", async ({
  page,
}, testInfo) => {
  const path = process.env.UNC_E2E_CONVERTED_PARK_MANIFEST;
  if (!path) throw new Error("Set UNC_E2E_CONVERTED_PARK_MANIFEST to the retained park manifest.");
  const park = parkManifest.parse(JSON.parse(await readFile(path, "utf8")));
  const owner = { projectId: park.projectId, taskId: park.taskId };
  const fixture = dirname(path);
  const ready = z
    .object({
      ready: z.literal(true),
      runtimeId: z.string(),
      commit: z.string().regex(/^[0-9a-f]{40}$/),
    })
    .parse(JSON.parse(await readFile(join(fixture, "final-ready.json"), "utf8")));
  expect(ready.runtimeId).toBe(park.runtimeId);
  const wire = async () =>
    (await readFile(join(fixture, "final-wire.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => wireEntry.parse(JSON.parse(line)));
  const spawns = (rows: Awaited<ReturnType<typeof wire>>) =>
    rows.filter(
      ({ message }) =>
        message.command?.type === "SpawnAgent" && message.command.agentId === String(park.agentId),
    );

  await loginViaApi(page, park.user, park.baseURL);
  const taskUrl = new URL(`/api/go/task/${park.taskId}`, park.baseURL).href;
  await gotoResolved(page, taskUrl);
  if (new URL(page.url()).pathname === "/onboarding") {
    // The setup fixture can leave the first user's welcome flow unfinished.
    // Skip it in the browser without creating or changing any runtime or repository.
    await skipEmptyWelcome(page);
    await gotoResolved(page, taskUrl);
  }
  const cookie = (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
  const client = createTrpcClient(park.baseURL, cookie);
  const agents = async () => (await client.e2e.agentRows.query(owner)).agents;
  const agent = async () => (await agents()).find((row) => row.id === park.agentId);
  const task = () => client.task.snapshot.query(owner);
  const setup = await client.task.repositorySetup.query(owner);
  expect(setup).toMatchObject({ remoteId: expect.any(String), baseBranch: park.baseBranch });
  const settings = await client.projectRemotes.get.query({
    projectId: park.projectId,
    accountId: park.user.accountId,
  });
  const pinned = settings.remotes.find((remote) => remote.id === setup.remoteId);
  expect(pinned).toMatchObject({ repoUrl: park.repoUrl, state: "attached" });

  const resume = page.getByRole("button", { name: "Resume", exact: true });
  await expect(resume).toBeEnabled();
  expect((await task())?.taskState).toMatchObject({
    phase: "execute",
    pausedAt: expect.any(Date),
  });
  expect(await agent()).toMatchObject({
    pid: null,
    stopReason: "task_paused",
    runtimeId: park.runtimeId,
    executionGeneration: park.generation,
    sessionId: park.sessionId,
    worktreePath: park.worktreePath,
    branchName: park.branch,
  });
  const before = await checkout(park.worktreePath);
  expect(before).toMatchObject({ ...park.worktree, branch: park.branch, head: park.head });
  expect(before.dirty).not.toBe("");
  const audit = () => readAgentAudit(park.fakeAgentDir, park.branch);
  const predecessor = await audit();
  expect(predecessor.length).toBeGreaterThan(0);
  expect(spawns(await wire())).toEqual([]);
  expect(park.fakeSession.resumedId).toBeNull();

  const request = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().includes("/api/trpc/task.resumeTask"),
  );
  await resume.click();
  const admitted = await request;
  expect(admitted.ok()).toBe(true);
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();

  await expect.poll(agent, { timeout: 60_000 }).toMatchObject({
    pid: expect.any(Number),
    runtimeId: park.runtimeId,
    executionGeneration: park.generation + 1,
    sessionId: park.sessionId,
    worktreePath: park.worktreePath,
    branchName: park.branch,
  });
  const successor = await agent();
  expect((await task())?.taskState).toMatchObject({ phase: "execute", pausedAt: null });
  const metadataPath = `${park.fakeAgentDir}/claude-sessions/${park.sessionId}.json`;
  await expect
    .poll(async () => sessionMetadata.parse(JSON.parse(await readFile(metadataPath, "utf8"))), {
      timeout: 40_000,
    })
    .toMatchObject({
      sessionId: park.sessionId,
      resumedId: park.sessionId,
      cwd: park.worktreePath,
    });
  expect(await checkout(park.worktreePath)).toEqual(before);
  const launched = (await audit()).slice(predecessor.length);
  expect(launched.filter((row) => row.path === "/session/resume")).toEqual([
    expect.objectContaining({ pid: successor?.pid, sessionId: park.sessionId }),
  ]);
  const observed = await wire();
  const spawn = spawns(observed);
  const successorIncarnation = z.uuid().parse(spawn[0]?.message.command?.spawnIncarnationId);
  expect(successorIncarnation).not.toBe(park.incarnation);
  expect(spawn).toEqual([
    expect.objectContaining({
      message: expect.objectContaining({
        command: expect.objectContaining({
          taskId: park.taskId,
          agentId: String(park.agentId),
          executionGeneration: park.generation + 1,
          spawnIncarnationId: successorIncarnation,
          adapterType: "claude",
          sessionId: park.sessionId,
          sessionResumePolicy: "required",
          gitConfig: expect.objectContaining({
            repoUrl: park.repoUrl,
            verifiedOwner: {
              provider: "gitlab",
              forgeOrigin: new URL(park.repoUrl).origin,
              repositoryId: pinned?.forgeRepoId,
            },
            worktree: expect.objectContaining({ parentBranch: park.baseBranch }),
            legacyPark: expect.objectContaining({
              frozenRepoUrl: park.repoUrl,
              runtimeId: park.runtimeId,
              worktreePath: park.worktreePath,
              spawnIncarnationId: park.incarnation,
              executionGeneration: park.generation,
              localBranch: { branch: park.branch, headSha: park.head },
            }),
          }),
        }),
      }),
    }),
  ]);
  expect(
    observed.filter(
      ({ message }) =>
        message.signal?.agentId === String(park.agentId) && message.signal.type === "AgentSpawned",
    ),
  ).toEqual([
    expect.objectContaining({
      message: expect.objectContaining({
        signal: expect.objectContaining({
          executionGeneration: park.generation + 1,
          spawnIncarnationId: successorIncarnation,
          pid: successor?.pid,
          worktreePath: park.worktreePath,
        }),
      }),
    }),
  ]);
  await expect
    .poll(async () =>
      (await wire()).filter(
        ({ message }) =>
          message.signal?.agentId === String(park.agentId) &&
          message.signal.type === "SessionStarted",
      ),
    )
    .toMatchObject([
      {
        message: {
          signal: {
            executionGeneration: park.generation + 1,
            spawnIncarnationId: successorIncarnation,
            sessionId: park.sessionId,
          },
        },
      },
    ]);
  expect((await agents()).filter((row) => row.pid !== null).map((row) => row.id)).toEqual([
    park.agentId,
  ]);
  await testInfo.attach("checked-out-and-resumed", {
    contentType: "application/json",
    body: JSON.stringify({
      taskId: park.taskId,
      sourceCommit: ready.commit,
      remoteId: setup.remoteId,
      branch: park.branch,
      head: before.head,
      sessionId: park.sessionId,
      agentId: park.agentId,
      generation: successor?.executionGeneration,
      incarnation: successorIncarnation,
    }),
  });
});
