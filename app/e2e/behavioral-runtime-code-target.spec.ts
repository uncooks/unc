import { connectNativeForgeAutomation, createGitLabWebhooks } from "./helpers/gitlab-webhooks";
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { expectTaskStateRow } from "./helpers/sidebar";
import { settleAgentDataRemovals } from "./helpers/behavioral-dormancy";
import {
  awaitsRelease,
  commits,
  editsFiles,
  responds,
  script,
  submitsPlan,
} from "./helpers/agent-script";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState, worktreeHead } from "./helpers/behavioral-state";
import { required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";

const exec = promisify(execFile);
const BRANCH = "feature/trigger-head";
const PATH = "src/tray/trigger-head.ts";
const ATTENTION_EXTERNAL_MOVE =
  "PR branch moved externally — Archive this task, then send a follow-up to reopen it on the current PR head";

async function waitForAuthoredCommit(
  state: ReturnType<typeof behavioralState>,
  worktree: string,
  startingHead: string,
): Promise<string> {
  let head = startingHead;
  await expect
    .poll(
      async () => {
        head = await worktreeHead(worktree);
        return head;
      },
      { timeout: 60_000 },
    )
    .not.toBe(startingHead);
  expect(head).toMatch(/^[a-f0-9]{40}$/);
  await expect
    .poll(
      async () =>
        (await state.artifacts()).artifacts.some(
          (artifact) =>
            artifact.type === "commit" &&
            artifact.refData.branch === BRANCH &&
            artifact.refData.sha === head,
        ),
      { timeout: 60_000 },
    )
    .toBe(true);
  return head;
}

for (const externalMove of [false, true]) {
  test(`trigger-head event executes on its existing branch: external move=${externalMove}`, async ({
    page,
  }, info) => {
    test.setTimeout(420_000);
    await withBehavioralRuntime(
      page,
      info,
      {
        fakeGitLab: true,
        coordinatorBranch: BRANCH,
        scenario: (unique, provider) => ({ ...behavioralScenario(unique, provider), tasks: [] }),
      },
      async (fixture) => {
        const provider = required(fixture.provider, "GitLab provider");
        const initial = await provider.seedBranch(BRANCH);
        const beforeRefs = await provider.remoteRefs();
        await fixture.boot();
        const { client, projectId, workflowId } = fixture.seeded;
        await fixture.shutdownRuntime();
        const admitted = await client.e2e.admitTriggerHeadScenario.mutate({
          projectId,
          workflowId,
          runtimeId: fixture.runtimeId,
          target: {
            kind: "trigger_pr_head",
            repository: { provider: "gitlab", repoUrl: provider.repoUrl, forgeRepoId: "1" },
            branch: BRANCH,
            baseBranch: "main",
            initialHeadSha: initial,
          },
          title: "Continue the triggering PR",
          content: "Commit a small change on the existing PR branch.",
        });
        const snapshot = required(
          await client.task.snapshot.query({ projectId, taskId: admitted.taskId }),
          "Task",
        );
        const task = {
          id: admitted.taskId,
          slug: snapshot.task.slug,
          number: snapshot.task.number,
        };
        const state = behavioralState({ seeded: fixture.seeded, task });
        const checkedOut = fixture.gate("target-checkout");
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                awaitsRelease(checkedOut, { timeoutMs: 120_000 }),
                submitsPlan("# Plan\n\nCommit on the triggering PR branch."),
                responds("Plan ready."),
              )
              .on(
                PLAN_APPROVED,
                editsFiles({ [PATH]: "export const triggerHead = true;\n" }),
                commits("feat: continue the triggering PR", [PATH]),
                responds("Committed the PR change."),
              ),
          ).build(),
          task,
        );
        await fixture.restartRuntime();
        await client.e2e.runRoutedTaskAutoStart.mutate({ projectId });
        await fixture.navigate(task);
        await fixture.waitForGate(checkedOut);
        const coordinator = required(
          (await state.agents()).agents.find((agent) => agent.wireName === "coordinator"),
          "Coordinator",
        );
        expect(coordinator.branchName).toBe(BRANCH);
        expect(await worktreeHead(coordinator.worktreePath)).toBe(initial);
        expect(
          (
            await exec("git", ["-C", coordinator.worktreePath, "branch", "--show-current"])
          ).stdout.trim(),
        ).toBe(BRANCH);
        let remote = initial;
        if (externalMove) remote = await provider.advanceBranch(BRANCH);
        await fixture.release(checkedOut);
        const committed = await waitForAuthoredCommit(state, coordinator.worktreePath, initial);
        await client.task.gitPush.mutate({ projectId, taskId: task.id });
        if (externalMove) {
          await expect
            .poll(async () => (await state.task())?.task.codeTargetPushRefused, { timeout: 60_000 })
            .toBe(true);
          expect(provider.branchHead(BRANCH)).toBe(remote);
          await expect(
            page.getByTestId(`sidebar-task-link-${task.id}`).first().getByRole("img"),
          ).toHaveAttribute("aria-label", /PR branch moved externally — Archive this task/);
          const refusal = page.getByText(
            /^Push failed: PR branch moved externally; push refused\. Details: ExpectedRemoteRefMoved:/,
          );
          await expect(refusal).toBeVisible();
          await expect(refusal).toContainText(remote);
          await expect(refusal).toContainText(initial);
          await expectTaskStateRow(page, "Needs attention", ATTENTION_EXTERNAL_MOVE);
        } else {
          await expect.poll(() => provider.branchHead(BRANCH), { timeout: 60_000 }).toBe(committed);
          expect(committed).not.toBe(initial);
        }
        expect(await provider.remoteRefs()).toEqual({
          ...beforeRefs,
          [`refs/heads/${BRANCH}`]: externalMove ? remote : committed,
        });
        expect(
          provider.requests.filter(
            (request) =>
              request.method === "POST" &&
              (request.path.endsWith("/merge_requests") ||
                request.path.endsWith("/repository/branches")),
          ),
        ).toEqual([]);
        await page.goto("about:blank");
      },
    );
  });
}

