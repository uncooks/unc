import { eq } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { projects } from "@/server/db/schema";
import { gitOwnersMatch, projectGitRoute, projectRepoSelection } from "@/server/engine/repo";
import { verifiedRepositoryOwnerSchema } from "@/server/git/verified-repository-owner";
import { assertCoverageFence } from "@/server/git/connection";
import {
  currentCredentialAuthority,
  resolveGitCredential,
  verifyGitTransportOwner,
} from "@/server/git/credentials";
import { assertUserCredentialFence } from "@/server/git/user-credential-fence";
import { prepareRepoCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import { authorityForRuntime } from "@/server/runtime/connection";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { lockProjectRow } from "./project-row-lock";
import { lockRuntimeReachabilityForProject, selectUnpinnedRuntime } from "./runtime-pinning";

const WARMUP_ACK_TIMEOUT_MS = 5_000;
const WARMUP_BUDGET_MS = 10_000;

const warmupPolicy = defineDispatchPolicy(
  "project-repo-warmup",
  z.object({
    projectId: z.string(),
    accountId: z.string(),
    repoUrl: z.string(),
    effectiveRepoUrl: z.string(),
    verifiedOwner: verifiedRepositoryOwnerSchema,
    expiresAt: z.number().int().nonnegative(),
    credentialAuthorityHash: z.string().nullable(),
    coverageFence: z
      .object({
        integrationId: z.string(),
        lifecycleRevision: z.number().int(),
        accessRevision: z.number().int(),
      })
      .nullable(),
    principal: z.union([
      z.enum(["pat", "github_app", "gitlab_bot"]),
      z.templateLiteral(["user:", z.string()]),
    ]),
    userFence: z
      .object({ linkId: z.string(), version: z.string(), tokenVersion: z.string() })
      .nullable(),
  }),
  async ({ db, authority }, input, dispatch) => {
    if (!dispatch) return;
    const sent = await authority.runFenced(db, async (tx) => {
      await assertCoverageFence(tx, input.coverageFence);
      await assertUserCredentialFence(tx, input.principal, input.userFence);
      if (!(await lockRuntimeReachabilityForProject(tx, authority.runtimeId, input.projectId)))
        throw new CommandNotDispatchedError("Repository warm-up runtime is unreachable");
      const project = await lockProjectRow(tx, input.projectId, "share");
      const [current] = await tx
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, input.projectId))
        .limit(1);
      const route = current && projectGitRoute(current);
      if (
        project?.accountId !== input.accountId ||
        current?.repoUrl !== input.repoUrl ||
        route?.repoUrl !== input.effectiveRepoUrl ||
        !gitOwnersMatch(route.verifiedOwner, input.verifiedOwner)
      )
        throw new CommandNotDispatchedError("Repository warm-up project changed");
      if (
        input.credentialAuthorityHash !== null &&
        hashTaskStatePayload(await currentCredentialAuthority(tx, input.projectId)) !==
          input.credentialAuthorityHash
      )
        throw new CommandNotDispatchedError("Repository warm-up credential changed");
      if (Date.now() >= input.expiresAt)
        throw new CommandNotDispatchedError("Repository warm-up budget expired");
      dispatch();
      return true;
    });
    if (sent !== true) throw new CommandNotDispatchedError("Repository warm-up session changed");
  },
);

export interface ProjectRepositoryWarmup {
  projectId: string;
  accountId: string;
  repoUrl: string;
  createdBy: string;
}

/** Cache optimization only: a later spawn prepares the repository if this attempt cannot. */
export async function warmProjectRepository(
  db: AppDb,
  input: ProjectRepositoryWarmup,
): Promise<void> {
  const expiresAt = Date.now() + WARMUP_BUDGET_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const assertBudget = () => {
    if (Date.now() >= expiresAt)
      throw new CommandNotDispatchedError("Repository warm-up budget expired");
  };
  try {
    await Promise.race([
      (async () => {
        const runtime = await selectUnpinnedRuntime(db, {
          accountId: input.accountId,
          preferredUserId: input.createdBy,
          presence: "live",
        });
        if (!runtime) return;
        assertBudget();
        const authority = authorityForRuntime(runtime.id);
        if (!authority) return;
        const [project] = await db
          .select(projectRepoSelection())
          .from(projects)
          .where(eq(projects.id, input.projectId));
        const route =
          project && project.accountId === input.accountId && project.repoUrl === input.repoUrl
            ? projectGitRoute(project)
            : null;
        if (!route) return;
        const credential = await resolveGitCredential(db, {
          projectId: input.projectId,
          op: "fetch",
          actor: { userId: input.createdBy },
        });
        await verifyGitTransportOwner(db, {
          accountId: input.accountId,
          provider: route.verifiedOwner.provider,
          repoUrl: route.repoUrl,
          forgeRepoId: route.verifiedOwner.repositoryId,
          credential,
        });
        assertBudget();
        await sendRuntimeCommand(
          runtime.id,
          prepareRepoCommand(route.repoUrl, credential, route.verifiedOwner),
          Math.min(WARMUP_ACK_TIMEOUT_MS, expiresAt - Date.now()),
          authority,
          undefined,
          undefined,
          warmupPolicy.fence(
            { db, authority },
            {
              ...input,
              effectiveRepoUrl: route.repoUrl,
              verifiedOwner: route.verifiedOwner,
              expiresAt,
              credentialAuthorityHash:
                credential.authority === null ? null : hashTaskStatePayload(credential.authority),
              coverageFence: credential.coverageFence,
              principal: credential.principal,
              userFence: credential.userFence ?? null,
            },
          ),
        );
      })(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(new Error("Repository warm-up budget expired"));
        }, WARMUP_BUDGET_MS);
      }),
    ]);
  } catch {
    // Runtime diagnostics can contain repository URLs or credentials; keep this log structural.
    console.warn(`[project.create] repository warm-up skipped for ${input.projectId}`);
  } finally {
    clearTimeout(timeout);
  }
}
