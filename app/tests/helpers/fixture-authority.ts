import { and, asc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import {
  projectSubscriptions,
  projects,
  projectLoops,
  projectWebhookDestinations,
} from "@/server/db/schema";
import {
  registerAuthorityKind,
  type AuthorityKindSpec,
} from "@/server/integrations/routing/registry";
import type { Tx } from "@/server/task-state/tx";
const configSchema = z.object({ id: z.string() });
const frozenSchema = z.object({
  id: z.string(),
  scheduleGeneration: z.number().nullable().optional(),
});
let registered = false;

/**
 * Fixture provider credentials reuse disabled outgoing-webhook destination rows, so no
 * destination listing offers them: `id` is the connection key, `name` starts with the
 * label and `deletedAt` is the revocation.
 */
export const fixtureCredentials = projectWebhookDestinations;

/** Connection keys are arbitrary text; a non-UUID key matches no credential instead of failing the cast. */
export function fixtureCredentialIs(connectionKey: string): SQL {
  return sql`${fixtureCredentials.id}::text = ${connectionKey}`;
}

export async function insertFixtureCredential(
  db: AppDb | Tx,
  input: {
    id: string;
    projectId: string;
    label: string;
    createdBy?: string;
    revokedAt?: Date | null;
  },
): Promise<void> {
  const [project] = await db
    .select({ accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .limit(1);
  if (!project) throw new Error("Missing fixture credential project");
  await db.insert(fixtureCredentials).values({
    id: input.id,
    accountId: project.accountId,
    projectId: input.projectId,
    name: `${input.label} (${input.id})`,
    url: "https://fixture-credential.invalid/",
    enabled: false,
    createdByUserId: input.createdBy ?? null,
    deletedAt: input.revokedAt ?? null,
  });
}

async function readAuthority(
  tx: Tx,
  kind: "fixture_api_key" | "fixture_schedule",
  id: string,
  lock: boolean,
) {
  if (kind === "fixture_api_key") {
    const query = tx
      .select({
        id: fixtureCredentials.id,
        projectId: fixtureCredentials.projectId,
        accountId: projects.accountId,
        generation: sql<null>`null`,
      })
      .from(fixtureCredentials)
      .innerJoin(projects, eq(projects.id, fixtureCredentials.projectId))
      .where(and(fixtureCredentialIs(id), isNull(fixtureCredentials.deletedAt)))
      .limit(1);
    const [row] = await (lock ? query.for("share", { of: fixtureCredentials }) : query);
    return row ? { ...row, generation: null } : null;
  }
  const query = tx
    .select({
      id: projectSubscriptions.id,
      projectId: projectSubscriptions.projectId,
      accountId: projectSubscriptions.accountId,
      generation: projectSubscriptions.scheduleGeneration,
    })
    .from(projectSubscriptions)
    .innerJoin(projectLoops, eq(projectLoops.id, projectSubscriptions.loopId))
    .where(
      and(
        eq(projectSubscriptions.id, id),
        eq(projectSubscriptions.enabled, true),
        isNull(projectLoops.deletedAt),
      ),
    )
    .limit(1);
  return (await (lock ? query.for("share", { of: projectSubscriptions }) : query))[0] ?? null;
}
function fixtureAuthority(kind: "fixture_api_key" | "fixture_schedule"): AuthorityKindSpec {
  return {
    kind,
    configSchema,
    fenceIdentity: ({ frozen }) => frozenSchema.parse(frozen).id,
    async admit(tx, { occurrence, accountId }) {
      const row = await readAuthority(tx, kind, occurrence.connectionKey, false);
      if (!row) return { refused: "connection_inactive" };
      if (row.accountId !== accountId) return { refused: "connection_foreign_account" };
      return { frozen: { id: row.id, scheduleGeneration: row.generation } };
    },
    async lockForDestination(tx, input) {
      const frozen = frozenSchema.safeParse(input.frozen);
      if (!frozen.success) return { refused: "destination_access_revoked" };
      const row = await readAuthority(tx, kind, frozen.data.id, true);
      if (!row || row.accountId !== input.accountId || row.projectId !== input.projectId)
        return { refused: "destination_access_revoked" };
      const [project] = await tx
        .select()
        .from(projects)
        .where(and(eq(projects.id, row.projectId), eq(projects.accountId, input.accountId)))
        .limit(1)
        .for("share");
      if (!project) return { refused: "destination_access_revoked" };
      if (kind === "fixture_schedule" && frozen.data.scheduleGeneration !== row.generation)
        return { refused: "schedule_generation_stale" };
      return { ok: true };
    },
    async checkDestinationAccess(tx, { accessTarget, projectId }) {
      const frozen = frozenSchema.safeParse(accessTarget.frozen);
      if (accessTarget.kind !== kind || !frozen.success)
        return { refused: "destination_access_revoked" };
      const row = await readAuthority(tx, kind, frozen.data.id, false);
      if (!row || row.projectId !== projectId) return { refused: "destination_access_revoked" };
      const [project] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.id, projectId), eq(projects.accountId, row.accountId)))
        .limit(1);
      if (!project) return { refused: "destination_access_revoked" };
      if (kind === "fixture_schedule" && frozen.data.scheduleGeneration !== row.generation)
        return { refused: "schedule_generation_stale" };
      return { ok: true };
    },
    async validateSubscriptionConfig(tx, input) {
      const parsed = configSchema.safeParse(input.config);
      if (!parsed.success) return { refused: "invalid_authority_config" };
      const row = await readAuthority(tx, kind, parsed.data.id, true);
      if (!row || row.accountId !== input.accountId || row.projectId !== input.projectId)
        return { refused: "connection_unbound" };
      return { ok: true, normalized: parsed.data, connectionKey: row.id };
    },
    async onSubscriptionLifecycle(tx, notification) {
      if (kind !== "fixture_schedule") return;
      const ids = [
        ...new Set(
          [notification.before?.config, notification.after.config].flatMap((config) => {
            const parsed = configSchema.safeParse(config);
            return parsed.success ? [parsed.data.id] : [];
          }),
        ),
      ].sort();
      if (!ids.length) return;
      await tx
        .select({ id: projectSubscriptions.id })
        .from(projectSubscriptions)
        .where(inArray(projectSubscriptions.id, ids))
        .orderBy(asc(projectSubscriptions.id))
        .for("update");
      await tx
        .update(projectSubscriptions)
        .set({
          scheduleGeneration: sql`coalesce(${projectSubscriptions.scheduleGeneration}, 0) + 1`,
        })
        .where(inArray(projectSubscriptions.id, ids));
    },
    redactConfig: (config) => configSchema.parse(config),
    async testMatchAuthority(tx, input) {
      const parsed = configSchema.safeParse(input.config);
      if (!parsed.success) return { refused: "invalid_authority_config" };
      const row = await readAuthority(tx, kind, parsed.data.id, false);
      if (!row || row.accountId !== input.accountId) return { refused: "connection_unbound" };
      const accessTarget = { kind, frozen: { id: row.id, scheduleGeneration: row.generation } };
      return row.projectId === input.projectId
        ? { ok: true, accessTarget }
        : { refused: "connection_unbound", accessTarget };
    },
  };
}
export function registerFixtureAuthorities(): void {
  if (registered) return;
  registered = true;
  registerAuthorityKind(fixtureAuthority("fixture_api_key"));
  registerAuthorityKind(fixtureAuthority("fixture_schedule"));
}
