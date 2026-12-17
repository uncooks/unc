import { z } from "zod";
import { dueProofSql, tagProofLiveSql } from "./tag-work";
import { isJsonObject } from "@/lib/json-value";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  integrationInbox as inbox,
  projectGitRemotes,
  projectLoops,
  projectSubscriptions,
  tasks,
} from "@/server/db/schema";
import { digest } from "@/server/git/legacy-authority";
import { lockRemoteCoverage } from "@/server/git/remote-connection";
import { intakeCut } from "@/server/git/verified-intake";
import { canonicalJson } from "@/server/task-state/effective-launch";
import type { Tx } from "@/server/task-state/tx";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { admitFrozenForgeOccurrence } from "../routing/admission";
import { RoutingDeferred, RoutingRefusal } from "../routing/settlement-errors";
import { fullGitShaSchema } from "../routing/registry";
import { inboundForgeClient, ensureInboundFailureRegistry } from "../routing/external-failure";
import { forgeConnectionKey, forgeReleasePayloadSchema } from "./contracts";
import { createForgeRoutingRuntimeClient } from "./runtime-client";
import { lockForgeRemoteTargets, revalidateForgeRemoteAuthority } from "./remote-authority";
import { confirmTag, lockTagRepository, tagOwner } from "./tag-owner";
import { firstRelease } from "./tag-receipt";
import { DAY, tagStageSchema, tagAccess, finishTag, type TagStage } from "./tag-stage";
import { tagObservations } from "./tag-stage";
import type { ForgeRoutingClientFactory } from "./client";
import { unboundTagKey, type TagPayload } from "./tag-identity";

// Completed legacy facts with no unique receipt remain replay refusals only.
const transferred = z.object({
  version: z.literal(1),
  completion: z.object({ kind: z.literal("handed_off") }),
  legacy: z.object({
    receipt: z.string().min(1),
    message: z.string().min(1),
    body: z.string().regex(/^[0-9a-f]{64}$/),
  }),
});

async function supports(db: Tx, s: TagStage, p: TagPayload) {
  if (p.kind !== "release" || p.headSha) return [];
  const t = s.target;
  const rows = await tagObservations(db, t, p.tag);
  if (s.support.some((ref) => !rows.some((r) => r.id === ref.id && r.hash === ref.hash)))
    throw new RoutingRefusal("tag_history_incomplete");
  if (!rows.length || rows.length > 500 || !p.publishedAt)
    throw new RoutingRefusal("tag_history_incomplete");
  return rows.map(({ id, hash, p: raw, a }) => {
    const f = a.frozen;
    if (!isJsonObject(f)) throw new RoutingRefusal("tag_history_incomplete");
    if (f.state === "reserved" && !f.completion) throw new RoutingDeferred("tag_admission_pending");
    const tag = forgeReleasePayloadSchema.safeParse(raw).data;
    if (
      (f.state !== "admitted" && !transferred.safeParse(f).success) ||
      !tag?.providerTime ||
      tag.kind !== "tag" ||
      !tag.headSha ||
      !Number.isFinite(Date.parse(tag.providerTime)) ||
      Date.parse(tag.providerTime) > Date.parse(p.publishedAt ?? "") ||
      hash !== digest([f.occurrence, canonicalJson(tag)])
    )
      throw new RoutingRefusal("tag_history_incomplete");
    return { id, hash, sha: tag.headSha };
  });
}

export async function sourceLive(db: AppDb | Tx, s: TagStage) {
  const a = s.authority;
  if (!a || !(await revalidateForgeRemoteAuthority(db, a, { activation: "epoch" }))) return false;
  if (s.source.kind === "installation")
    return (
      a.anchor.integrationId === s.source.integrationId &&
      a.anchor.installationId === s.source.installationId &&
      a.anchor.lifecycleRevision === s.source.lifecycleRevision &&
      a.anchor.accessRevision === s.source.accessRevision
    );
  const [hook] = await db
    .select({ id: projectGitRemotes.id })
    .from(projectGitRemotes)
    .where(
      and(
        eq(projectGitRemotes.id, s.target.remoteId),
        eq(projectGitRemotes.webhookId, s.source.hookId),
        eq(projectGitRemotes.webhookInstalledGeneration, s.source.installedGeneration),
        eq(projectGitRemotes.webhookCallbackUrl, s.source.callback.url),
      ),
    );
  return !!hook;
}

async function covered(tx: Tx, s: TagStage, p: TagPayload) {
  const cut = await intakeCut(tx, s.repo, unboundTagKey(s.target));
  if (!cut || cut.blocked) throw new RoutingDeferred("tag_admission_pending");
  const first = await firstRelease(tx, s.target, s.revision, undefined, cut);
  if (!first || first.skip || !first.epoch || first.epoch !== cut.epoch) return false;
  const start = first.at - DAY;
  if (first.pending || (cut.since > start && cut.possibleSince <= start))
    throw new RoutingDeferred("tag_coverage_pending");
  return cut.since <= start && !!p.publishedAt && Date.parse(p.publishedAt) >= start;
}

