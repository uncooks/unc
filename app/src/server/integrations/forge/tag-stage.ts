import { recoverRow, restarting } from "@/server/git/forge-recovery";
import { lockTagRepository, nextInterval, tagOwner } from "./tag-owner";
import type { AppDb } from "@/server/db/client";
import { lockLiveRemoteCoverage } from "@/server/git/remote-connection";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { integrationInbox as inbox } from "@/server/db/schema";
import { digest } from "@/server/git/legacy-authority";
import {
  remoteHookDeliverySourceSchema,
  remoteHookTargetSchema,
  type RemoteHookRetryEnvelope,
} from "@/server/git/remote-hook-contracts";
import { parseGitLabRepoUrl } from "@/server/git/repo-url";
import { WebhookDeliveryConflictError } from "@/server/git/webhook-deliveries";
import { canonicalJson } from "@/server/task-state/effective-launch";
import type { Tx } from "@/server/task-state/tx";
import { RoutingRefusal } from "../routing/settlement-errors";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import {
  forgeReleasePayloadSchema,
  forgeRemoteAuthoritySchema,
  forgeRepositorySchema,
} from "./contracts";
import { normalizeCredentiallessForgeFacts } from "./core-facts";
import { forgeOccurrenceContent } from "./normalize";
import type { VerifiedStage } from "./remote-ingress";
import {
  tagWitnessSchema,
  revisionSchema,
  frozenOccurrenceSchema,
  type ForgeRoutingSnapshot,
} from "./remote-ingress-contracts";
import { FORGE_STAGED_FACT_CONNECTION_KEY as key } from "./staged-fact-namespace";
import {
  publishedRelease,
  releasePayload,
  samePossibleUpdate,
  tagRepoKey,
  tagRevision,
} from "./tag-identity";

export const DAY = 86400000;
export const tagStageSchema = z.strictObject({
  version: z.literal(2),
  target: remoteHookTargetSchema,
  source: remoteHookDeliverySourceSchema,
  repo: z.string(),
  revision: revisionSchema,
  occurrence: z.string(),
  semanticKey: z.string(),
  binding: z.uuid(),
  delivery: z.string(),
  body: z.string(),
  event: z.string(),
  authority: forgeRemoteAuthoritySchema.nullable(),
  route: frozenOccurrenceSchema.nullable(),
  support: z.array(z.strictObject({ id: z.uuid(), hash: z.string() })).max(500),
  interval: z.number(),
  owner: tagWitnessSchema.nullable(),
  head: z.string().nullable(),
  excluded: z.array(z.string()),
  claim: z.strictObject({ token: z.uuid(), until: z.number() }).nullable(),
  due: z.number(),
  failed: z.number().nullable(),
  birth: z.uuid(),
  state: z.enum(["reserved", "admitted", "discarded"]),
  refusal: z.string().nullable(),
  completion: z
    .strictObject({
      kind: z.enum(["handed_off", "deletion_cancelled"]),
      retainThroughMs: z.number(),
    })
    .nullable(),
});
export type TagStage = z.infer<typeof tagStageSchema>;
export const tagStages = and(
  eq(inbox.connectionKey, key),
  sql`${inbox.accessTarget}#>>'{frozen,version}'='2'`,
);
export function tagAccess(frozen: TagStage) {
  return { kind: key, frozen };
}
export async function finishTag(tx: Tx, s: TagStage, reason: string | null) {
  s.completion = { kind: "handed_off", retainThroughMs: (await dueWorkTime(tx)).getTime() + DAY };
  s.refusal = reason;
}
export function observedTag(input: RemoteHookRetryEnvelope) {
  const { target, event, payload: raw } = input;
  const repository = forgeRepositorySchema.parse({
    host: new URL(target.origin).host,
    id: target.forgeRepoId,
    url: target.repoUrl,
    fullPath: parseGitLabRepoUrl(target.repoUrl).projectPath,
  });
  const context = {
    authority: { provider: target.provider, accountId: target.accountId, repository },
    receivedAt: new Date(input.receivedAt),
  };
  if (event === (target.provider === "github" ? "release" : "Release Hook")) {
    const payload = releasePayload(target.provider, raw, repository);
    return (
      payload &&
      forgeOccurrenceContent(context, {
        actorId: "",
        machine: true,
        stateFact: true,
        type: "release.state",
        objectId: "release:" + payload.tag + ":state",
        revision: payload.publishedAt ?? "unverified",
        payload,
      })
    );
  }
  return normalizeCredentiallessForgeFacts(event, raw, context).find(
    (f) => f.payload.kind === "tag",
  );
}

