import * as providerModule from "@/server/git/provider";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { useFakeContentionClock, LOCK_TIMEOUT_POLICY_ATTEMPTS } from "../helpers/contention-clock";
import { sealTestSecret } from "../helpers/secrets";
/**
 * Tests for `project.checkBranchExists` — the tRPC endpoint backing custom
 * base-branch validation in the task-setup UI (and startTask's server-side
 * guard). The git-layer `checkBranchExists()` itself is unit-tested in
 * tests/git/check-branch-exists.test.ts; here we cover the router's own
 * wiring: ownership enforcement and GitProviderError → BAD_REQUEST mapping
 * (via the shared `rethrowListFilesError`, mirroring `listRepoFiles`).
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { getAuth } from "@/server/auth/auth";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { GitProviderError } from "@/server/git/errors";

vi.mock("@/server/git/validate-project-credentials", async () => {
  const actual = await vi.importActual<typeof import("@/server/git/validate-project-credentials")>(
    "@/server/git/validate-project-credentials",
  );
  return {
    ...actual,
    checkBranchExists: vi.fn(),
  };
});

import { checkBranchExists } from "@/server/git/validate-project-credentials";

beforeEach(() => {
  vi.mocked(checkBranchExists).mockReset();
});

describe("project.checkBranchExists", () => {
  it.each(["branch", "files"] as const)(
    "retries raw and relayed unsent contention for %s, maps exhaustion to CONFLICT",
    async (operation) => {
      const { db, pglite } = await createTestDatabase();
      const clock = useFakeContentionClock();
      let restoreProvider: (() => void) | undefined;
      try {
        const auth = await getAuth();
        const { headers, organizationId } = await signUpAndCreateOrganization({
          auth,
          email: `contention-${operation}@example.com`,
          password: "password12345",
          handle: `contention-${operation}`,
          organizationHandle: `contention-${operation}-org`,
        });
        const ctx = await createTRPCContext(headers);
        ctx.db = db;
        const caller = appRouter.createCaller(ctx);
        const project = await caller.project.createForAccount({
          accountId: organizationId,
          slug: `contention-${operation}`,
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        });
        if (!project) throw new Error("project not created");
        const check = operation === "branch" ? vi.mocked(checkBranchExists) : vi.fn();
        if (operation === "files") {
          const provider = vi
            .spyOn(providerModule, "createGitProviderForProject")
            .mockResolvedValue({ listFiles: check } as never);
          restoreProvider = () => {
            provider.mockRestore();
          };
        }
        const invoke = (ref: string) =>
          operation === "branch"
            ? caller.project.checkBranchExists({ projectId: project.id, branch: ref })
            : caller.project.listRepoFiles({ projectId: project.id, ref });
        const proof = new UnsentDispatchContentionError("provider dispatch fence", "55P03");
        const result = operation === "branch" ? { exists: true } : { files: ["README.md"] };
        check
          .mockRejectedValueOnce(Object.assign(new Error("lock timeout"), { code: "55P03" }))
          .mockRejectedValueOnce(proof)
          .mockResolvedValue(result);
        await expect(invoke("eventual")).resolves.toEqual(result);
        expect(check).toHaveBeenCalledTimes(3);
        check.mockClear().mockRejectedValue(proof);
        await expect(invoke("busy")).rejects.toMatchObject({
          code: "CONFLICT",
          message: "busy, try again",
        });
        expect(check).toHaveBeenCalledTimes(LOCK_TIMEOUT_POLICY_ATTEMPTS);
      } finally {
        restoreProvider?.();
        clock.restore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("returns {exists:true} when the branch check resolves true", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "cbe1@example.com",
        password: "password12345",
        handle: "cbe1",
        organizationHandle: "cbe1-org",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const gitToken = await sealTestSecret(db, organizationId, "tok");
      const project = await caller.project.createForAccount({
        accountId: organizationId,
        slug: "cbe-p1",
        repoUrl: "https://github.com/o/r",
        defaultBranch: "main",
        gitProvider: "github",
        gitToken,
      });
      if (!project) throw new Error("project not created");

      vi.mocked(checkBranchExists).mockResolvedValue({ exists: true });

      const result = await caller.project.checkBranchExists({
        projectId: project.id,
        branch: "feature-base",
      });
      expect(result).toEqual({ exists: true });
      expect(checkBranchExists).toHaveBeenCalledWith(
        { projectId: project.id, actor: { userId }, branch: "feature-base" },
        db,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns {exists:false} when the branch check resolves false", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "cbe2@example.com",
        password: "password12345",
        handle: "cbe2",
        organizationHandle: "cbe2-org",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = await caller.project.createForAccount({
        accountId: organizationId,
        slug: "cbe-p2",
        repoUrl: "https://github.com/o/r",
        defaultBranch: "main",
        gitProvider: "github",
        gitToken: await sealTestSecret(db, organizationId, "tok"),
      });
      if (!project) throw new Error("project not created");

      vi.mocked(checkBranchExists).mockResolvedValue({ exists: false });

      const result = await caller.project.checkBranchExists({
        projectId: project.id,
        branch: "no-such-branch",
      });
      expect(result).toEqual({ exists: false });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("maps a GitProviderError (auth/network failure) to BAD_REQUEST", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "cbe3@example.com",
        password: "password12345",
        handle: "cbe3",
        organizationHandle: "cbe3-org",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = await caller.project.createForAccount({
        accountId: organizationId,
        slug: "cbe-p3",
        repoUrl: "https://github.com/o/r",
        defaultBranch: "main",
        gitProvider: "github",
        gitToken: await sealTestSecret(db, organizationId, "tok"),
      });
      if (!project) throw new Error("project not created");

      vi.mocked(checkBranchExists).mockRejectedValue(
        new GitProviderError("GitHub rejected the token or it cannot access this repository.", 401),
      );

      await expect(
        caller.project.checkBranchExists({ projectId: project.id, branch: "feature-base" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects with NOT_FOUND when the caller does not own the project", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers: ownerHeaders, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "cbe4-owner@example.com",
        password: "password12345",
        handle: "cbe4-owner",
        organizationHandle: "cbe4-owner-org",
      });
      const ctxOwner = await createTRPCContext(ownerHeaders);
      ctxOwner.db = db;
      const callerOwner = appRouter.createCaller(ctxOwner);
      const project = await callerOwner.project.createForAccount({
        accountId: organizationId,
        slug: "cbe-p4",
        repoUrl: "https://github.com/o/r",
        defaultBranch: "main",
        gitProvider: "github",
        gitToken: await sealTestSecret(db, organizationId, "tok"),
      });
      if (!project) throw new Error("project not created");

      const { headers: outsiderHeaders } = await signUpAndCreateOrganization({
        auth,
        email: "cbe4-b@example.com",
        password: "password12345",
        handle: "cbe4-b",
        organizationHandle: "cbe4-b-org",
      });
      const ctxB = await createTRPCContext(outsiderHeaders);
      ctxB.db = db;
      const callerB = appRouter.createCaller(ctxB);

      await expect(
        callerB.project.checkBranchExists({ projectId: project.id, branch: "feature-base" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(checkBranchExists).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
