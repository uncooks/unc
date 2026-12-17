import { jsonValueSchema } from "@/lib/json-value";
import { isDeepStrictEqual } from "node:util";
import { and, eq, or, sql } from "drizzle-orm";
import {
  integrationInbox as inbox,
  integrationInboxDeliveries as work,
  integrationReceipts as receipts,
  tasks,
  projects,
  webhookDeliveries as journals,
  webhookInstallationTargets as targets,
} from "@/server/db/schema";
import { digest } from "@/server/git/legacy-authority";
import {
  remoteHookRetryEnvelopeSchema,
  type RemoteHookRetryEnvelope,
} from "@/server/git/remote-hook-contracts";
import { canonicalJson } from "@/server/task-state/effective-launch";
import type { Tx } from "@/server/task-state/tx";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { forgeReleasePayloadSchema, forgeFrozenAuthoritySchema } from "./contracts";
import { resolveRetainedForgeRemoteAuthority } from "./remote-authority";
import {
  forgeRoutingRepositoryKey,
  verifyRetainedForgeRoutingOrigin,
} from "./remote-routing-owner";
import { forgeSemanticContentHash } from "./semantic-content";
import { FORGE_STAGED_FACT_CONNECTION_KEY } from "./staged-fact-namespace";
import { legacyFrozenSchema } from "./staged-repository-facts";
import { DAY, observedTag } from "./tag-stage";
import { tagRevision } from "./tag-identity";
import { SCALAR_GUARD } from "./tag-history";

type Fact = typeof inbox.$inferSelect;
function receiptMatches(row: Fact, input: RemoteHookRetryEnvelope) {
  const f = legacyFrozenSchema.parse(row.accessTarget.frozen);
  const { target: t, source: s } = input;
  if (
    !isDeepStrictEqual(t, f.target) ||
    input.receivedAt !== row.receivedAt.toISOString() ||
    row.accountId !== t.accountId ||
    row.provider !== t.provider
  )
    return false;
  if (
    s.kind === "direct"
      ? f.source.kind !== "direct" ||
        s.installedGeneration !== f.source.installedGeneration ||
        s.hookId !== f.source.hookId
      : f.source.kind !== "installation" ||
        s.integrationId !== f.source.integrationId ||
        s.installationId !== f.source.installationId
  )
    return false;
  const o = observedTag(input);
  if (
    o?.payload.kind !== "tag" ||
    o.envelope.type !== row.eventType ||
    !isDeepStrictEqual(o.payload, row.payload)
  )
    return false;
  const key = f.occurrence;
  if (
    key !== o.occurrenceId &&
    key !==
      (o.payload.providerTime
        ? JSON.stringify([o.occurrenceId, "push", o.payload.providerTime])
        : s.kind === "direct" && input.signedGitlabMessage
          ? JSON.stringify([
              o.occurrenceId,
              "gitlab-message",
              s.installedGeneration,
              input.deliveryId,
            ])
          : null)
  )
    return false;
  const semanticKey = digest([t.accountId, t.provider, t.origin, t.forgeRepoId, key]);
  return (
    semanticKey === f.semanticKey &&
    row.occurrenceId === digest([t.projectId, t.remoteId, semanticKey]) &&
    row.payloadHash === digest([key, canonicalJson(o.payload)])
  );
}

async function transferLegacyTag(tx: Tx, row: Fact, until: number) {
  const f = legacyFrozenSchema.parse(row.accessTarget.frozen);
  const t = f.target;
  const candidates = await tx
    .select({ j: journals, target: targets })
    .from(journals)
    .leftJoin(targets, and(eq(journals.id, targets.receiptId), eq(targets.remoteId, t.remoteId)))
    .where(
      and(
        eq(journals.status, "done"),
        eq(journals.remoteOutcome, "admitted"),
        or(
          and(
            eq(journals.scope, "remote"),
            eq(journals.remoteId, t.remoteId),
            eq(journals.projectId, t.projectId),
          ),
          and(
            eq(journals.scope, "installation"),
            eq(targets.outcome, "admitted"),
            eq(targets.accountId, t.accountId),
            eq(targets.projectId, t.projectId),
          ),
        ),
      ),
    );
  const matches = candidates.flatMap(({ j, target }) => {
    const native = j.installationFanout;
    const raw =
      j.scope === "remote"
        ? j.remoteRetry
        : native &&
            target &&
            native.installationId === j.installationId &&
            target.source.installationId === j.installationId &&
            target.installationId === j.installationId
          ? {
              ...native,
              deliveryId: j.deliveryId,
              target: target.target,
              source: target.source,
            }
          : null;
    const input = remoteHookRetryEnvelopeSchema.safeParse(raw).data;
    if (
      !input ||
      input.deliveryId !== j.deliveryId ||
      input.event !== j.event ||
      input.bodySha256 !== j.bodySha256 ||
      !receiptMatches(row, input)
    )
      return [];
    return [{ id: j.id, input }];
  });
  const exact = matches.length === 1 ? matches[0] : undefined;
  if (!exact && !f.completion)
    throw Error("Missing or ambiguous signed tag receipt: " + row.id + " / " + t.remoteId);
  const payload = forgeReleasePayloadSchema.parse(row.payload);
  const legacy = {
    revision: tagRevision(t, payload, exact?.input.payload, exact?.input),
    receipt: exact?.id ?? null,
    message: exact?.input.deliveryId ?? null,
    body: exact?.input.bodySha256 ?? null,
  };
  await tx
    .update(inbox)
    .set({
      accessTarget: {
        ...row.accessTarget,
        frozen: {
          ...f,
          legacy,
          completion: f.completion ?? { kind: "handed_off", retainThroughMs: until },
        },
      },
    })
    .where(eq(inbox.id, row.id));
}