function restrictRoute(s: TagStage, first: TagStage) {
  const r = s.route?.routing;
  const ceiling = first.route?.routing;
  if (!r) return;
  r.destinations = r.destinations.filter((d) =>
    ceiling?.destinations.some((other) => isDeepStrictEqual(d, other)),
  );
  r.candidates = r.candidates.filter(
    (c) =>
      c.enabled &&
      c.action === "follow_up" &&
      ceiling?.candidates.some((other) => isDeepStrictEqual(c, other)) &&
      r.destinations.some((d) => d.anchor.projectId === c.projectId),
  );
}

type EvidenceRow = typeof inbox.$inferSelect;

function payloadDigest(occurrence: string, payload: Parameters<typeof canonicalJson>[0]) {
  return digest([occurrence, canonicalJson(payload)]);
}

export function checkedTag(row: EvidenceRow | undefined) {
  const s = tagStageSchema.safeParse(row?.accessTarget.frozen).data;
  const p = forgeReleasePayloadSchema.safeParse(row?.payload).data;
  if (
    !row ||
    !s ||
    !p ||
    s.binding !== row.id ||
    s.repo !== tagRepoKey(s.target) ||
    s.revision.key !== digest([s.repo, s.revision.semanticId]) ||
    s.target.accountId !== row.accountId ||
    s.target.provider !== row.provider ||
    row.payloadHash !== payloadDigest(s.occurrence, p)
  )
    throw new RoutingRefusal("tag_commit_unverified");
  return { s, p, hash: row.payloadHash };
}

// Lock a copy and its original in the same order, including when both ids coincide.
export async function tagEvidence(
  db: AppDb | Tx,
  ref: Pick<TagStage, "binding" | "birth">,
  lock = false,
) {
  const query = db
    .select()
    .from(inbox)
    .where(and(tagStages, inArray(inbox.id, [ref.binding, ref.birth])))
    .orderBy(inbox.id);
  const rows = await (lock ? query.for("update", { noWait: true }) : query);
  const stage = checkedTag(rows.find((r) => r.id === ref.binding));
  const birth = checkedTag(rows.find((r) => r.id === ref.birth));
  if (
    stage.s.state !== "admitted" ||
    stage.s.refusal ||
    stage.s.birth !== ref.birth ||
    !birth.s.authority ||
    birth.s.birth !== ref.birth ||
    birth.s.repo !== stage.s.repo ||
    birth.s.revision.key !== stage.s.revision.key ||
    birth.s.interval !== stage.s.interval ||
    birth.p.kind !== stage.p.kind ||
    birth.p.tag !== stage.p.tag
  )
    throw new RoutingRefusal("tag_commit_unverified");
  return { ...stage, birth: birth.s, fingerprint: digest([stage.hash, birth.hash]) };
}

export function tagObservations(db: AppDb | Tx, t: TagStage["target"], tag: string, lock = false) {
  const query = db
    .select()
    .from(inbox)
    .where(
      and(
        eq(inbox.accountId, t.accountId),
        eq(inbox.provider, t.provider),
        tagStages,
        eq(inbox.eventType, t.provider + ".tag.state"),
        sql`${inbox.payload}->>'tag'=${tag} and ${inbox.accessTarget}#>>'{frozen,target,origin}'=${t.origin} and ${inbox.accessTarget}#>>'{frozen,target,forgeRepoId}'=${t.forgeRepoId}`,
      ),
    )
    .orderBy(inbox.id)
    .limit(501);
  return lock ? query.for("share", { noWait: true }) : query;
}

