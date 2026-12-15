import type { JsonValue } from "@/lib/json-value";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { agents } from "@/server/db/schema";
import {
  assertGitTransportProvider,
  effectiveGitRepoUrl,
  sameRepositoryUrl,
} from "@/server/git/repo-url";
import {
  canonicalVerifiedForgeOrigin,
  effectiveGitRepoUrlSchema,
  savedGitRepoUrlSchema,
  verifiedRepositoryOwnerSchema,
  type VerifiedRepositoryOwner,
} from "@/server/git/verified-repository-owner";

const reportedPath = z.string().min(1).max(4096);
const importEvidenceSchema = z.strictObject({
  runtimeId: z.string().min(1).max(256),
  taskId: z.string().min(1).max(256),
  agentId: z.number().int().positive().max(2147483647),
  executionGeneration: z.number().int().nonnegative().max(2147483647),
  spawnIncarnationId: z.string().min(1).max(256),
  worktreePath: reportedPath,
  volume: verifiedRepositoryOwnerSchema.safeExtend({
    bucket: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[^/\\\u0000-\u001f\u007f]+$/),
    repoUrl: savedGitRepoUrlSchema,
    originUrl: effectiveGitRepoUrlSchema,
    worktreePaths: z.array(reportedPath).min(1).max(100_000),
  }),
});

function refuse(): never {
  throw new Error(
    "Execution repository owner import refused: evidence is invalid or does not match",
  );
}

/** Offline only. The caller must fence all app and volume writers and obtain
 * independently verified historical ownership from runtime volume preflight.
 * This checks the database half of the join; it does not authenticate a volume. */
export async function importExecutionRepoOwner(
  db: AppDb,
  evidence: JsonValue,
  verifyOnly = false,
): Promise<"imported" | "verified"> {
  const parsed = importEvidenceSchema.safeParse(evidence);
  if (!parsed.success) refuse();
  const input = parsed.data;
  const { bucket, repoUrl, originUrl, worktreePaths, provider, forgeOrigin, repositoryId } =
    input.volume;
  const owner: VerifiedRepositoryOwner = { provider, forgeOrigin, repositoryId };
  const path = input.worktreePath;
  if (
    !path.startsWith("/") ||
    /[\\\u0000-\u001f\u007f]/.test(path) ||
    path
      .slice(1)
      .split("/")
      .some((part) => !part || part === "." || part === "..") ||
    !path.endsWith(`/worktrees/${bucket}/${input.agentId}`) ||
    !worktreePaths.includes(path)
  )
    refuse();
  let effectiveRepoUrl: string;
  try {
    // The marker corroborates identity; the parked row supplies the transport.
    effectiveRepoUrl = effectiveGitRepoUrl(repoUrl);
    const effectiveOriginUrl = effectiveGitRepoUrl(originUrl);
    assertGitTransportProvider(effectiveRepoUrl, provider);
    assertGitTransportProvider(effectiveOriginUrl, provider);
    if (
      canonicalVerifiedForgeOrigin(effectiveRepoUrl, provider) !== forgeOrigin ||
      canonicalVerifiedForgeOrigin(effectiveOriginUrl, provider) !== forgeOrigin ||
      !sameRepositoryUrl(effectiveOriginUrl, effectiveRepoUrl, provider)
    )
      refuse();
  } catch {
    refuse();
  }
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(agents).where(eq(agents.id, input.agentId)).for("update");
    const snapshot = row?.executionRepo;
    if (
      row?.source !== "runtime" ||
      row.pid !== null ||
      row.runtimeId !== input.runtimeId ||
      row.taskId !== input.taskId ||
      row.executionGeneration !== input.executionGeneration ||
      row.turnIncarnationId !== input.spawnIncarnationId ||
      row.worktreePath !== path ||
      snapshot?.kind !== "git" ||
      row.executionProjectId !== snapshot.projectId ||
      snapshot.repoUrl !== repoUrl ||
      snapshot.gitProvider !== provider
    )
      refuse();
    if (snapshot.verifiedOwner !== undefined || snapshot.effectiveRepoUrl !== undefined) {
      if (
        snapshot.effectiveRepoUrl !== effectiveRepoUrl ||
        snapshot.verifiedOwner?.provider !== provider ||
        snapshot.verifiedOwner.forgeOrigin !== forgeOrigin ||
        snapshot.verifiedOwner.repositoryId !== repositoryId
      )
        refuse();
      return "verified";
    }
    if (verifyOnly) refuse();
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Offline exact-row enrichment, with all application and volume writers fenced.
    await tx
      .update(agents)
      .set({ executionRepo: { ...snapshot, effectiveRepoUrl, verifiedOwner: owner } })
      .where(eq(agents.id, input.agentId));
    return "imported";
  });
}
