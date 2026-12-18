import { sql } from "drizzle-orm";
import { and, eq } from "drizzle-orm";
import {
  accountIntegrations,
  events,
  projectGitRemotes,
  projectBranchRules,
  tasks,
} from "@/server/db/schema";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import type { PinnedExecutionRepository } from "@/server/git/task-repository";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import { insertProjectRemote } from "@/server/git/project-remotes";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { commitSetupTaskEdit } from "@/server/task-state/setup-owner-mutation";
import { readSelectedBaseProvisionIntent } from "@/server/task-state/goal-base-provision-intent";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { seedAccount, seedProjectGitToken } from "../helpers/secrets";
import { projects } from "@/server/db/schema";
/**
 * Tests for `ensureBaseBranchAvailable` (runtime-pinning.ts) — the
 * check-or-provision counterpart to `checkBranchExists` used by
 * `task.startTask`'s custom-base-branch gate.
 *
 * Two dimensions this proves in isolation (no goal-child spawn path exists
 * yet — B2 wires the real caller for `bypassOriginCheck: true`; this is the
 * reusable primitive it will call):
 *  - `bypassOriginCheck: true` skips validation entirely — no
 *    `checkBranchExists` call, no provisioning.
 *  - `provisionIfMissing: true` (goal task setup) creates the branch on
 *    origin via `GitProvider.pushBranch` instead of throwing, when missing.
 *    `provisionIfMissing: false` (regular tasks) preserves the existing
 *    hard-reject.
 *
 * The project provider is mocked with checkBranch and pushBranch methods, so
 * this test never dispatches a provider operation.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { requireRemoteSelection } from "@/server/git/remote-connection";
import { GitProviderError } from "@/server/git/errors";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY } from "@/server/runtime/protocol";

const mockRules = vi.fn<(branch: string) => Promise<{ requiresSignedCommits: boolean | null }>>();
const mockCheckBranch = vi.fn<(branch: string) => Promise<{ exists: boolean }>>();
const mockPolicyEvidence =
  vi.fn<(branch: string) => Promise<{ requiresSignedCommits: boolean } | null>>();

const mockPushBranch = vi.fn((_opts: { branchName: string; baseShaOrRef: string }) =>
  Promise.resolve({ branchName: _opts.branchName, tipSha: "a".repeat(40) }),
);

vi.mock("@/server/git/provider", () => ({
  prepareForgeRuntimeProvider: vi.fn(),
  createGitProviderForSnapshot: vi.fn(() => ({
    branchRules: () => Promise.resolve({ requiresSignedCommits: false }),
  })),
  createGitProviderForProject: vi.fn(() => ({
    pushBranch: mockPushBranch,
    checkBranch: mockCheckBranch,
  })),
}));

import { createGitProviderForProject } from "@/server/git/provider";
import {
  checkSelectedBaseBranch,
  ensureSelectedBaseBranchAvailable,
  ensureBaseBranchAvailable,
} from "@/server/engine/runtime-pinning";

const project = {
  gitProvider: "github" as const,
  repoUrl: "https://github.com/o/r",
  id: "branch-project",
  accountId: "branch-account",
  hasGitToken: true,
  connectionReady: true,
  defaultBranch: "main",
};

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  await seedAccount(db, { id: project.accountId, slug: "branch-account" });
  await db.insert(projects).values({
    id: project.id,
    accountId: project.accountId,
    slug: "branch-project",
    repoUrl: project.repoUrl,
    defaultBranch: project.defaultBranch,
    gitProvider: project.gitProvider,
  });
  await seedProjectGitToken(db, { accountId: project.accountId, projectId: project.id });
  mockRules.mockReset();
  mockRules.mockResolvedValue({ requiresSignedCommits: null });
  mockPolicyEvidence.mockReset();
  mockPolicyEvidence.mockResolvedValue(null);
  mockCheckBranch.mockReset();
  mockPushBranch.mockClear();
  vi.mocked(createGitProviderForProject).mockClear();
  delete process.env.E2E_DB;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await destroyTestDatabase(pglite);
});

describe("ensureBaseBranchAvailable", () => {
  it("bypassOriginCheck skips validation entirely — no checkBranchExists, no provisioning", async () => {
    await ensureBaseBranchAvailable(
      project,
      "goal-branch",
      {
        provisionIfMissing: true,
        bypassOriginCheck: true,
      },
      db,
    );
    expect(mockCheckBranch).not.toHaveBeenCalled();
    expect(mockPushBranch).not.toHaveBeenCalled();
  });

  it("no-op when the branch already exists on origin", async () => {
    mockCheckBranch.mockResolvedValue({ exists: true });
    await expect(
      ensureBaseBranchAvailable(project, "feature-base", { provisionIfMissing: true }, db),
    ).resolves.toBeUndefined();
    expect(mockPushBranch).not.toHaveBeenCalled();
  });

  it("provisionIfMissing:false (regular task) throws GitProviderError instead of provisioning", async () => {
    mockCheckBranch.mockResolvedValue({ exists: false });
    await expect(
      ensureBaseBranchAvailable(project, "no-such-branch", { provisionIfMissing: false }, db),
    ).rejects.toThrow(GitProviderError);
    expect(mockPushBranch).not.toHaveBeenCalled();
  });

  it("provisionIfMissing:true (goal task) creates the missing branch off project.defaultBranch via GitProvider.pushBranch", async () => {
    mockCheckBranch.mockResolvedValue({ exists: false });
    await ensureBaseBranchAvailable(project, "goals-487", { provisionIfMissing: true }, db);
    expect(mockPushBranch).toHaveBeenCalledTimes(1);
    expect(mockPushBranch).toHaveBeenCalledWith({
      branchName: "goals-487",
      baseShaOrRef: "main",
    });
  });

  it("propagates a GitProviderError thrown by checkBranchExists itself (auth/network failure) without provisioning", async () => {
    mockCheckBranch.mockRejectedValue(new GitProviderError("token rejected", 401));
    await expect(
      ensureBaseBranchAvailable(project, "goals-487", { provisionIfMissing: true }, db),
    ).rejects.toThrow(/token rejected/);
    expect(mockPushBranch).not.toHaveBeenCalled();
  });

  it("under E2E_DB, provisioning is skipped even if a mocked checkBranchExists reports the branch missing (defense in depth)", async () => {
    process.env.E2E_DB = "vitest";
    mockCheckBranch.mockResolvedValue({ exists: false });
    await expect(
      ensureBaseBranchAvailable(project, "goals-487", { provisionIfMissing: true }, db),
    ).resolves.toBeUndefined();
    expect(mockPushBranch).not.toHaveBeenCalled();
  });
});

describe("pinned base branch policy", () => {
  let selected: PinnedExecutionRepository;
  let siblingId: string;
  let recipe: {
    projectId: string;
    repoUrl: string;
    branch: string;
    defaultBranch: string;
    bound: {
      remoteId: string;
      repositoryOwner: PinnedExecutionRepository["verifiedOwner"];
      intentEventId: string;
    };
  };

  beforeEach(async () => {
    const [remote, sibling] = await db.transaction(async (tx) => {
      const owner = {
        accountId: project.accountId,
        projectId: project.id,
        state: "attached",
        gitProvider: "github",
        origin: "https://github.com",
        defaultBranch: "main",
      } as const;
      const remote = await insertProjectRemote(tx, {
        ...owner,
        name: "target",
        repoUrl: "https://github.com/o/b",
        forgeRepoId: "19",
      });
      const sibling = await insertProjectRemote(tx, {
        ...owner,
        name: "sibling",
        repoUrl: "https://github.com/o/elsewhere",
        forgeRepoId: "20",
      });
      return [remote, sibling] as const;
    });
    siblingId = sibling.id;
    await db.insert(accountIntegrations).values({
      id: "test-branch-app",
      accountId: project.accountId,
      provider: "github_app",
      externalId: "42",
      displayName: "Branch App",
      accessMode: "all_projects",
      coverage: [{ repoId: "19", fullName: "o/b", key: "o/b" }],
      config: {
        targetLogin: "o",
        targetType: "Organization",
        repositorySelection: "all",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: null,
        capabilities: {
          permissions: { contents: "write", workflows: "write", metadata: "read" },
          events: null,
          appPermissions: null,
          checkedAt: new Date().toISOString(),
        },
      },
    });
    selected = {
      kind: "pinned",
      ref: { accountId: project.accountId, projectId: project.id, remoteId: remote.id },
      remoteName: "secondary",
      savedUrl: "https://github.com/o/b",
      repoUrl: "https://github.com/o/b",
      verifiedOwner: { provider: "github", forgeOrigin: "https://github.com", repositoryId: "19" },
      baseBranch: "topic",
      remoteDefaultBranch: "renamed-default",
      taskWitness: { id: "goal", codeTarget: null, deliveryCode: "required" },
    };
    recipe = {
      projectId: selected.ref.projectId,
      repoUrl: selected.savedUrl,
      branch: selected.baseBranch,
      defaultBranch: "frozen-source",
      bound: {
        remoteId: selected.ref.remoteId,
        repositoryOwner: selected.verifiedOwner,
        intentEventId: "goal-grant-event",
      },
    };
    const remoteCredentials = await import("@/server/git/remote-credentials");
    vi.spyOn(remoteCredentials, "createSelectedBranchProvider").mockImplementation(
      async (db, { ref }) => ({
        anchor: (await requireRemoteSelection(db, ref)).anchor,
        provider: {
          branchRules: mockRules,
          branchPolicyEvidence: mockPolicyEvidence,
          checkBranch: mockCheckBranch,
          pushBranch: mockPushBranch,
        },
      }),
    );
  });

  it("uses the requested branch's live rules; unknown is advisory and signing requirements block", async () => {
    mockCheckBranch.mockResolvedValue({ exists: false });
    await expect(checkSelectedBaseBranch(db, selected, { branch: "amended" })).resolves.toEqual({
      exists: false,
    });
    expect(mockRules).toHaveBeenCalledWith("amended");
    expect(mockCheckBranch).toHaveBeenCalledWith("amended");
    mockRules.mockResolvedValue({ requiresSignedCommits: true });
    mockCheckBranch.mockClear();
    await expect(checkSelectedBaseBranch(db, selected)).rejects.toThrow(/signed/i);
    expect(mockCheckBranch).not.toHaveBeenCalled();
    expect(mockPushBranch).not.toHaveBeenCalled();
  });

  it("settles both signing facts on the exact branch and keeps them through unknown reads", async () => {
    const branch = "release/v2";
    const target = { ...selected, baseBranch: branch };
    const provision = { ...recipe, branch };
    await db.insert(projectBranchRules).values({
      projectId: project.id,
      remoteId: siblingId,
      repoUrl: sql`(select repo_url from project_git_remotes where id=${siblingId})`,
      gitProvider: sql`(select git_provider from project_git_remotes where id=${siblingId})`,
      branch,
      requiresSignedCommits: true,
      checkedAt: new Date(),
    });
    const observations = () =>
      db.select().from(projectBranchRules).where(eq(projectBranchRules.branch, branch));

    expect(await observations()).toMatchObject([{ remoteId: siblingId }]);
    mockRules.mockResolvedValueOnce({ requiresSignedCommits: true });
    await expect(checkSelectedBaseBranch(db, target)).rejects.toThrow("requires signed commits");
    expect(mockCheckBranch).not.toHaveBeenCalled();
    // An existing branch keeps the retained veto through an unknown read.
    mockCheckBranch.mockResolvedValue({ exists: true });
    mockRules.mockRejectedValueOnce(new RuntimeRequiredError());
    await expect(ensureSelectedBaseBranchAvailable(db, target, provision)).rejects.toThrow(
      'Branch "release/v2" requires signed commits',
    );
    expect(await observations()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ remoteId: selected.ref.remoteId, requiresSignedCommits: true }),
      ]),
    );

    mockRules.mockResolvedValueOnce({ requiresSignedCommits: false });
    await expect(ensureSelectedBaseBranchAvailable(db, target, provision)).resolves.toBeUndefined();
    await expect(checkSelectedBaseBranch(db, selected, { branch })).resolves.toEqual({
      exists: true,
    });
    expect(await observations()).toMatchObject(
      expect.arrayContaining([
        expect.objectContaining({ remoteId: siblingId, requiresSignedCommits: true }),
        expect.objectContaining({
          remoteId: selected.ref.remoteId,
          repoUrl: "https://github.com/o/b",
          requiresSignedCommits: false,
        }),
      ]),
    );
    expect(mockCheckBranch.mock.calls).toEqual([[branch], [branch], [branch]]);
    expect(mockPolicyEvidence).not.toHaveBeenCalled();
    expect(mockPushBranch).not.toHaveBeenCalled();
  });

  it("creates a missing branch only after its own fresh, committed clear", async () => {
    const rules = () =>
      db
        .select({ required: projectBranchRules.requiresSignedCommits })
        .from(projectBranchRules)
        .where(
          and(
            eq(projectBranchRules.remoteId, selected.ref.remoteId),
            eq(projectBranchRules.branch, "topic"),
          ),
        );
    await db.insert(projectBranchRules).values({
      projectId: project.id,
      remoteId: selected.ref.remoteId,
      repoUrl: sql`(select repo_url from project_git_remotes where id=${selected.ref.remoteId})`,
      gitProvider: sql`(select git_provider from project_git_remotes where id=${selected.ref.remoteId})`,
      branch: "topic",
      requiresSignedCommits: true,
      checkedAt: new Date(),
    });
    mockCheckBranch.mockResolvedValue({ exists: false });
    // Undecided evidence is retryable; the retained veto is neither used nor erased.
    await expect(ensureSelectedBaseBranchAvailable(db, selected, recipe)).rejects.toMatchObject({
      errorClass: "transient",
    });
    expect(await rules()).toEqual([{ required: true }]);
    // No runtime able to read the evidence waits for one.
    mockPolicyEvidence.mockRejectedValueOnce(new RuntimeRequiredError());
    await expect(ensureSelectedBaseBranchAvailable(db, selected, recipe)).rejects.toBeInstanceOf(
      RuntimeRequiredError,
    );
    mockPolicyEvidence.mockRejectedValueOnce(
      new CommandNotDispatchedError("old runtime", {
        missingCapabilities: [GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY],
      }),
    );
    await expect(ensureSelectedBaseBranchAvailable(db, selected, recipe)).rejects.toBeInstanceOf(
      RuntimeRequiredError,
    );
    const unauthorized = new GitProviderError("token rejected", 401, "unauthorized");
    mockPolicyEvidence.mockRejectedValueOnce(unauthorized);
    await expect(ensureSelectedBaseBranchAvailable(db, selected, recipe)).rejects.toBe(
      unauthorized,
    );
    mockPolicyEvidence.mockResolvedValueOnce({ requiresSignedCommits: true });
    await expect(ensureSelectedBaseBranchAvailable(db, selected, recipe)).rejects.toThrow(
      'Branch "topic" requires signed commits',
    );
    mockRules.mockResolvedValueOnce({ requiresSignedCommits: true });
    await expect(ensureSelectedBaseBranchAvailable(db, selected, recipe)).rejects.toThrow(
      'Branch "topic" requires signed commits',
    );
    expect(mockPolicyEvidence).toHaveBeenCalledTimes(5);
    expect(mockPushBranch).not.toHaveBeenCalled();
    expect(await rules()).toEqual([{ required: true }]);

    mockPolicyEvidence.mockResolvedValueOnce({ requiresSignedCommits: false });
    await ensureSelectedBaseBranchAvailable(db, selected, recipe);
    expect(await rules()).toEqual([{ required: false }]);
    expect(mockPushBranch).toHaveBeenCalledExactlyOnceWith({
      branchName: "topic",
      baseShaOrRef: "refs/heads/frozen-source",
    });
    expect(mockCheckBranch).toHaveBeenCalledTimes(7);
  });

  it("reads again when a newer reservation supersedes a clear, and refuses on its own signing read", async () => {
    const started = Promise.withResolvers<boolean>();
    const resumed = Promise.withResolvers<{ requiresSignedCommits: boolean }>();
    mockRules
      .mockImplementationOnce(() => {
        started.resolve(true);
        return resumed.promise;
      })
      .mockResolvedValueOnce({ requiresSignedCommits: true })
      .mockResolvedValueOnce({ requiresSignedCommits: true });
    const stale = checkSelectedBaseBranch(db, selected);
    const rejected = expect(stale).rejects.toThrow("requires signed commits");
    try {
      await started.promise;
      await expect(checkSelectedBaseBranch(db, selected)).rejects.toThrow(
        "requires signed commits",
      );
    } finally {
      resumed.resolve({ requiresSignedCommits: false });
      await rejected;
    }
    expect(mockRules).toHaveBeenCalledTimes(3);
    expect(await db.select().from(projectBranchRules)).toMatchObject([
      { branch: "topic", requiresSignedCommits: true },
    ]);
    expect(mockCheckBranch).not.toHaveBeenCalled();
  });

  it("settles the explicit branch despite a concurrent remote default change", async () => {
    mockCheckBranch.mockResolvedValue({ exists: true });
    mockRules.mockImplementationOnce(async () => {
      await db
        .update(projectGitRemotes)
        .set({ defaultBranch: "new-default" })
        .where(eq(projectGitRemotes.id, selected.ref.remoteId));
      return { requiresSignedCommits: false };
    });
    await expect(checkSelectedBaseBranch(db, selected)).resolves.toEqual({ exists: true });
    expect(mockCheckBranch).toHaveBeenCalledExactlyOnceWith("topic");
    expect(await db.select().from(projectBranchRules)).toMatchObject([
      { branch: "topic", requiresSignedCommits: false },
    ]);
  });

  it("does not treat a repository-binding or credential refusal as unknown signing rules", async () => {
    const mismatch = new GitProviderError("path reused", 404, "repository_identity_mismatch");
    const unauthorized = new GitProviderError("token rejected", 401, "unauthorized");
    mockRules.mockRejectedValueOnce(mismatch).mockRejectedValueOnce(unauthorized);
    await expect(checkSelectedBaseBranch(db, selected)).rejects.toBe(mismatch);
    expect(mockCheckBranch).not.toHaveBeenCalled();
    mockCheckBranch.mockResolvedValue({ exists: true });
    await expect(ensureSelectedBaseBranchAvailable(db, selected, recipe)).rejects.toBe(
      unauthorized,
    );
    expect(mockCheckBranch).toHaveBeenCalledOnce();
    expect(mockPushBranch).not.toHaveBeenCalled();
  });

  it("uses the frozen source and reconciles ambiguous creation by lookup without repeating the write", async () => {
    mockPolicyEvidence.mockResolvedValue({ requiresSignedCommits: false });
    mockCheckBranch
      .mockResolvedValueOnce({ exists: false })
      .mockResolvedValueOnce({ exists: true });
    mockPushBranch.mockRejectedValueOnce(
      new GitProviderError("unknown creation outcome", null, "ambiguous"),
    );
    await expect(ensureSelectedBaseBranchAvailable(db, selected, recipe)).rejects.toThrow(
      "unknown creation outcome",
    );
    await ensureSelectedBaseBranchAvailable(db, selected, recipe);
    expect(mockPushBranch).toHaveBeenCalledExactlyOnceWith({
      branchName: "topic",
      baseShaOrRef: "refs/heads/frozen-source",
    });
    expect(mockCheckBranch).toHaveBeenCalledTimes(2);
  });

  it.each(["a".repeat(40), "refs/tags/same-name"])(
    "passes the frozen source %s as a literal branch, not a SHA or tag",
    async (sourceRef) => {
      mockCheckBranch.mockResolvedValue({ exists: false });
      mockPolicyEvidence.mockResolvedValue({ requiresSignedCommits: false });
      await ensureSelectedBaseBranchAvailable(db, selected, {
        ...recipe,
        defaultBranch: sourceRef,
      });
      expect(mockPushBranch).toHaveBeenLastCalledWith({
        branchName: "topic",
        baseShaOrRef: `refs/heads/${sourceRef}`,
      });
      const sha = "b".repeat(40);
      await ensureSelectedBaseBranchAvailable(db, selected, {
        ...recipe,
        defaultBranch: sourceRef,
        bound: { ...recipe.bound, sourceSha: sha },
      });
      expect(mockPushBranch).toHaveBeenLastCalledWith({ branchName: "topic", baseShaOrRef: sha });
    },
  );

  it("does not create after an unauthorized lookup", async () => {
    mockCheckBranch.mockRejectedValueOnce(new GitProviderError("token rejected", 401));
    await expect(ensureSelectedBaseBranchAvailable(db, selected, recipe)).rejects.toThrow(
      "token rejected",
    );
    expect(mockPushBranch).not.toHaveBeenCalled();
  });
});

it("persists explicit goal consent at setup save, freezes the source, and revokes across A → B → A", async () => {
  vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
  try {
    const { accountId, projectId, userId } = await scaffoldTask(db, { withWorker: false });
    const [remoteA, remoteB] = await db.transaction(async (tx) => {
      const owned = {
        accountId,
        projectId,
        state: "attached",
        origin: "https://github.com",
        gitProvider: "github",
        defaultBranch: "main",
      } as const;
      const a = await insertProjectRemote(tx, {
        ...owned,
        repoUrl: "https://github.com/o/a",
        forgeRepoId: "7",
      });
      const b = await insertProjectRemote(tx, {
        ...owned,
        repoUrl: "https://github.com/o/b",
        name: "b",
        forgeRepoId: "19",
      });
      return [a, b] as const;
    });
    // Consent needs the selected remote's credential to be ready.
    await db.insert(accountIntegrations).values({
      id: crypto.randomUUID(),
      accountId,
      provider: "github_app",
      externalId: "4242",
      displayName: "Consent installation",
      config: {
        targetLogin: "o",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: null,
        capabilities: {
          events: null,
          appPermissions: null,
          permissions: { metadata: "read", contents: "write", workflows: "write" },
          checkedAt: new Date().toISOString(),
        },
      },
      coverage: [
        { repoId: "7", key: "o/a", fullName: "o/a" },
        { repoId: "19", key: "o/b", fullName: "o/b" },
      ],
    });
    const taskId = crypto.randomUUID();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: taskId,
        projectId,
        kind: "goal",
        number: 2,
        slug: "consent-goal",
        title: "Consent goal",
        content: "",
        createdBy: userId,
        deliveryCode: "required",
        resultRequirement: "required",
        remoteId: remoteA.id,
        baseBranch: "topic",
      }),
      ingress: "browser",
      commandId: "create-consent-goal",
      receipt: { scope: "project", scopeId: projectId },
    });
    async function read() {
      const [row] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
      if (!row) throw new Error("Missing goal");
      const selected = await readTaskExecutionRepository(db, row);
      if (selected.kind !== "pinned") throw new Error("Expected pinned goal");
      return { row, selected, recipe: await readSelectedBaseProvisionIntent(db, row, selected) };
    }
    const input = { taskId, projectId, projectSupportsDeliverable: () => true };
    const before = await read();
    expect(before.recipe).toBeNull();
    await commitSetupTaskEdit(db, input, {
      goalBaseProvision: {
        actor: { userId },
        request: {
          kind: "create_if_missing",
          expectedCardChangeSeq: before.row.cardChangeSeq,
          branch: "topic",
          repositoryOwner: before.selected.verifiedOwner,
          sourceRef: "main",
        },
      },
    });
    const granted = await read();
    expect(granted.row.cardChangeSeq).not.toBe(before.row.cardChangeSeq);
    expect(granted.recipe).toMatchObject({
      branch: "topic",
      defaultBranch: "main",
      bound: { remoteId: remoteA.id, repositoryOwner: { repositoryId: "7" } },
    });
    await db
      .update(projectGitRemotes)
      .set({ defaultBranch: "renamed" })
      .where(eq(projectGitRemotes.id, remoteA.id));
    await commitSetupTaskEdit(db, { ...input, title: "Unrelated setup edit" });
    const renamed = await read();
    expect(renamed.recipe).toEqual(granted.recipe);
    await commitSetupTaskEdit(db, {
      ...input,
      remoteId: remoteB.id,
      baseBranch: "topic",
      expectedCardChangeSeq: renamed.row.cardChangeSeq ?? undefined,
    });
    const moved = await read();
    expect(moved.recipe).toBeNull();
    await commitSetupTaskEdit(db, {
      ...input,
      remoteId: remoteA.id,
      baseBranch: "topic",
      expectedCardChangeSeq: moved.row.cardChangeSeq ?? undefined,
    });
    expect((await read()).recipe).toBeNull();
    const ledger = await db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.taskId, taskId), eq(events.eventType, "GoalBaseProvisionIntent")));
    expect(ledger).toHaveLength(2);
  } finally {
    vi.unstubAllEnvs();
  }
});