export async function verifyWindow(
  tx: Tx,
  s: TagStage,
  p: TagPayload,
  refs: { id: string; hash: string }[],
) {
  if (p.kind !== "release" || p.headSha) return;
  if (!(await covered(tx, s, p))) throw new RoutingRefusal("tag_history_incomplete");
  const live = (await supports(tx, s, p)).map(({ id, hash }) => ({ id, hash }));
  if (
    refs.length !== live.length ||
    live.some((r, i) => refs[i]?.id !== r.id || refs[i].hash !== r.hash)
  )
    throw new RoutingDeferred("tag_observation_changed");
}

export async function readTag(
  db: AppDb,
  s: TagStage,
  p: TagPayload,
  factory: ForgeRoutingClientFactory,
  signal: AbortSignal,
) {
  if (!s.authority || !(await sourceLive(db, s))) throw new RoutingRefusal("connection_changed");
  // An empty snapshot is authoritative only after all earlier requests have
  // resolved. Commit negative receipt decisions independently of proof failure.
  const refs =
    p.kind === "release" && !p.headSha
      ? await db.transaction(async (tx) => {
          await lockRemoteCoverage(tx, s.target.accountId);
          if (!(await covered(tx, s, p))) return null;
          return supports(tx, s, p);
        })
      : [];
  if (!refs) throw new RoutingRefusal("tag_history_incomplete");
  ensureInboundFailureRegistry();
  const client = inboundForgeClient(db, s.authority, factory, { signal });
  const commits = new Set<string>();
  for (const objectSha of new Set(p.headSha ? [p.headSha] : refs.map((r) => r.sha))) {
    const result =
      s.target.provider === "github"
        ? await client.resolveTagCommit({ objectSha })
        : { sha: objectSha };
    const sha = "sha" in result && fullGitShaSchema.safeParse(result.sha.toLowerCase()).data;
    if (!sha) throw new RoutingRefusal("tag_commit_unverified");
    commits.add(sha);
  }
  const current = await client.resolveTagCommit({ tag: p.tag });
  if (commits.size !== 1 || !("sha" in current) || !commits.has(current.sha.toLowerCase()))
    throw new RoutingRefusal("stale_tag");
  return { head: current.sha.toLowerCase(), refs: refs.map(({ id, hash }) => ({ id, hash })) };
}

async function emit(
  tx: Tx,
  s: TagStage,
  p: TagPayload,
  result: Awaited<ReturnType<typeof readTag>>,
) {
  const { authority: a, route, owner } = s;
  if (!a || !owner || !route) return;
  const { routing, ...item } = route;
  const dest = routing.destinations.find(
    (d) => d.anchor.remoteId === owner.remoteId && d.anchor.projectId === owner.projectId,
  );
  if (!dest || !(await revalidateForgeRemoteAuthority(tx, dest, { activation: "enabled" }))) return;
  const candidates = [];
  for (const c of routing.candidates) {
    if (!c.enabled || c.projectId !== owner.projectId || c.action !== "follow_up") continue;
    const [live] = await tx
      .select({ id: projectSubscriptions.id })
      .from(projectSubscriptions)
      .innerJoin(projectLoops, eq(projectLoops.id, projectSubscriptions.loopId))
      .where(
        and(
          eq(projectSubscriptions.id, c.subscriptionId),
          eq(projectSubscriptions.projectId, c.projectId),
          eq(projectSubscriptions.enabled, true),
          eq(projectLoops.id, c.loopId),
          eq(projectLoops.enabled, true),
          eq(projectLoops.currentRevisionId, c.revisionId),
          sql`${projectLoops.deletedAt} is null`,
        ),
      )
      .for("share", { noWait: true });
    if (live) candidates.push(c);
  }
  if (!candidates.length) return;
  const { head, refs } = result;
  routing.owner = {
    taskId: owner.taskId,
    projectId: owner.projectId,
    remoteId: owner.remoteId,
    headPending: false,
    codeTargetEpoch: owner.epoch,
  };
  routing.tagProof = {
    binding: s.binding,
    birth: s.birth,
    tag: p.tag,
    commit: head,
    original: p.headSha,
    witness: owner.witness,
    revision: s.revision,
    observations: refs,
  };
  const receipt = await admitFrozenForgeOccurrence(
    tx,
    {
      ...item,
      payload: { ...p, headSha: head },
      receivedAt: new Date(item.envelope.receivedAt),
      accountId: a.accountId,
      provider: a.provider,
      connectionKey: forgeConnectionKey(a.provider, a.config),
    },
    {
      mode: "remote_ingress",
      authority: a,
      routing: { ...routing, destinations: [dest], candidates },
    },
    candidates,
  );
  if (receipt.conflict) throw new RoutingRefusal("forge_occurrence_conflict");
}

