import { z } from "zod";
import type { AgentExecutionRepo } from "@/server/db/schema";
import { verifiedRepositoryOwnerSchema } from "@/server/git/verified-repository-owner";

/** The route is frozen together with its owner; a historical URL is only a hint. */
export const purgeRepositorySchema = z.strictObject({
  repoUrl: z.string().nullable(),
  verifiedOwner: verifiedRepositoryOwnerSchema.optional(),
});
export type PurgeRepository = z.infer<typeof purgeRepositorySchema>;

export function purgeRepository(snapshot: AgentExecutionRepo | null): PurgeRepository {
  if (snapshot?.kind !== "git") return { repoUrl: null };
  return {
    repoUrl: snapshot.effectiveRepoUrl ?? snapshot.repoUrl,
    ...(snapshot.verifiedOwner === undefined ? {} : { verifiedOwner: snapshot.verifiedOwner }),
  };
}

export const sessionPurgeAddressSchema = purgeRepositorySchema.extend({
  agentId: z.number().int().positive(),
  // Historical durable effects can be decoded, but cannot dispatch without
  // independent original execution evidence.
  executionGeneration: z.number().int().nonnegative().optional(),
  spawnIncarnationId: z.string().nullable().optional(),
  worktreePath: z.string().optional(),
});
export type SessionPurgeAddress = z.infer<typeof sessionPurgeAddressSchema>;

export const sessionPurgeOwnerSchema = sessionPurgeAddressSchema.extend({
  runtimeId: z.string().min(1).nullable(),
});
export type SessionPurgeOwner = z.infer<typeof sessionPurgeOwnerSchema>;
