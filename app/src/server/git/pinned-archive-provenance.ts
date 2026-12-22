import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { verifiedGitRepositorySchema } from "./verified-repository-owner";

/** The repository authenticated by the Archive read and locked terminal ingress. */
export const pinnedArchiveProvenanceSchema = z.strictObject({
  remoteId: z.string().min(1),
  accountId: z.string().min(1),
  repository: verifiedGitRepositorySchema,
  poll: z
    .strictObject({
      artifactId: z.string().nullable(),
      designationId: z.string().nullable(),
      deliveryId: z.string(),
    })
    .optional(),
  memberCommandId: z.string().optional(),
  request: z
    .strictObject({
      journalId: z.uuid().nullable(),
      url: z.url(),
      baseBranch: z.string().min(1),
    })
    .optional(),
});
export type PinnedArchiveProvenance = z.infer<typeof pinnedArchiveProvenanceSchema>;

/** Pinned Archive effects cannot select a scalar provider credential. */
export function pinnedArchiveEffectSql(kind: SQL, payload: SQL): SQL<boolean> {
  return sql<boolean>`(${kind} = 'provider_merge_reconcile'
    AND coalesce(${payload}->>'mode','') IN ('receipt','binding_repair')
    AND (coalesce(${payload}->'pinnedArchive' <> 'null'::jsonb, false)
      OR coalesce(${payload}->>'exactArchivePublicationId', '') <> ''))`;
}

/** Binding repair takes its authority from the receipt's original reconcile effect. */
export function pinnedArchiveReceiptSql(receiptId: SQL, taskId: SQL): SQL<boolean> {
  return sql<boolean>`(SELECT true FROM task_effects archive_effect
    WHERE archive_effect.task_id = ${taskId} AND archive_effect.target = ${receiptId}
      AND ${pinnedArchiveEffectSql(sql`archive_effect.effect_kind`, sql`archive_effect.payload`)}
    LIMIT 1) IS TRUE`;
}