test("trigger-head task diff is served from a snapshot against the remote PR base", async ({
  page,
}, info) => {
  test.setTimeout(420_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      coordinatorBranch: BRANCH,
      scenario: (unique, provider) => ({ ...behavioralScenario(unique, provider), tasks: [] }),
    },
    async (fixture) => {
      const provider = required(fixture.provider, "GitLab provider");
      const baseBranch = "release/validation";
      const oldBase = await provider.seedBranch(baseBranch);
      const initial = await provider.seedBranch(BRANCH, baseBranch);
      const created = await fetch(
        new URL("/api/v4/projects/fixture%2Frepository/merge_requests", provider.repoUrl),
        {
          method: "POST",
          headers: {
            "private-token": "loopback-fixture-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            source_branch: BRANCH,
            target_branch: baseBranch,
            title: "Existing PR",
          }),
        },
      );
      expect(created.status).toBe(201);
      await fixture.boot();
      const { client, projectId, workflowId } = fixture.seeded;
      await fixture.shutdownRuntime();
      const admitted = await client.e2e.admitTriggerHeadScenario.mutate({
        projectId,
        workflowId,
        runtimeId: fixture.runtimeId,
        target: {
          kind: "trigger_pr_head",
          repository: { provider: "gitlab", repoUrl: provider.repoUrl, forgeRepoId: "1" },
          branch: BRANCH,
          baseBranch,
          initialHeadSha: initial,
        },
        title: "Continue the triggering PR",
        content: "Commit a small change on the existing PR branch.",
      });
      const snapshot = required(
        await client.task.snapshot.query({ projectId, taskId: admitted.taskId }),
        "Task",
      );
      const task = {
        id: admitted.taskId,
        slug: snapshot.task.slug,
        number: snapshot.task.number,
      };
      const state = behavioralState({ seeded: fixture.seeded, task });
      const checkedOut = fixture.gate("target-checkout");
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              awaitsRelease(checkedOut, { timeoutMs: 120_000 }),
              submitsPlan("# Plan\n\nCommit on the triggering PR branch."),
              responds("Plan ready."),
            )
            .on(
              PLAN_APPROVED,
              editsFiles({ [PATH]: "export const triggerHead = true;\n" }),
              commits("feat: continue the triggering PR", [PATH]),
              responds("Committed the PR change."),
            ),
        ).build(),
        task,
      );
      await fixture.restartRuntime();
      await client.e2e.runRoutedTaskAutoStart.mutate({ projectId });
      await fixture.navigate(task);
      await fixture.waitForGate(checkedOut);
      const coordinator = required(
        (await state.agents()).agents.find((agent) => agent.wireName === "coordinator"),
        "Coordinator",
      );
      expect(coordinator.branchName).toBe(BRANCH);
      expect(await worktreeHead(coordinator.worktreePath)).toBe(initial);
      expect(
        (
          await exec("git", ["-C", coordinator.worktreePath, "branch", "--show-current"])
        ).stdout.trim(),
      ).toBe(BRANCH);
      await fixture.release(checkedOut);
      const committed = await waitForAuthoredCommit(state, coordinator.worktreePath, initial);
      await client.task.gitPush.mutate({ projectId, taskId: task.id });

      await expect.poll(() => provider.branchHead(BRANCH), { timeout: 60_000 }).toBe(committed);
      const readDiff = () =>
        client.diff.getScopeDiff.query({ projectId, taskId: task.id, scope: "task" });
      await expect
        .poll(async () => (await readDiff()).snapshotId, { timeout: 60_000 })
        .toBeTruthy();
      const diff = await readDiff();
      expect(diff.snapshotId).toBeTruthy();
      expect(diff.baseLabel).toBe(baseBranch);
      expect(diff.base).toBe(oldBase);
      expect(diff.files.map((file) => file.path)).toContain(PATH);
      expect(diff.snapshotAt).toEqual(expect.any(String));
      expect(Number.isFinite(Date.parse(required(diff.snapshotAt, "Snapshot capture time")))).toBe(
        true,
      );
      await page.goto("about:blank");
    },
  );
});