export async function reserveTagStage(
  tx: Tx,
  { input, binding, snapshot, tag }: Parameters<VerifiedStage>[1],
) {
  const occurrence = observedTag(input);
  if (!occurrence) return null;
  const payload = forgeReleasePayloadSchema.parse(occurrence.payload);
  const { target, source } = input;
  const revision = tagRevision(target, payload, input.payload, input);
  const repo = tagRepoKey(target);
  await lockTagRepository(tx, repo);
  const s: TagStage = {
    version: 2,
    target,
    source,
    repo,
    revision,
    occurrence: JSON.stringify([revision.semanticId, "signed"]),
    semanticKey: revision.key,
    support: [],
    interval: 0,
    owner: null,
    head: null,
    excluded: [],
    claim: null,
    due: 0,
    failed: null,
    binding,
    delivery: digest([input.deliveryId]),
    body: input.bodySha256,
    event: input.event,
    authority: snapshot.authority,
    route: tag ?? null,
    birth: binding,
    state: "reserved",
    completion: null,
    refusal:
      payload.kind === "release" &&
      !publishedRelease(target.provider, input.payload, input.receivedAt)
        ? "not_published"
        : null,
  };
  if (
    tag &&
    (tag.routing.semanticId !== revision.semanticId || !isDeepStrictEqual(tag.payload, payload))
  )
    throw new WebhookDeliveryConflictError();
  const prior = await tx
    .select({ id: inbox.id, access: inbox.accessTarget, hash: inbox.payloadHash })
    .from(inbox)
    .where(
      and(
        tagStages,
        eq(inbox.accountId, target.accountId),
        sql`${inbox.accessTarget}#>>'{frozen,revision,base}'=${revision.base}`,
      ),
    );
  const hash = payloadDigest(s.occurrence, payload);
  for (const row of prior) {
    const old = tagStageSchema.parse(row.access.frozen);
    if (old.revision.key === revision.key) {
      if (old.binding === old.birth) {
        s.birth = old.birth;
        s.support = old.support;
        s.interval = old.interval;
        s.head = old.head;
        s.owner = old.owner;
        s.excluded = old.excluded;
        // A terminal birth no longer captures changing owner projections.
        // Another transport cannot reopen its proof interval.
        if (old.refusal) s.refusal = old.refusal;
        else if (!old.authority) s.refusal = "not_eligible";
        restrictRoute(s, old);
      }
      if (
        old.route && tag
          ? old.route.routing.semanticHash !== tag.routing.semanticHash
          : row.hash !== hash
      )
        s.refusal = "conflicting_copy";
      else if (old.target.remoteId === target.remoteId) s.refusal = "duplicate";
    } else if (
      revision.scope &&
      old.binding === old.birth &&
      old.revision.scope &&
      !old.refusal?.startsWith("ambiguous") &&
      samePossibleUpdate(old.revision, revision)
    )
      s.refusal = "ambiguous_scope";
  }
  if (payload.kind === "release" && !payload.headSha) {
    if (!s.refusal && s.birth === binding) {
      const observations = await tagObservations(tx, target, payload.tag);
      if (observations.length > 500) s.refusal = "tag_history_incomplete";
      else s.support = observations.map(({ id, payloadHash }) => ({ id, hash: payloadHash }));
    }
  }
  if (s.birth === binding) {
    restrictRoute(s, s);
    s.interval = await nextInterval(tx, target);
    if (target.provider === "gitlab" && payload.headSha && !s.refusal) {
      s.head = payload.headSha;
      s.owner = await tagOwner(tx, target, payload.tag, payload.headSha);
      if (!s.owner) s.refusal = "owner_unverified";
    }
  }
  await tx.insert(inbox).values({
    id: binding,
    accountId: target.accountId,
    provider: target.provider,
    connectionKey: key,
    occurrenceId: digest([binding, revision.key]),
    payloadHash: hash,
    eventClass: "provider_state_fact",
    eventType: occurrence.envelope.type,
    actor: occurrence.envelope.actor,
    envelope: occurrence.envelope,
    payload,
    receivedAt: occurrence.receivedAt,
    accessTarget: tagAccess(tagStageSchema.parse(s)),
  });
  return "tag:" + binding;
}

export async function consumeTagStage(
  tx: Tx,
  input: RemoteHookRetryEnvelope,
  machine: NonNullable<ForgeRoutingSnapshot["machine"]>,
) {
  const [row] = await tx
    .select()
    .from(inbox)
    .where(and(tagStages, eq(inbox.id, machine.binding)))
    .for("update", restarting() ? { noWait: true } : {});
  if (!row || machine.staged !== "tag:" + row.id) throw new WebhookDeliveryConflictError();
  const s = tagStageSchema.parse(row.accessTarget.frozen);
  const source = remoteHookDeliverySourceSchema.parse(input.source);
  if (source.kind === "installation") delete source.forgeRouting;
  if (
    s.binding !== machine.binding ||
    s.event !== input.event ||
    s.body !== input.bodySha256 ||
    s.delivery !== digest([input.deliveryId]) ||
    !isDeepStrictEqual(input.target, s.target) ||
    !isDeepStrictEqual(source, s.source) ||
    !isDeepStrictEqual(s.authority, input.forgeRouting?.authority)
  )
    throw new WebhookDeliveryConflictError();
  if (s.state !== "reserved" || s.completion) return "duplicate";
  s.state = "admitted";
  if (
    s.refusal ||
    !s.authority ||
    (forgeReleasePayloadSchema.parse(row.payload).kind === "release" &&
      !s.route?.routing.candidates.length)
  )
    await finishTag(tx, s, s.refusal ?? "not_eligible");
  await tx
    .update(inbox)
    .set({ accessTarget: tagAccess(s) })
    .where(eq(inbox.id, row.id));
  return s.refusal === "duplicate" ? "duplicate" : "admitted";
}

