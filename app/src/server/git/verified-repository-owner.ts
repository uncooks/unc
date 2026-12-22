import { z } from "zod";
import { assertCanonicalRepoPath } from "./repo-url";
import { forgeWireIdSchema } from "./schemas";
import type { AgentExecutionRepo } from "@/server/db/schema";

type ForgeProvider = "github" | "gitlab";

/** GitHub's default-port host alias shares an owner, not a transport route. */
export function canonicalVerifiedForgeOrigin(
  repoUrl: string,
  provider: ForgeProvider,
): string | null {
  const url = URL.parse(repoUrl);
  if (url?.protocol !== "https:") return null;
  return provider === "github" && url.origin === "https://www.github.com"
    ? "https://github.com"
    : url.origin;
}

/** A repository id is only meaningful on the forge that issued it. */
export const verifiedRepositoryOwnerSchema = z
  .strictObject({
    provider: z.enum(["github", "gitlab"]),
    forgeOrigin: z.string().max(1024),
    repositoryId: forgeWireIdSchema,
  })
  .refine(
    ({ forgeOrigin, provider }) =>
      forgeOrigin === canonicalVerifiedForgeOrigin(forgeOrigin, provider),
    {
      path: ["forgeOrigin"],
      message: "Expected a canonical HTTPS forge origin",
    },
  );
export type VerifiedRepositoryOwner = z.infer<typeof verifiedRepositoryOwnerSchema>;

/** Check the raw route without changing path spelling or dropping explicit ports. */
export const savedGitRepoUrlSchema = z
  .string()
  .max(4096)
  .refine((value) => {
    // Reject even empty userinfo, query and fragment; '@' in the path is literal.
    if (!/^https?:\/\/[^@/?#]+\/.+$/i.test(value) || /[?#]/.test(value)) return false;
    const url = URL.parse(value);
    if (!url?.hostname || url.username || url.password) return false;
    try {
      assertCanonicalRepoPath(value);
      return true;
    } catch {
      return false;
    }
  }, "Expected a credential-free Git repository URL");

export const effectiveGitRepoUrlSchema = savedGitRepoUrlSchema.refine(
  (value) => URL.parse(value)?.protocol === "https:",
  "Expected an effective HTTPS repository URL",
);

export function repositoryOwnerMatchesEndpoint(input: {
  repoUrl: string;
  verifiedOwner: VerifiedRepositoryOwner;
}): boolean {
  return (
    canonicalVerifiedForgeOrigin(input.repoUrl, input.verifiedOwner.provider) ===
    input.verifiedOwner.forgeOrigin
  );
}

export const verifiedGitRepositorySchema = z
  .strictObject({
    repoUrl: effectiveGitRepoUrlSchema,
    verifiedOwner: verifiedRepositoryOwnerSchema,
  })
  .refine(repositoryOwnerMatchesEndpoint, "Repository endpoint and forge origin do not match");

export type VerifiedGitRepository = z.infer<typeof verifiedGitRepositorySchema>;

/** Use immutable execution evidence, never today's owner of the saved URL. */
export function executionGitRepository(
  snapshot: AgentExecutionRepo | null,
): VerifiedGitRepository | null {
  if (snapshot?.kind !== "git" || snapshot.verifiedOwner?.provider !== snapshot.gitProvider)
    return null;
  const parsed = verifiedGitRepositorySchema.safeParse({
    repoUrl: snapshot.effectiveRepoUrl,
    verifiedOwner: snapshot.verifiedOwner,
  });
  return parsed.success ? parsed.data : null;
}

export function sameVerifiedGitRepository(
  expected: VerifiedGitRepository,
  actual: VerifiedGitRepository,
): boolean {
  return (
    expected.repoUrl === actual.repoUrl &&
    expected.verifiedOwner.provider === actual.verifiedOwner.provider &&
    expected.verifiedOwner.forgeOrigin === actual.verifiedOwner.forgeOrigin &&
    expected.verifiedOwner.repositoryId === actual.verifiedOwner.repositoryId
  );
}

/**
 * Null leaves proof to the runtime (scratch or historical rows without an
 * attestation). Undefined is conflicting/partial evidence, never authority to
 * retry without qualification.
 */
export function executionCleanupRepository(
  snapshot: AgentExecutionRepo | null,
): VerifiedGitRepository | null | undefined {
  if (
    snapshot?.kind !== "git" ||
    (snapshot.verifiedOwner === undefined && snapshot.effectiveRepoUrl === undefined)
  )
    return null;
  return executionGitRepository(snapshot) ?? undefined;
}

export function sameCleanupRepository(
  expected: VerifiedGitRepository | null,
  actual: VerifiedGitRepository | null | undefined,
): boolean {
  return expected === null
    ? actual === null
    : actual != null && sameVerifiedGitRepository(expected, actual);
}

const localHead = z.string().regex(/^[0-9a-f]{40}$/);
const localBranch = z.strictObject({
  branch: z.string().min(1).max(512),
  headSha: localHead.optional(),
});
export const legacyParkSchema = z
  .strictObject({
    localBranch: localBranch.optional(),
    wakeGeneration: z.number().int().positive().optional(),
    siblings: z
      .array(
        localBranch.extend({
          headSha: localHead,
          agentId: z.string().regex(/^[1-9][0-9]{0,9}$/),
          executionGeneration: z.number().int().nonnegative(),
          spawnIncarnationId: z.uuid(),
          worktreePath: z.string().startsWith("/").max(4096),
        }),
      )
      .max(128)
      .optional(),
    frozenRepoUrl: savedGitRepoUrlSchema,
    runtimeId: z.string().min(1).max(256),
    executionGeneration: z.number().int().nonnegative(),
    spawnIncarnationId: z.uuid(),
    worktreePath: z.string().startsWith("/").max(4096),
    publishedHeads: z.array(z.string().regex(/^[0-9a-f]{40}$/)).max(4096),
  })
  .refine(
    (p) =>
      (p.wakeGeneration === undefined ||
        (!!p.localBranch && p.wakeGeneration === p.executionGeneration + 1)) &&
      (!p.siblings || !!p.localBranch),
  );
export type LegacyPark = z.infer<typeof legacyParkSchema>;
