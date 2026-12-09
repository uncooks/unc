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
import { GitProviderError } from "@/server/git/errors";

const mockCheckBranch = vi.fn<(branch: string) => Promise<{ exists: boolean }>>();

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
import { ensureBaseBranchAvailable } from "@/server/engine/runtime-pinning";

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
  mockCheckBranch.mockReset();
  mockPushBranch.mockClear();
  vi.mocked(createGitProviderForProject).mockClear();
  delete process.env.E2E_DB;
});

afterEach(async () => destroyTestDatabase(pglite));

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