export async function recoverTagReservations(db: AppDb, id?: string) {
  const reserved = and(
    tagStages,
    sql`${inbox.accessTarget}#>>'{frozen,state}'='reserved' and ${inbox.accessTarget}#>>'{frozen,completion}' is null`,
  );
  for (const row of await db
    .select({
      id: inbox.id,
      account: inbox.accountId,
      project: sql<string>`${inbox.accessTarget}#>>'{frozen,target,projectId}'`,
    })
    .from(inbox)
    .where(and(reserved, id !== undefined ? eq(inbox.id, id) : undefined))) {
    await recoverRow(db, async (tx) => {
      if (!(await lockLiveRemoteCoverage(tx, row.account, row.project))) return;
      const [orphan] = await tx
        .select()
        .from(inbox)
        .where(
          and(
            reserved,
            eq(inbox.id, row.id),
            sql`not exists(
 select from webhook_deliveries d
 where d.scope='remote' and d.remote_id=${inbox.accessTarget}#>>'{frozen,target,remoteId}'
 and d.project_id=${row.project} and d.status <> 'done' and d.retry_gave_up_at is null and
 d.retry_repo_snapshot#>>'{forgeRouting,machine,binding}'=${row.id})`,
          ),
        )
        .for("update", { noWait: true });
      if (!orphan) return;
      const s = tagStageSchema.parse(orphan.accessTarget.frozen);
      s.state = "discarded";
      await finishTag(tx, s, "lost_admission");
      await tx
        .update(inbox)
        .set({ accessTarget: tagAccess(s) })
        .where(eq(inbox.id, row.id));
    });
  }
}

// Hold the complete repository/tag set while a release can still consume
// it. An explicit reference alone cannot protect arrivals after first bind.
export async function tagEvidenceNeeded(tx: Tx, row: typeof inbox.$inferSelect) {
  if (row.connectionKey === "forge-tag-prior:v1") {
    const open = await tx
      .select({ id: inbox.id })
      .from(inbox)
      .where(
        and(
          tagStages,
          sql`${inbox.accessTarget}#>>'{frozen,repo}'=${row.subjectKey} and ${inbox.accessTarget}#>>'{frozen,completion}' is null`,
        ),
      )
      .limit(1);
    return open.length > 0;
  }
  if (
    row.connectionKey !== key ||
    ![
      "github.tag.state",
      "gitlab.tag.state",
      "github.release.state",
      "gitlab.release.state",
    ].includes(row.eventType)
  )
    return false;
  const result = await tx.execute(sql`select 1 where ${tagEvidenceNeededSql(sql`${row.id}`)}`);
  return result.rows.length > 0;
}

export function tagEvidenceNeededSql(id: SQL) {
  return sql`exists (
 select from integration_inbox original join integration_inbox s on s.account_id=original.account_id and s.provider=original.provider and s.connection_key=original.connection_key
 and s.access_target#>>'{frozen,target,origin}'=original.access_target#>>'{frozen,target,origin}'
 and s.access_target#>>'{frozen,target,forgeRepoId}'=original.access_target#>>'{frozen,target,forgeRepoId}'
 and s.payload->>'tag'=original.payload->>'tag'
 where original.id=${id} and (
 s.access_target#>>'{frozen,completion}' is null
 or (s.id<>original.id and s.access_target#>>'{frozen,birth}'=original.id::text and (s.access_target#>>'{frozen,completion,retainThroughMs}')::numeric>extract(epoch from clock_timestamp())*1000)
 or exists(select from integration_inbox routed join integration_inbox_deliveries d on routed.id=d.inbox_id
 where routed.access_target#>>'{frozen,routing,tagProof,binding}'=s.id::text and
 (d.status<>'settled' or exists(select from task_input_mailbox m where m.task_id=d.task_id and
 (m.delivery_id=d.id or m.presentation#>>'{obligation,originalId}'=d.id::text) and
 (m.drained_at is null or exists(select from pending_agent_inputs p where p.task_id=m.task_id and p.integration_delivery_id=m.delivery_id)))))) )`;
}