// The scalar inbox retains the provider projection, not the ingress hook. In
// particular its task and integration do not identify a Standard Webhooks ID.
export async function transferSignedTags(tx: Tx, run: string) {
  const until = (await dueWorkTime(tx)).getTime() + DAY;
  for (const row of await tx
    .select()
    .from(inbox)
    .where(
      and(
        eq(inbox.connectionKey, FORGE_STAGED_FACT_CONNECTION_KEY),
        sql`${inbox.eventType} in ('github.tag.state','gitlab.tag.state') and ${inbox.accessTarget}#>>'{frozen,version}'='1' and ${inbox.accessTarget}#>'{frozen,legacy}' is null`,
      ),
    ))
    await transferLegacyTag(tx, row, until);
  const rows = await tx
    .select({ i: inbox, r: receipts, projectId: tasks.projectId, remoteId: tasks.remoteId })
    .from(receipts)
    .innerJoin(work, eq(work.receiptId, receipts.id))
    .innerJoin(inbox, eq(inbox.id, work.inboxId))
    .innerJoin(tasks, eq(tasks.id, receipts.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(work.taskId, tasks.id),
        eq(work.destinationProjectId, tasks.projectId),
        eq(work.status, "settled"),
        eq(work.decision, "followup"),
        eq(receipts.decision, "followup"),
        eq(receipts.accountId, projects.accountId),
        eq(inbox.accountId, receipts.accountId),
        eq(inbox.provider, receipts.provider),
        eq(inbox.occurrenceId, receipts.occurrenceId),
        eq(inbox.connectionKey, receipts.connectionKey),
        eq(inbox.payloadHash, receipts.payloadHash),
        sql`${inbox.eventType} in ('github.tag','gitlab.tag','github.release','gitlab.release')`,
      ),
    )
    .orderBy(receipts.createdAt, receipts.id);
  for (const { i, r, projectId, remoteId } of rows) {
    const p = forgeReleasePayloadSchema.safeParse(i.payload).data;
    const frozen = forgeFrozenAuthoritySchema.safeParse(i.accessTarget.frozen).data;
    if (
      !p ||
      !frozen ||
      !remoteId ||
      !isDeepStrictEqual(p.repository, frozen.repository) ||
      i.provider !== frozen.provider ||
      !r.taskId
    )
      continue;
    const a = await resolveRetainedForgeRemoteAuthority(
      tx,
      { projectId, remoteId, accountId: i.accountId },
      frozen,
    );
    if (!a || !(await verifyRetainedForgeRoutingOrigin(tx, a, { ...i, projectId, remoteId })))
      continue;
    const repo = {
      accountId: i.accountId,
      provider: a.provider,
      origin: new URL(a.repository.url).origin,
      forgeRepoId: a.repository.id,
    };
    const hash = forgeSemanticContentHash(i);
    if (!hash || i.eventType !== a.provider + "." + p.kind) continue;
    const r0 = tagRevision(repo, p);
    let revision = r0;
    if (p.kind === "release" && a.provider === "github") {
      // GitHub's immutable release ID and update instant are in the scalar occurrence tuple.
      const tuple = jsonValueSchema.parse(JSON.parse(i.occurrenceId));
      if (
        !Array.isArray(tuple) ||
        typeof tuple[2] !== "string" ||
        !/^release:[1-9][0-9]*$/.test(tuple[2]) ||
        typeof tuple[4] !== "string" ||
        !p.publishedAt
      )
        continue;
      revision = tagRevision(repo, p, { release: { id: tuple[2].slice(8), updated_at: tuple[4] } });
    }
    if (revision.legacyId !== i.occurrenceId) continue;
    const base = { accountId: i.accountId, provider: a.provider, payloadHash: hash };
    if (a.provider === "gitlab" && (p.kind === "tag" ? !p.providerTime : p.action === "update")) {
      await tx
        .insert(receipts)
        .values({
          ...base,
          connectionKey: SCALAR_GUARD,
          occurrenceId: digest([run, r.id]),
          subjectKey: revision.base,
          actionResult: { revision, until },
        })
        .onConflictDoNothing();
    } else {
      const connectionKey = forgeRoutingRepositoryKey(a);
      const alias = { version: 2, receiptId: r.id, projectId, remoteId };
      const [saved] = await tx
        .insert(receipts)
        .values({
          ...base,
          connectionKey,
          occurrenceId: revision.semanticId,
          taskId: r.taskId,
          ownerTaskId: r.taskId,
          decision: "deduped",
          actionResult: alias,
        })
        .onConflictDoNothing()
        .returning();
      if (!saved) {
        const [old] = await tx
          .select()
          .from(receipts)
          .where(
            and(
              eq(receipts.accountId, i.accountId),
              eq(receipts.provider, i.provider),
              eq(receipts.connectionKey, connectionKey),
              eq(receipts.occurrenceId, revision.semanticId),
            ),
          );
        if (!old || old.payloadHash !== hash || !isDeepStrictEqual(old.actionResult, alias))
          throw Error("Inconsistent historical tag winner");
      }
    }
  }
}
