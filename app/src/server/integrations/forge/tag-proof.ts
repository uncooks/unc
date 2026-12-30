import {
  machineTransaction,
  lockLiveProjects,
  restarting,
  recordContention,
  restartDeferral,
  bindClaim,
  settleResponse,
  restartItem,
  RetiredOwner,
  withForgeTaskLock,
} from "@/server/git/forge-recovery";
import { dueProofSql, tagProofLiveSql } from "./tag-work";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { randomUUID } from "node:crypto";
import { and, eq, sql, DrizzleQueryError } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  integrationInbox as inbox,
  projectGitRemotes,
  projectLoops,
  projectSubscriptions,
  tasks,
} from "@/server/db/schema";
import { digest } from "@/server/git/legacy-authority";
import { assertAccessRevisions, lockProjectCoverage } from "@/server/git/remote-connection";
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
import { DAY, tagStageSchema, tagAccess, finishTag, type TagStage } from "./tag-stage";
import { tagObservations, tagEvidence, checkedTag } from "./tag-stage";
import type { ForgeRoutingClientFactory } from "./client";
import { type TagPayload } from "./tag-identity";
import { tagProofNotHeldSql } from "@/server/runtime/repository-reach";

async function supports(db: Tx, s: TagStage, p: TagPayload, lock = false) {
  if (p.kind !== "release" || p.headSha) return [];
  const t = s.target;
  const rows = await tagObservations(db, t, p.tag, lock);
  if (s.support.some((ref) => !rows.some((r) => r.id === ref.id && r.payloadHash === ref.hash)))
    throw new RoutingRefusal("tag_history_incomplete");
  if (!rows.length || rows.length > 500 || !p.publishedAt)
    throw new RoutingRefusal("tag_history_incomplete");
  // Deletion cancels one recipient, not the signed revision. Keep both hashes
  // in the proof window, but require independent admission of that exact copy.
  const observations = rows.map(checkedTag);
  const identity = (f: TagStage, hash: string) =>
    digest([f.repo, f.birth, f.interval, f.revision.key, hash]);
  const admitted = new Set(
    observations
      .filter(({ s }) => s.state === "admitted" && s.authority && !s.refusal)
      .map(({ s, hash }) => identity(s, hash)),
  );
  return observations.map(({ s: f, p: tag, hash }) => {
    if (f.state === "reserved" && !f.completion) throw new RoutingDeferred("tag_admission_pending");
    const cancelledCopy =
      f.state === "discarded" &&
      f.completion?.kind === "deletion_cancelled" &&
      f.authority &&
      !f.refusal &&
      admitted.has(identity(f, hash));
    if (
      (f.state !== "admitted" && !cancelledCopy) ||
      !tag.providerTime ||
      tag.kind !== "tag" ||
      !tag.headSha ||
      !Number.isFinite(Date.parse(tag.providerTime)) ||
      Date.parse(tag.providerTime) > Date.parse(p.publishedAt ?? "")
    )
      throw new RoutingRefusal("tag_history_incomplete");
    return { id: f.binding, hash, sha: tag.headSha };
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

export async function verifyWindow(
  tx: Tx,
  s: TagStage,
  p: TagPayload,
  refs: { id: string; hash: string }[],
) {
  if (p.kind !== "release" || p.headSha) return;
  const live = (await supports(tx, s, p, true)).map(({ id, hash }) => ({ id, hash }));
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
  const refs =
    p.kind === "release" && !p.headSha
      ? await machineTransaction(db, async (tx) => {
          await lockProjectCoverage(tx, s.target.accountId, [s.target.projectId]);
          return supports(tx, s, p);
        })
      : [];
  const objects = new Set(p.headSha ? [p.headSha] : refs.map((ref) => ref.sha));
  const github = s.target.provider === "github";
  if (!github && objects.size !== 1) throw new RoutingRefusal("tag_commit_unverified");
  ensureInboundFailureRegistry();
  const client = inboundForgeClient(db, s.authority, factory, { signal });
  // Recreated annotated tags may have distinct object IDs for the same commit.
  let sha: string | undefined;
  for (const objectSha of objects) {
    const result = github ? await client.resolveTagCommit({ objectSha }) : { sha: objectSha };
    const commit = "sha" in result && fullGitShaSchema.safeParse(result.sha.toLowerCase()).data;
    if (!commit || (sha && sha !== commit)) throw new RoutingRefusal("tag_commit_unverified");
    sha = commit;
  }
  if (!sha) throw new RoutingRefusal("tag_commit_unverified");
  const current = await client.resolveTagCommit({ tag: p.tag });
  if (!("sha" in current) || current.sha.toLowerCase() !== sha)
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
  birth: TagStage,
  s: TagStage,
  p: TagPayload,
  result: Awaited<ReturnType<typeof readTag>>,
) {
  if (!(await sourceLive(tx, s))) throw new RoutingRefusal("connection_changed");
  const { head } = result;
  const original = s.owner ?? (await tagOwner(tx, s.target, p.tag, head, s.interval));
  if (!original || (s.head && s.head !== head)) throw new RoutingRefusal("owner_unverified");
  await lockForgeRemoteTargets(tx, [s.target, { accountId: s.target.accountId, ...original }]);
  await withForgeTaskLock({ ids: [original.taskId], excludeClosed: false, exactTask: true }, () =>
    tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, original.taskId))
      .for(TASK_ROW_LOCK, { noWait: true }),
  );
  await lockTagRepository(tx, s.repo);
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

const proofClock = sql`clock_timestamp()`;
const dueTags = dueProofSql(proofClock);

export function tagJob(
  db: AppDb,
  factory: ForgeRoutingClientFactory = createForgeRoutingRuntimeClient,
) {
  async function claim(id: string) {
    return machineTransaction(db, async (tx) => {
      if (restarting()) {
        const [sample] = await tx
          .select({ access: inbox.accessTarget })
          .from(inbox)
          .where(and(eq(inbox.id, id), dueTags));
        if (!sample) return;
        const { target, repo } = tagStageSchema.parse(sample.access.frozen);
        await lockProjectCoverage(tx, target.accountId, [target.projectId]);
        await lockLiveProjects(tx, target.accountId, [target.projectId]);
        await lockTagRepository(tx, repo);
      }
      const [row] = await tx
        .select()
        .from(inbox)
        .where(and(eq(inbox.id, id), dueTags, tagProofNotHeldSql(proofClock)))
        .for("update", { skipLocked: true });
      if (!row) return;
      const s = tagStageSchema.parse(row.accessTarget.frozen);
      const now = +(await dueWorkTime(tx));
      const token = randomUUID();
      s.claim = { token, until: now + 90000 };

      await tx
        .update(inbox)
        .set({ accessTarget: tagAccess(s) })
        .where(eq(inbox.id, id));
      return {
        id,
        token,
        s,
        p: forgeReleasePayloadSchema.parse(row.payload),
        expired: s.failed !== null && now - s.failed >= DAY,
      };
    });
  }
  type Claim = NonNullable<Awaited<ReturnType<typeof claim>>>;
  async function settle(
    c: Claim,
    result?: Awaited<ReturnType<typeof readTag>> & { fingerprint: string },
    reason?: string,
    defer = false,
  ) {
    return (defer ? machineTransaction : settleResponse)(db, async (tx) => {
      if (defer) await lockLiveProjects(tx, c.s.target.accountId, [c.s.target.projectId]);
      else await lockProjectCoverage(tx, c.s.target.accountId, [c.s.target.projectId]);
      const evidence = result ? await tagEvidence(tx, c.s, true) : undefined;
      const [row] = evidence
        ? []
        : await tx.select().from(inbox).where(eq(inbox.id, c.id)).for("update", { noWait: true });
      const s = evidence?.s ?? (row && tagStageSchema.parse(row.accessTarget.frozen));
      if (
        !s ||
        s.completion ||
        s.claim?.token !== c.token ||
        s.claim.until <= +(await dueWorkTime(tx))
      )
        return false;
      if (result && evidence) {
        if (result.fingerprint !== evidence.fingerprint)
          throw new RoutingRefusal("tag_commit_unverified");
        await prove(tx, evidence.birth, s, evidence.p, result);
      }
      const now = +(await dueWorkTime(tx));
      if (s.claim.until <= now) throw new RoutingDeferred("lost_lease");
      s.claim = null;
      if (!defer) {
        if (result || reason || now - (s.failed ?? now) >= DAY)
          await finishTag(tx, s, reason ?? (result ? null : "tag_proof_expired"));
        else {
          s.failed ??= now;
          s.due = now + 30000;
        }
      }
      await tx
        .update(inbox)
        .set({ accessTarget: tagAccess(s) })
        .where(eq(inbox.id, c.id));
      if (result && s.authority) {
        const dest = s.route?.routing.destinations.find(
          (d) => d.anchor.projectId === s.owner?.projectId,
        );
        await assertAccessRevisions(tx, [s.authority.anchor, ...(dest ? [dest.anchor] : [])]);
      }
      return !defer;
    });
  }
  async function run(c: Claim) {
    const liveLease = (marginMs = 0) =>
      and(
        eq(inbox.id, c.id),
        sql`${inbox.accessTarget}#>>'{frozen,claim,token}'=${c.token}
          and (${inbox.accessTarget}#>>'{frozen,claim,until}')::bigint
            > extract(epoch from clock_timestamp())*1000 + ${marginMs}::bigint`,
      );
    bindClaim(
      async (tx) => {
        const [live] = await tx.select({ id: inbox.id }).from(inbox).where(liveLease());
        if (!live) throw new RetiredOwner();
        await lockLiveProjects(tx, c.s.target.accountId, [c.s.target.projectId]);
      },
      (marginMs) => sql`exists(select 1 from ${inbox} where ${liveLease(marginMs)})`,
    );
    try {
      if (c.expired) {
        return await settle(c, undefined, "tag_proof_expired");
      }
      if (c.p.kind === "release") {
        const [live] = await db
          .select({ id: inbox.id })
          .from(inbox)
          .where(and(eq(inbox.id, c.id), tagProofLiveSql));
        if (!live) throw new RoutingRefusal("destination_access_revoked");
      }
      const { s, p, fingerprint } = await tagEvidence(db, c.s);
      if (s.claim?.token !== c.token) return false;
      return await settle(c, {
        ...(await readTag(db, s, p, factory, AbortSignal.timeout(60000))),
        fingerprint,
      });
    } catch (error) {
      if (restartDeferral(error)) {
        recordContention(error);
        if (!(error instanceof RetiredOwner)) await settle(c, undefined, undefined, true);
        return false;
      }
      if (restarting() && error instanceof DrizzleQueryError) throw error;
      return settle(c, undefined, error instanceof RoutingRefusal ? error.reason : undefined);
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
          await restartItem(async () => {
            const c = await claim(row.id);
            if (c) await run(c);
          });
        } catch (error) {
          failures.push(error instanceof Error ? error : Error("Tag job failed"));
        }
      }
      if (failures.length) throw new AggregateError(failures, "Tag jobs failed");
    },
  };
}