async function prove(
  tx: Tx,
  s: TagStage,
  p: TagPayload,
  result: Awaited<ReturnType<typeof readTag>>,
) {
  if (!(await sourceLive(tx, s))) throw new RoutingRefusal("connection_changed");
  const { head } = result;
  const original = s.owner ?? (await tagOwner(tx, s.target, p.tag, head, s.interval));
  if (!original || (s.head && s.head !== head)) throw new RoutingRefusal("owner_unverified");
  await lockForgeRemoteTargets(tx, [s.target, { accountId: s.target.accountId, ...original }]);
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, original.taskId))
    .for(TASK_ROW_LOCK, { noWait: true });
  await lockTagRepository(tx, s.repo);
  const [row] = await tx.select().from(inbox).where(eq(inbox.id, s.birth)).for("update");
  if (!row) throw new RoutingRefusal("owner_unverified");
  const birth = tagStageSchema.parse(row.accessTarget.frozen);
  if (
    birth.excluded.includes(digest([birth.birth, head])) ||
    birth.excluded.includes("*") ||
    (birth.head && birth.head !== head) ||
    (birth.owner && digest([birth.owner]) !== digest([original])) ||
    !(await tagOwner(tx, s.target, p.tag, head, s.interval, original)) ||
    !(await tagOwner(tx, s.target, p.tag, head, undefined, original))
  )
    throw new RoutingRefusal("owner_changed");
  await verifyWindow(tx, s, p, result.refs);
  s.owner = original;
  s.head = head;
  if (s.birth !== s.binding)
    await tx
      .update(inbox)
      .set({ accessTarget: tagAccess({ ...birth, owner: original, head }) })
      .where(eq(inbox.id, s.birth));
  if (p.kind === "tag") await confirmTag(tx, s.target, original, p.tag, head, s.binding);
  await emit(tx, s, p, result);
}

const dueTags = dueProofSql(sql`clock_timestamp()`);

export function tagJob(
  db: AppDb,
  factory: ForgeRoutingClientFactory = createForgeRoutingRuntimeClient,
) {
  async function claim(id: string) {
    return db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(inbox)
        .where(and(eq(inbox.id, id), dueTags))
        .for("update", { skipLocked: true });
      if (!row) return;
      const s = tagStageSchema.parse(row.accessTarget.frozen);
      const now = +(await dueWorkTime(tx));
      const token = randomUUID();
      s.claim = { token, until: now + 90000 };
      s.failed ??= now;
      await tx
        .update(inbox)
        .set({ accessTarget: tagAccess(s) })
        .where(eq(inbox.id, id));
      return {
        id,
        token,
        s,
        p: forgeReleasePayloadSchema.parse(row.payload),
        expired: now - s.failed >= DAY,
      };
    });
  }
  type Claim = NonNullable<Awaited<ReturnType<typeof claim>>>;
  async function settle(c: Claim, result?: Awaited<ReturnType<typeof readTag>>, reason?: string) {
    await db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, c.s.target.accountId);
      const [row] = await tx.select().from(inbox).where(eq(inbox.id, c.id)).for("update");
      if (!row) return;
      const s = tagStageSchema.parse(row.accessTarget.frozen);
      if (s.completion || s.claim?.token !== c.token || s.claim.until <= +(await dueWorkTime(tx)))
        return;
      if (result) await prove(tx, s, c.p, result);
      const now = +(await dueWorkTime(tx));
      if (s.claim.until <= now) throw new RoutingDeferred("lost_lease");
      s.claim = null;
      if (result || reason || now - (s.failed ?? now) >= DAY)
        await finishTag(tx, s, reason ?? (result ? null : "tag_proof_expired"));
      else s.due = now + 30000;
      await tx
        .update(inbox)
        .set({ accessTarget: tagAccess(s) })
        .where(eq(inbox.id, c.id));
    });
  }
  async function run(c: Claim) {
    try {
      if (c.expired) {
        await settle(c, undefined, "tag_proof_expired");
        return;
      }
      if (c.p.kind === "release") {
        const [live] = await db
          .select({ id: inbox.id })
          .from(inbox)
          .where(and(eq(inbox.id, c.id), tagProofLiveSql));
        if (!live) throw new RoutingRefusal("destination_access_revoked");
      }
      await settle(c, await readTag(db, c.s, c.p, factory, AbortSignal.timeout(60000)));
    } catch (error) {
      await settle(c, undefined, error instanceof RoutingRefusal ? error.reason : undefined);
    }
  }
  return {
    claim,
    run,
    async drain() {
      const rows = await db
        .select({ id: inbox.id })
        .from(inbox)
        .where(dueTags)
        .orderBy(inbox.receivedAt, inbox.id);
      const failures: Error[] = [];
      for (const row of rows) {
        try {
          const c = await claim(row.id);
          if (c) await run(c);
        } catch (error) {
          failures.push(error instanceof Error ? error : Error("Tag job failed"));
        }
      }
      if (failures.length) throw new AggregateError(failures, "Tag jobs failed");
    },
  };
}