test("trigger-head initial refusal recovers through Archive and human follow-up", async ({
  page,
}, info) => {
  test.setTimeout(420_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      bindAgentPrograms: true,
      coordinatorBranch: BRANCH,
      scenario: (unique, provider) => ({ ...behavioralScenario(unique, provider), tasks: [] }),
    },
    async (fixture) => {
      const provider = required(fixture.provider, "GitLab provider");
      const initial = await provider.seedBranch(BRANCH);
      const title = "Recover an initial checkout refusal";
      const description = "Continue work on the triggering PR branch.";
      const created = await fetch(
        new URL("/api/v4/projects/fixture%2Frepository/merge_requests", provider.repoUrl),
        {
          method: "POST",
          headers: {
            "private-token": "loopback-fixture-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            source_branch: BRANCH,
            target_branch: "main",
            title,
            description,
          }),
        },
      );
      expect(created.status).toBe(201);
      await fixture.boot({ deferNavigation: true });
      fixture.holdRoutedSpawns();
      const { client, projectId, workflowId } = fixture.seeded;
      const actor = required(await client.user.getSelf.query(), "Member");
      // Archive verifies the original signed delivery, not a branch-name match.
      const hooks = createGitLabWebhooks({ provider, baseURL: info.project.use.baseURL ?? "" });
      const authorityConfig = await connectNativeForgeAutomation(
        fixture.seeded,
        fixture.runtimeId,
        actor.id,
      );
      const handle = "author-" + projectId.slice(0, 12);
      await client.e2e.seedForgeWriter.mutate({
        projectId,
        provider: "gitlab",
        providerUserId: "2",
        login: "pr-author",
        email: handle + "@unc.invalid",
        handle,
        loopbackGitlabInstance: true,
      });
      provider.setMemberAccessLevel("2", 40);
      const loop = await client.loop.create.mutate({
        projectId,
        action: "create",
        name: "Recover PR head",
        runAsUserId: actor.id,
        workflowId,
        runtimeId: fixture.runtimeId,
        trigger: {
          provider: "gitlab",
          eventTypes: ["gitlab.pr.updated"],
          authorityConfig,
          conditions: [{ path: "payload.action", op: "eq", value: "open" }],
        },
        config: {
          title: "{payload.title}",
          brief: "{payload.body}",
          content: "{payload.body}",
          product: "code",
          workOn: "trigger_pr_head",
          requirePlanApproval: false,
          validationEffort: "off",
        },
      });
      await hooks.ensureRegistered(client, projectId);
      const opened = hooks.mergeRequestHook(1, "resolved");
      opened.body.user = { id: 2, username: "pr-author" };
      const attrs = opened.body.object_attributes;
      if (!attrs || typeof attrs !== "object" || Array.isArray(attrs))
        throw new Error("Missing MR");
      opened.body.object_attributes = { ...attrs, title, description, action: "open" };
      expect((await hooks.deliver(opened)).status).toBe(200);
      const flow = () => client.e2e.getInboxFlowState.query({ projectId, loopId: loop.id });
      await expect.poll(async () => (await flow()).tasks.length, { timeout: 40000 }).toBe(1);
      const task = required((await flow()).tasks[0], "Admitted task");
      expect(task.codeTarget).toMatchObject({ branch: BRANCH, initialHeadSha: initial });
      const state = behavioralState({ seeded: fixture.seeded, task });
      const adopted = fixture.gate("initial-refusal-adopted");
      const followup = "Adopt the current PR head and continue.";
      await fixture.program(
        "coordinator",
        idleReplies(
          script().on(
            followup,
            awaitsRelease(adopted, { timeoutMs: 120_000 }),
            editsFiles({ [PATH]: "export const recovered = true;\n" }),
            commits("feat: continue after initial refusal", [PATH]),
            responds("Recovered on the current PR head."),
          ),
        ).build(),
        task,
      );
      const remote = await provider.advanceBranch(BRANCH);
      expect(remote).not.toBe(initial);
      fixture.releaseRoutedSpawns();
      await fixture.navigate(task);
      await expect
        .poll(
          async () =>
            (await state.agents()).agents.find((agent) => agent.wireName === "coordinator")
              ?.errorType,
          { timeout: 60_000 },
        )
        .toBe("code_target_spawn_refused");
      expect(provider.branchHead(BRANCH)).toBe(remote);
      const archive = page.getByRole("button", { name: "Archive", exact: true });
      await expect(archive).toBeEnabled();
      await archive.click();
      const dialog = page.getByRole("alertdialog", { name: "Archive task?" });
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Archive task", exact: true }).click();
      await state.waitForPhase("closed");
      await settleAgentDataRemovals({ seeded: fixture.seeded, task });
      const refused = required(
        (await state.agents()).agents.find((agent) => agent.wireName === "coordinator"),
        "Archived coordinator",
      );
      expect(refused.worktreePath).toBe("");
      const checkoutEntries = await readdir(join(fixture.reposDir, "worktrees"), {
        recursive: true,
        withFileTypes: true,
      }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      expect(checkoutEntries.map((entry) => entry.name)).not.toContain(String(refused.id));
      await client.task.sendCoordinatorInput.mutate({
        ...state.owner,
        text: followup,
        commandId: crypto.randomUUID(),
      });
      await fixture.waitForGate(adopted);
      const coordinator = required(
        (await state.agents()).agents.find((agent) => agent.wireName === "coordinator"),
        "Recovered coordinator",
      );
      expect(coordinator.branchName).toBe(BRANCH);
      expect(await worktreeHead(coordinator.worktreePath)).toBe(remote);
      expect((await state.task())?.taskState).toMatchObject({
        cycle: 2,
        phase: "execute",
        outcome: null,
      });
      expect(provider.branchHead(BRANCH)).toBe(remote);
      await fixture.release(adopted);
      const committed = await waitForAuthoredCommit(state, coordinator.worktreePath, remote);
      await client.task.gitPush.mutate(state.owner);
      await expect.poll(() => provider.branchHead(BRANCH), { timeout: 60_000 }).toBe(committed);
      expect((await state.task())?.task.codeTargetPushRefused).toBe(false);
      await assertScriptedTurns(fixture, ["coordinator"], task);
      await page.goto("about:blank");
    },
  );
});

