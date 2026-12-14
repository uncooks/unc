import { assertAccountNotDeletingAuthorityHeld } from "@/server/db/account-deletion-authority";
import {
  assertNormalWorkProjectAuthorityHeld,
  NormalWorkPreparationChangedError,
} from "@/server/db/normal-work-authority";
import {
  assertLoopMetadataPrepared,
  assertLoopPrincipalPrepared,
  recheckPreparedLoopMetadata,
} from "./metadata-authority";
import { and, desc, eq, inArray, isNull, max, sql } from "drizzle-orm";
import type { z } from "zod";
import { TRPCError } from "@trpc/server";
import { jsonValueSchema, type JsonObject, type JsonValue } from "@/lib/json-value";
import { createHash } from "node:crypto";
import {
  projectLoops,
  projectSubscriptions,
  projectLoopRevisions,
  projects,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { DEFAULT_LOOP_MAX_REPEATS } from "@/server/db/json-types";
import { ensureRoutingProviders } from "./providers";
import { unsupportedLoopProviderReader } from "./loop-validity";
import type { Tx } from "@/server/task-state/tx";
import {
  createLoopInput,
  publishLoopInput,
  type LoopDefinition,
} from "@/server/trpc/routers/loop-input";
import {
  eventType,
  invalid,
  updateRoutingKeyOwners,
  validateRevision,
} from "@/server/trpc/routers/loop-validation";
import {
  getAuthorityKind,
  type RoutingSubscriptionSnapshot,
  type SubscriptionLifecycleNotification,
} from "./registry";

/** Serialize create/seed/reorder before taking loop or destination locks. */
export async function lockLoopOrder(tx: Tx, projectId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`loop-order:${projectId}`}, 0))`,
  );
}

/** Prepared roots must not wait behind reorder while retaining provider owners. */
async function lockPreparedLoopOrder(tx: Tx, projectId: string): Promise<void> {
  const order = await tx.execute<{ held: boolean }>(
    sql`select pg_try_advisory_xact_lock(hashtextextended(${`loop-order:${projectId}`}, 0)) as held`,
  );
  if (!order.rows[0]?.held) throw new NormalWorkPreparationChangedError();
}

export function subscriptionSnapshot(
  head: typeof projectLoops.$inferSelect,
  subscription: typeof projectSubscriptions.$inferSelect,
): RoutingSubscriptionSnapshot {
  return {
    id: subscription.id,
    accountId: subscription.accountId,
    projectId: subscription.projectId,
    provider: subscription.provider,
    eventTypes: subscription.eventTypes,
    authorityKind: subscription.authorityKind,
    connectionKey: subscription.connectionKey,
    config: getAuthorityKind(subscription.authorityKind).configSchema.parse(
      subscription.authorityConfig,
    ),
    enabled: head.enabled && subscription.enabled,
    deletedAt: head.deletedAt,
  };
}

export async function notifySubscriptionLifecycle(
  tx: Tx,
  input: SubscriptionLifecycleNotification,
): Promise<void> {
  await getAuthorityKind(input.after.authorityKind).onSubscriptionLifecycle?.(tx, input);
}

function stableConfig(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(stableConfig).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableConfig(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

export async function lockLoop(tx: Tx, loopId: string) {
  return lockLoopRows(tx, loopId, "update");
}
/** Roots never wait on a head while retaining an earlier provider/project prefix. */
export async function lockLoopNowait(tx: Tx, loopId: string) {
  return lockLoopRows(tx, loopId, "update", true);
}
async function lockLoopRows(
  tx: Tx,
  loopId: string,
  strength: "update" | "no key update",
  noWait = false,
) {
  const [head] = await tx
    .select()
    .from(projectLoops)
    .where(and(eq(projectLoops.id, loopId), isNull(projectLoops.deletedAt)))
    .limit(1)
    .for(strength, noWait ? { noWait: true } : undefined);
  if (!head) throw new TRPCError({ code: "NOT_FOUND", message: "Loop not found" });
  const [subscription] = await tx
    .select()
    .from(projectSubscriptions)
    .where(eq(projectSubscriptions.loopId, head.id))
    .limit(1)
    .for(strength, noWait ? { noWait: true } : undefined);
  if (!subscription) throw new TRPCError({ code: "NOT_FOUND", message: "Subscription not found" });
  recheckPreparedLoopMetadata(tx, { head, subscription });
  return { head, subscription };
}
export async function lockCurrentDestination(
  tx: Tx,
  subscription: typeof projectSubscriptions.$inferSelect,
): Promise<void> {
  const kind = getAuthorityKind(subscription.authorityKind);
  await kind.validateSubscriptionConfig(tx, {
    provider: subscription.provider,
    accountId: subscription.accountId,
    projectId: subscription.projectId,
    subscriptionId: subscription.id,
    config: subscription.authorityConfig,
    stage: "publish",
    placeholderContext: {
      event: { type: "object" },
      payload: subscription.payloadSchemas[subscription.eventTypes[0] ?? ""] ?? { type: "object" },
    },
  });
  await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(eq(projects.id, subscription.projectId), eq(projects.accountId, subscription.accountId)),
    )
    .for("share");
}
async function publishRevision(
  tx: Tx,
  input: LoopDefinition,
  head: typeof projectLoops.$inferSelect,
  subscription: typeof projectSubscriptions.$inferSelect,
  userId: string,
  stage: "create" | "publish",
  seed = false,
) {
  if (head.action !== input.action) invalid("Loop action cannot change");
  const validated = await validateRevision(tx, input, subscription, stage, {
    actorUserId: seed ? null : userId,
    seed,
  });
  const [last] = await tx
    .select({ number: projectLoopRevisions.revisionNumber })
    .from(projectLoopRevisions)
    .where(eq(projectLoopRevisions.loopId, head.id))
    .orderBy(desc(projectLoopRevisions.revisionNumber))
    .limit(1);
  const [revision] = await tx
    .insert(projectLoopRevisions)
    .values({
      loopId: head.id,
      projectId: head.projectId,
      revisionNumber: (last?.number ?? 0) + 1,
      action: input.action,
      ...validated.revisionFields,
      createdBy: userId,
    })
    .returning();
  if (!revision) throw new Error("Revision insert failed");
  const [updated] = await tx
    .update(projectSubscriptions)
    .set(validated.subscriptionFields)
    .where(eq(projectSubscriptions.id, subscription.id))
    .returning();
  if (!updated) throw new Error("Subscription update failed");
  await updateRoutingKeyOwners(tx, [subscription, updated]);
  await tx
    .update(projectLoops)
    .set({ name: input.name, currentRevisionId: revision.id, updatedAt: dbNow() })
    .where(eq(projectLoops.id, head.id));
  return { revision, subscription: updated };
}

/** Trusted caller owns the transaction and authorizes the destination project. */
export async function createLoop(
  tx: Tx,
  raw: z.input<typeof createLoopInput>,
  createdBy: string,
  options: { deletable?: boolean; enabled?: boolean } = {},
) {
  const result = await createLoopPublication(tx, raw, createdBy, options);
  if (!result.inserted) throw new Error("Loop insert failed");
  return {
    id: result.id,
    revisionId: result.revisionId,
    subscriptionId: result.subscriptionId,
    ...(result.revealOnce !== undefined ? { revealOnce: result.revealOnce } : {}),
  };
}

interface SeedCatalog {
  project: { id: string; accountId: string };
  existing: Map<string, string>;
  nextPriority?: number;
}

async function assertPublicationPrepared(
  tx: Tx,
  project: SeedCatalog["project"],
  input: z.output<typeof createLoopInput>,
) {
  assertLoopMetadataPrepared(tx, project.id, input.trigger);
  await assertAccountNotDeletingAuthorityHeld(tx, project.accountId);
  await assertNormalWorkProjectAuthorityHeld(tx, project.id);
}

/** Catalog state is local to this call and protected by the nonwaiting order owner. */
export async function seedProjectLoopCatalog(
  tx: Tx,
  definitions: readonly {
    definition: z.input<typeof createLoopInput>;
    options: NonNullable<Parameters<typeof seedProjectLoop>[3]>;
  }[],
  createdBy: string,
) {
  const first = definitions[0];
  if (!first) return;
  const input = createLoopInput.parse(first.definition);
  const [project] = await tx
    .select({ id: projects.id, accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .limit(1);
  if (!project) invalid("Project not found");
  await assertPublicationPrepared(tx, project, input);
  await lockPreparedLoopOrder(tx, project.id);
  const existing = await tx
    .select({ id: projectLoops.id, systemKey: projectLoops.systemKey })
    .from(projectLoops)
    .where(
      and(
        eq(projectLoops.projectId, project.id),
        isNull(projectLoops.deletedAt),
        inArray(
          projectLoops.systemKey,
          definitions.map((entry) => entry.options.systemKey),
        ),
      ),
    );
  const catalog: SeedCatalog = {
    project,
    existing: new Map(
      existing.flatMap((row) => (row.systemKey === null ? [] : [[row.systemKey, row.id] as const])),
    ),
  };
  for (const entry of definitions) {
    if (entry.definition.projectId !== project.id) throw new Error("Seed project changed");
    const result = await seedLoopPublication(
      tx,
      entry.definition,
      createdBy,
      entry.options,
      catalog,
    );
    // Later entries may upgrade a key inserted earlier; only identity is retained.
    catalog.existing.set(entry.options.systemKey, result.id);
  }
}

async function createLoopPublication(
  tx: Tx,
  raw: z.input<typeof createLoopInput>,
  createdBy: string,
  options: { deletable?: boolean; systemKey?: string; enabled?: boolean; seed?: boolean } = {},
  catalog?: SeedCatalog,
) {
  const input = createLoopInput.parse(raw);
  const project =
    catalog?.project ??
    (
      await tx
        .select({ id: projects.id, accountId: projects.accountId })
        .from(projects)
        .where(eq(projects.id, input.projectId))
        .limit(1)
    )[0];
  if (!project) invalid("Project not found");
  await assertPublicationPrepared(tx, project, input);
  const enabled =
    (options.enabled ?? true) &&
    (options.seed === true ||
      !(await unsupportedLoopProviderReader(tx)({
        ...input.trigger,
        accountId: project.accountId,
      })));
  // Reorder owns this advisory before heads. Never wait while retaining provider owners.
  if (!catalog) await lockPreparedLoopOrder(tx, project.id);
  let priority = catalog?.nextPriority;
  if (priority === undefined) {
    const [last] = await tx
      .select({ priority: max(projectLoops.priority) })
      .from(projectLoops)
      .where(and(eq(projectLoops.projectId, project.id), isNull(projectLoops.deletedAt)));
    priority = (last?.priority ?? -1) + 1;
    if (catalog) catalog.nextPriority = priority;
  }
  const [head] = await tx
    .insert(projectLoops)
    .values({
      accountId: project.accountId,
      projectId: project.id,
      name: input.name,
      action: input.action,
      createdBy,
      deletable: options.deletable ?? true,
      priority,
      systemKey: options.systemKey,
      enabled,
    })
    .onConflictDoNothing({
      target: [projectLoops.projectId, projectLoops.systemKey],
      where: sql`${projectLoops.systemKey} IS NOT NULL AND ${projectLoops.deletedAt} IS NULL`,
    })
    .returning();
  if (!head) {
    if (options.systemKey === undefined) throw new Error("Loop insert failed");
    const [existing] = await tx
      .select()
      .from(projectLoops)
      .where(
        and(
          eq(projectLoops.projectId, project.id),
          eq(projectLoops.systemKey, options.systemKey),
          isNull(projectLoops.deletedAt),
        ),
      )
      .limit(1);
    if (!existing?.currentRevisionId) throw new Error("Seed loop missing revision");
    return { id: existing.id, revisionId: existing.currentRevisionId, inserted: false as const };
  }
  if (catalog) catalog.nextPriority = priority + 1;
  assertLoopPrincipalPrepared(tx, project.id, input.runAsUserId);
  const typeId = input.trigger.eventTypes[0];
  if (!typeId) invalid("At least one event type is required");
  const type = eventType(input.trigger.provider, typeId);
  const kind = getAuthorityKind(type.authorityKind);
  const [subscription] = await tx
    .insert(projectSubscriptions)
    .values({
      accountId: project.accountId,
      projectId: project.id,
      loopId: head.id,
      provider: input.trigger.provider,
      eventTypes: input.trigger.eventTypes,
      authorityKind: kind.kind,
      authorityConfig: kind.configSchema.parse(input.trigger.authorityConfig),
      connectionKey: "pending",
      enabled,
      payloadSchemas: {},
    })
    .returning();
  if (!subscription) throw new Error("Subscription insert failed");
  const published = await publishRevision(
    tx,
    input,
    head,
    subscription,
    createdBy,
    "create",
    options.seed,
  );
  const issued = await kind.onSubscriptionCreated?.(tx, {
    subscriptionId: subscription.id,
    config: published.subscription.authorityConfig,
  });
  const [live] = await tx
    .select()
    .from(projectSubscriptions)
    .where(eq(projectSubscriptions.id, subscription.id))
    .limit(1);
  if (!live) throw new Error("Subscription missing");
  await notifySubscriptionLifecycle(tx, {
    event: "publish",
    before: null,
    after: subscriptionSnapshot(head, live),
    revisionId: published.revision.id,
  });
  return {
    id: head.id,
    revisionId: published.revision.id,
    subscriptionId: live.id,
    inserted: true as const,
    publication: {
      head: { ...head, currentRevisionId: published.revision.id },
      subscription: live,
      revision: published.revision,
    },
    ...(issued?.revealOnce !== undefined ? { revealOnce: issued.revealOnce } : {}),
  };
}

export async function publishLoopRevision(
  tx: Tx,
  raw: z.input<typeof publishLoopInput>,
  createdBy: string,
  options: { seed?: boolean; expectedRevision?: number } = {},
) {
  const input = publishLoopInput.parse(raw);
  const [identity] = await tx
    .select({ projectId: projectLoops.projectId, accountId: projectLoops.accountId })
    .from(projectLoops)
    .where(eq(projectLoops.id, input.loopId))
    .limit(1);
  if (!identity) invalid("Loop not found");
  assertLoopMetadataPrepared(tx, identity.projectId, input.trigger);
  assertLoopPrincipalPrepared(tx, identity.projectId, input.runAsUserId);
  await assertAccountNotDeletingAuthorityHeld(tx, identity.accountId);
  await assertNormalWorkProjectAuthorityHeld(tx, identity.projectId);
  // Publication changes no row keys. Permit provenance FK checks while the lifecycle
  // waits for routing keys; publications and deletion still serialize on these rows.
  const { head, subscription } = await lockLoopRows(tx, input.loopId, "no key update", true);
  if (options.expectedRevision !== undefined) {
    const [current] = head.currentRevisionId
      ? await tx
          .select({ number: projectLoopRevisions.revisionNumber })
          .from(projectLoopRevisions)
          .where(eq(projectLoopRevisions.id, head.currentRevisionId))
          .limit(1)
      : [];
    if (current?.number !== options.expectedRevision) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Loop revision changed. Read the current definition with get_loop and reapply your edit.",
      });
    }
  }
  if (
    subscription.provider !== input.trigger.provider ||
    input.trigger.eventTypes.some(
      (type) =>
        eventType(input.trigger.provider, type).authorityKind !== subscription.authorityKind,
    )
  )
    invalid("Trigger provider and authority kind cannot change");
  const before = subscriptionSnapshot(head, subscription);
  const { revision, subscription: updated } = await publishRevision(
    tx,
    input,
    head,
    subscription,
    createdBy,
    "publish",
    options.seed,
  );
  const after = subscriptionSnapshot(head, updated);
  await notifySubscriptionLifecycle(tx, {
    event: "publish",
    before,
    after,
    revisionId: revision.id,
  });
  if (
    before.connectionKey !== after.connectionKey ||
    stableConfig(before.config) !== stableConfig(after.config)
  )
    await notifySubscriptionLifecycle(tx, {
      event: "connection_change",
      before,
      after,
      revisionId: revision.id,
    });
  return { id: head.id, revisionId: revision.id, revisionNumber: revision.revisionNumber };
}

export interface LoopAuthorityRebind {
  loopId: string;
  /** Exact prepared trigger authority config the loop moves to. */
  authorityConfig: JsonObject;
  createdBy: string;
  /**
   * Seed identity under the new authority, and the authority config the stored seed hash
   * was computed with when the seed was moved by hand. Null leaves the system key alone.
   */
  rekeySeed?(systemKey: string): { systemKey: string; seededAuthorityConfig: JsonObject } | null;
  /** Provider-owned parts of the definition (fixed destinations) that move with the authority. */
  rewriteDefinition?(definition: z.input<typeof createLoopInput>): z.input<typeof createLoopInput>;
}

/**
 * Move one live loop onto a new authority config in the caller's prepared transaction.
 * A refused publication rolls back to a savepoint on the same transaction, so no
 * revision, subscription or key-owner write survives; the seed identity still moves.
 */
export async function rebindLoopAuthority(
  tx: Tx,
  input: LoopAuthorityRebind,
): Promise<"published" | "unchanged" | "refused"> {
  ensureRoutingProviders();
  const [identity] = await tx
    .select({ projectId: projectLoops.projectId })
    .from(projectLoops)
    .where(eq(projectLoops.id, input.loopId))
    .limit(1);
  if (!identity) invalid("Loop not found");
  await lockPreparedLoopOrder(tx, identity.projectId);
  // Discovery ran before the fence; a loop deleted since then has nothing left to move.
  const [live] = await tx
    .select({ id: projectLoops.id })
    .from(projectLoops)
    .where(and(eq(projectLoops.id, input.loopId), isNull(projectLoops.deletedAt)))
    .limit(1)
    .for("no key update", { noWait: true });
  if (!live) return "unchanged";
  const { head, subscription } = await lockLoopRows(tx, input.loopId, "no key update", true);
  if (!head.currentRevisionId) throw new Error("Loop missing revision");
  const [revision] = await tx
    .select()
    .from(projectLoopRevisions)
    .where(eq(projectLoopRevisions.id, head.currentRevisionId))
    .limit(1);
  if (!revision) throw new Error("Loop missing revision");
  const definition = seedPublicationDefinition(head, subscription, revision);
  const withAuthority = (authorityConfig: JsonObject) => ({
    ...definition,
    trigger: { ...definition.trigger, authorityConfig },
  });
  const moved =
    stableConfig(jsonValueSchema.parse(subscription.authorityConfig)) ===
    stableConfig(input.authorityConfig);
  const seed = head.systemKey === null ? null : (input.rekeySeed?.(head.systemKey) ?? null);
  // Provenance comes from the stored rows before this rebind publishes anything.
  const untouched =
    head.seedDefinitionHash !== null &&
    (seedDefinitionHash(definition) === head.seedDefinitionHash ||
      (moved &&
        seed !== null &&
        seedDefinitionHash(withAuthority(seed.seededAuthorityConfig)) === head.seedDefinitionHash));
  const target = withAuthority(input.authorityConfig);
  const rewritten = input.rewriteDefinition?.(target) ?? target;
  let outcome: "published" | "unchanged" | "refused" = "unchanged";
  if (!moved || seedDefinitionHash(rewritten) !== seedDefinitionHash(target)) {
    const { projectId, ...next } = createLoopInput.parse(rewritten);
    if (projectId !== head.projectId) throw new Error("Loop project changed");
    await tx.execute(sql`SAVEPOINT loop_authority_rebind`);
    try {
      await publishLoopRevision(tx, { ...next, loopId: head.id }, input.createdBy, {
        seed: true,
      });
      outcome = "published";
      // oxlint-disable-next-line unc/no-swallowed-tx-catch -- rolled back to the raw savepoint below; a child transaction would lose this transaction's prepared publication authority
    } catch (error) {
      if (!(error instanceof TRPCError) || error.code !== "BAD_REQUEST") throw error;
      await tx.execute(sql`ROLLBACK TO SAVEPOINT loop_authority_rebind`);
      outcome = "refused";
    }
    await tx.execute(sql`RELEASE SAVEPOINT loop_authority_rebind`);
  }
  const set: Partial<typeof projectLoops.$inferInsert> = {};
  if (untouched && outcome !== "refused") set.seedDefinitionHash = seedDefinitionHash(rewritten);
  if (seed && seed.systemKey !== head.systemKey) {
    const [owner] = await tx
      .select({ id: projectLoops.id })
      .from(projectLoops)
      .where(
        and(
          eq(projectLoops.projectId, head.projectId),
          eq(projectLoops.systemKey, seed.systemKey),
          isNull(projectLoops.deletedAt),
        ),
      )
      .limit(1);
    if (!owner) set.systemKey = seed.systemKey;
  }
  if (Object.keys(set).length)
    await tx.update(projectLoops).set(set).where(eq(projectLoops.id, head.id));
  return outcome;
}

/** Provider seeds use the same validation, publication and lifecycle transaction as user loops. */
export async function seedProjectLoop(
  tx: Tx,
  input: z.input<typeof createLoopInput>,
  createdBy: string,
  options?: Parameters<typeof seedLoopPublication>[3],
) {
  return seedLoopPublication(tx, input, createdBy, options);
}

async function seedLoopPublication(
  tx: Tx,
  input: z.input<typeof createLoopInput>,
  createdBy: string,
  options?: {
    systemKey: string;
    enabled: boolean;
    version?: number;
    /** Opt in to enabling an unchanged first-revision seed on a version upgrade. */
    enableUntouched?: boolean;
    /** Explicit reconfiguration refreshes an unchanged seed at its current version. */
    refreshUntouched?: boolean;
    previous?: { version: number; definition: z.input<typeof createLoopInput> };
  },
  catalog?: SeedCatalog,
) {
  const version = options?.version ?? 1;
  if (
    !Number.isSafeInteger(version) ||
    version < 1 ||
    (options?.previous &&
      (!Number.isSafeInteger(options.previous.version) ||
        options.previous.version < 1 ||
        options.previous.version >= version))
  )
    throw new Error("invalid_seed_version");
  const existingId = options && catalog?.existing.get(options.systemKey);
  if (existingId && catalog) {
    await assertPublicationPrepared(tx, catalog.project, createLoopInput.parse(input));
  }
  const result = existingId
    ? { id: existingId, inserted: false as const }
    : await createLoopPublication(
        tx,
        input,
        createdBy,
        { ...options, deletable: false, seed: true },
        catalog,
      );
  if (!options) {
    if (!("revisionId" in result)) throw new Error("Seed loop missing revision");
    return { id: result.id, revisionId: result.revisionId, inserted: result.inserted };
  }
  const { head, subscription } = result.inserted
    ? result.publication
    : await lockLoopRows(tx, result.id, "no key update", true);
  if (!head.currentRevisionId) throw new Error("Seed loop missing revision");
  const revision = result.inserted
    ? result.publication.revision
    : (
        await tx
          .select()
          .from(projectLoopRevisions)
          .where(eq(projectLoopRevisions.id, head.currentRevisionId))
          .limit(1)
      )[0];
  if (!revision) throw new Error("Seed loop missing revision");
  const currentHash = seedDefinitionHash(seedPublicationDefinition(head, subscription, revision));
  const nextHash = seedDefinitionHash(input);
  const storedHash = head.seedDefinitionHash;
  if (result.inserted) {
    await tx
      .update(projectLoops)
      .set({ seedVersion: version, seedDefinitionHash: nextHash })
      .where(eq(projectLoops.id, head.id));
  } else if (
    (head.seedVersion ?? 0) < version ||
    (options.refreshUntouched && head.seedVersion === version)
  ) {
    // Legacy provenance is admitted only when the authored definition matches the declared seed.
    const previous = options.previous;
    const expectedHash =
      storedHash ?? (previous ? seedDefinitionHash(previous.definition) : nextHash);
    const previousVersion = head.seedVersion ?? previous?.version ?? version;
    if (
      currentHash === expectedHash &&
      (!previous || previousVersion === previous.version || head.seedVersion === version)
    ) {
      if (
        options.enableUntouched &&
        options.enabled &&
        head.seedEnabledOverride === null &&
        revision.revisionNumber === 1 &&
        head.updatedAt.getTime() === head.createdAt.getTime() &&
        (!head.enabled || !subscription.enabled)
      ) {
        const before = subscriptionSnapshot(head, subscription);
        await tx
          .update(projectLoops)
          .set({ enabled: true, updatedAt: dbNow() })
          .where(eq(projectLoops.id, head.id));
        await tx
          .update(projectSubscriptions)
          .set({ enabled: true })
          .where(eq(projectSubscriptions.id, subscription.id));
        await notifySubscriptionLifecycle(tx, {
          event: "enable",
          before,
          after: { ...before, enabled: true },
          revisionId: revision.id,
        });
      }
      let revisionId = revision.id;
      if (currentHash !== nextHash) {
        const { projectId, ...definition } = createLoopInput.parse(input);
        if (projectId !== head.projectId) throw new Error("Seed project changed");
        const published = await publishLoopRevision(
          tx,
          { ...definition, loopId: head.id },
          createdBy,
          { seed: true },
        );
        revisionId = published.revisionId;
      }
      await tx
        .update(projectLoops)
        .set({ seedVersion: version, seedDefinitionHash: nextHash })
        .where(eq(projectLoops.id, head.id));
      return { id: head.id, revisionId, inserted: false };
    }
  }
  return { id: head.id, revisionId: revision.id, inserted: result.inserted };
}

/** Default fixed-runtime routing is implicit in the seed identity. */
function createSeedHashShape({
  runtimeRouting,
  ...rest
}: Extract<z.output<typeof createLoopInput>, { action: "create" }>) {
  // The default Repeats maximum is identity-neutral, so seed hashes stored without it still match.
  const { max: limit, ...repeats } = rest.config.followups.repeats;
  return {
    ...rest,
    config: {
      ...rest.config,
      // Stored seed hashes cover a null Result schema member; the constant keeps them matching.
      resultSchema: null,
      followups: {
        ...rest.config.followups,
        repeats: limit === DEFAULT_LOOP_MAX_REPEATS ? repeats : { ...repeats, max: limit },
      },
    },
    runtimeId: runtimeRouting === "initiator" ? null : rest.runtimeId,
    labelId: rest.labelId ?? null,
    ...(runtimeRouting === "initiator" ? { runtimeRouting } : {}),
  };
}

export function seedDefinitionHash(raw: z.input<typeof createLoopInput>): string {
  const input = createLoopInput.parse(raw);
  const normalized =
    input.action === "create"
      ? createSeedHashShape(input)
      : { ...input, runAsUserId: input.runAsUserId ?? null };
  return createHash("sha256")
    .update(stableConfig(jsonValueSchema.parse(JSON.parse(JSON.stringify(normalized)))))
    .digest("hex");
}

/** Compare authored bytes. */
function seedPublicationDefinition(
  head: typeof projectLoops.$inferSelect,
  subscription: typeof projectSubscriptions.$inferSelect,
  revision: typeof projectLoopRevisions.$inferSelect,
): z.input<typeof createLoopInput> {
  const { action, trigger, ...config } = revision.config;
  const common = {
    projectId: head.projectId,
    name: head.name,
    trigger: {
      provider: trigger.provider,
      eventTypes: trigger.eventTypes,
      ...(trigger.subtype ? { subtype: trigger.subtype } : {}),
      ...(trigger.routingKey ? { routingKey: trigger.routingKey } : {}),
      filter: trigger.filter,
      conditions: trigger.conditions,
      authorityConfig: subscription.authorityConfig,
      ...(subscription.samplePayload === null ? {} : { samplePayload: subscription.samplePayload }),
    },
  };
  return createLoopInput.parse({
    ...common,
    action,
    config,
    runAsUserId: revision.runAsUserId,
    ...(action === "create"
      ? {
          workflowId: revision.workflowId,
          runtimeId: revision.runtimeId,
          runtimeRouting: revision.runtimeRouting,
          labelId: revision.labelId,
        }
      : {}),
  });
}
