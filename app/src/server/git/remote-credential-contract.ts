import { z } from "zod";
import { effectiveGitRepoUrlSchema } from "./verified-repository-owner";
import { forgeWireIdSchema } from "./schemas";

export const remoteAnchorSchema = z.strictObject({
  accountId: z.string(),
  projectId: z.string().nullable(),
  remoteId: z.string().nullable(),
  repoUrl: z.string(),
  provider: z.enum(["github", "gitlab"]),
  forgeRepoId: forgeWireIdSchema.nullable(),
  defaultBranch: z.string().nullable(),
  purpose: z.enum(["automation", "webhook_admin", "recovery", "publication", "held_signing"]),
  kind: z.enum(["github_app", "gitlab_bot", "pat"]),
  integrationId: z.string(),
  lifecycleRevision: z.number().int(),
  accessRevision: z.number().int(),
  installationId: forgeWireIdSchema.nullable(),
  slot: z.strictObject({ secretId: z.string(), updatedAt: z.string(), kid: z.string() }).nullable(),
  patMembershipExpiresAt: z.iso.datetime().nullable(),
  grant: z
    .strictObject({
      kind: z.enum(["group", "project"]),
      path: z.string(),
      userId: forgeWireIdSchema,
      expiry: z.string().nullable(),
    })
    .nullable(),
  expiresAt: z.string().nullable(),
});
export type RemoteAnchor = z.infer<typeof remoteAnchorSchema>;

/** Retained evidence, not selection. Restore the id from the exact task or frozen checkout. */
export const executionFetchCredentialWitnessSchema = z.strictObject({
  anchor: remoteAnchorSchema.omit({ remoteId: true }).extend({
    projectId: z.string().min(1),
    forgeRepoId: remoteAnchorSchema.shape.forgeRepoId.unwrap(),
    purpose: z.literal("automation"),
  }),
  transportUrl: effectiveGitRepoUrlSchema,
  kid: z.string().min(1),
  expiresAt: z.iso.datetime().nullable(),
  taskBinding: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export type ExecutionFetchCredentialWitness = z.infer<typeof executionFetchCredentialWitnessSchema>;