test("a no-op push cannot adopt an external head and authorize its overwrite", async ({
  page,
}, info) => {
  test.setTimeout(420_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      coordinatorBranch: BRANCH,
      scenario: (unique, provider) => ({ ...behavioralScenario(unique, provider), tasks: [] }),
    },
    async (fixture) => {
      const provider = required(fixture.provider, "GitLab provider");
      const initial = await provider.seedBranch(BRANCH);
      await fixture.boot();
      const { client, projectId, workflowId } = fixture.seeded;
      await fixture.shutdownRuntime();
      const admitted = await client.e2e.admitTriggerHeadScenario.mutate({
        projectId,
        workflowId,
        runtimeId: fixture.runtimeId,
        target: {
          kind: "trigger_pr_head",
          repository: { provider: "gitlab", repoUrl: provider.repoUrl, forgeRepoId: "1" },
          branch: BRANCH,
          baseBranch: "main",
          initialHeadSha: initial,
        },
        title: "Refuse implicit adoption through a no-op push",
        content: "Hold the coordinator while the push lease boundary is exercised.",
      });
      const snapshot = required(
        await client.task.snapshot.query({ projectId, taskId: admitted.taskId }),
        "Task",
      );
      const task = { id: admitted.taskId, slug: snapshot.task.slug, number: snapshot.task.number };
      const state = behavioralState({ seeded: fixture.seeded, task });
      const owner = { projectId, taskId: task.id };
      const inspect = () => client.e2e.inspectCodeTargetPushState.query(owner);
      const hold = fixture.gate("hold-no-op-push-attack");
      await fixture.program(
        "coordinator",
        idleReplies(
          script().turn(
            awaitsRelease(hold, { timeoutMs: 120_000 }),
            responds("Push boundary checked."),
          ),
        ).build(),
        task,
      );
      await fixture.restartRuntime();
      await client.e2e.runRoutedTaskAutoStart.mutate({ projectId });
      await fixture.navigate(task);
      await fixture.waitForGate(hold);
      const coordinator = required(
        (await state.agents()).agents.find((agent) => agent.wireName === "coordinator"),
        "Coordinator",
      );
      const worktree = coordinator.worktreePath;
      expect(coordinator.branchName).toBe(BRANCH);
      expect(await worktreeHead(worktree)).toBe(initial);
      await expect.poll(async () => (await inspect()).task.lease).toBe(initial);
      const confirmed = (await inspect()).task;
      expect(confirmed.pushRefusedAt).toBeNull();
      expect((await inspect()).pushes).toEqual([]);

      const external = await provider.advanceBranch(BRANCH);
      expect(external).not.toBe(initial);
      await exec("git", ["-C", worktree, "-c", "http.sslVerify=false", "fetch", "origin", BRANCH]);
      await exec("git", ["-C", worktree, "reset", "--hard", external]);
      expect(await worktreeHead(worktree)).toBe(external);
      expect((await exec("git", ["-C", worktree, "branch", "--show-current"])).stdout.trim()).toBe(
        BRANCH,
      );
      await client.task.gitPush.mutate(owner);
      await expect
        .poll(async () => (await inspect()).pushes, { timeout: 60_000 })
        .toEqual([
          {
            state: "failed",
            errorClass: "remote_head_moved",
            expectedRemoteHeadSha: initial,
            attemptedHeadSha: null,
          },
        ]);
      const refused = (await inspect()).task;
      expect(refused.lease).toBe(initial);
      expect(refused.epoch).toBe(confirmed.epoch);
      expect(refused.pushRefusedAt).not.toBeNull();
      // branchHead reads the bare remote with git show-ref, not a cached API head.
      expect(provider.branchHead(BRANCH)).toBe(external);
      const attention = page.getByTestId(`sidebar-task-link-${task.id}`).first().getByRole("img");
      await expect(attention).toHaveAttribute(
        "aria-label",
        /PR branch moved externally — Archive this task/,
      );
      await expectTaskStateRow(page, "Needs attention", ATTENTION_EXTERNAL_MOVE);

      await exec("git", ["-C", worktree, "reset", "--hard", initial]);
      await exec("git", [
        "-C",
        worktree,
        "-c",
        "user.name=Attack fixture",
        "-c",
        "user.email=attack@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "Attempt to overwrite the external head",
      ]);
      const overwrite = await worktreeHead(worktree);
      expect(overwrite).not.toBe(initial);
      expect(overwrite).not.toBe(external);
      expect((await exec("git", ["-C", worktree, "rev-parse", "HEAD^"])).stdout.trim()).toBe(
        initial,
      );
      await expect(client.task.gitPush.mutate(owner)).rejects.toMatchObject({
        data: { code: "INTERNAL_SERVER_ERROR" },
      });
      expect((await inspect()).task).toEqual(refused);
      expect((await inspect()).pushes).toHaveLength(1);
      expect(provider.branchHead(BRANCH)).toBe(external);
      await expect(attention).toHaveAttribute(
        "aria-label",
        /PR branch moved externally — Archive this task/,
      );
      await expectTaskStateRow(page, "Needs attention", ATTENTION_EXTERNAL_MOVE);
      await fixture.release(hold);
      await page.goto("about:blank");
    },
  );
});
