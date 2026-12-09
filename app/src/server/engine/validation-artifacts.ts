import { eq, inArray } from "drizzle-orm";
import { formatArtifactRef, formatValidationFindingRef } from "@/lib/unc-ref";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { artifacts, projects, validationFindings, validations } from "@/server/db/schema";

/** Format stored artifact row ids at an agent-facing read boundary. */
export async function formatArtifactIds(
  db: AppDbOrTx,
  artifactIds: readonly string[],
): Promise<Map<string, string>> {
  if (artifactIds.length === 0) return new Map();
  const rows = await db
    .select({ id: artifacts.id, sequence: artifacts.seq, projectSlug: projects.slug })
    .from(artifacts)
    .innerJoin(projects, eq(projects.id, artifacts.projectId))
    .where(inArray(artifacts.id, [...new Set(artifactIds)]));
  return new Map(
    rows.flatMap((row) =>
      row.sequence === null
        ? []
        : ([[row.id, formatArtifactRef(row.projectSlug, row.sequence)]] as const),
    ),
  );
}

/** Format stored finding row ids at an agent-facing read boundary. */
export async function formatValidationFindingIds(
  db: AppDbOrTx,
  findingIds: readonly string[],
): Promise<Map<string, string>> {
  if (findingIds.length === 0) return new Map();
  const rows = await db
    .select({
      id: validationFindings.id,
      position: validationFindings.position,
      validationNumber: validations.number,
      projectSlug: projects.slug,
    })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .innerJoin(projects, eq(projects.id, validations.projectId))
    .where(inArray(validationFindings.id, [...new Set(findingIds)]));
  return new Map(
    rows.map(
      (row) =>
        [
          row.id,
          formatValidationFindingRef(row.projectSlug, row.validationNumber, row.position + 1),
        ] as const,
    ),
  );
}
