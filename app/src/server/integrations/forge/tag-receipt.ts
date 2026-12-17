import { isDeepStrictEqual } from "node:util";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { id, object } from "./normalize";
import type { JsonValue } from "@/lib/json-value";
import { accountIntegrations, integrationReceipts as receipts } from "@/server/db/schema";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import { githubAppCoverageEligibleSql } from "@/server/git/connection-candidates";
import { lockRemoteCoverage } from "@/server/git/remote-connection";
import { digest } from "@/server/git/legacy-authority";
import {
  remoteHookInstallationEnvelopeSchema,
  type RemoteHookRetryEnvelope,
} from "@/server/git/remote-hook-contracts";
import { authenticatedWebhookRepository } from "@/server/git/remote-webhook-receiver";
import { WebhookDeliveryConflictError } from "@/server/git/webhook-deliveries";
import { intakeCut } from "@/server/git/verified-intake";
import type { VerifiedGithubAppInstallationDelivery } from "@/server/git/github-app/app-webhook";
import type { Tx } from "@/server/task-state/tx";
import {
  releasePayload,
  guardedReplay,
  tagRepoKey,
  unboundTagKey,
  tagRevision,
  type TagRepository,
  type TagRevision,
} from "./tag-identity";

export const FIRST_RECEIPT = "forge-first-release:v1";
const decision = z.strictObject({
  at: z.number(),
  epoch: z.string().nullable(),
  pending: z.boolean().optional(),
  skip: z.enum(["first_day", "ambiguous_copy"]).nullable(),
  scope: z.string().nullable(),
  message: z.string().nullable(),
  fields: z.record(z.string(), z.string()),
});

// The exact dismissal of a possible late replay is not a new original. Only
// independent first-day receipts participate in future cross-hook comparisons.
export async function firstRelease(
  tx: Tx,
  repo: TagRepository,
  r: TagRevision,
  at?: number,
  checkpoint?: Awaited<ReturnType<typeof intakeCut>>,
) {
  const rows = await tx
    .select()
    .from(receipts)
    .where(
      and(
        eq(receipts.accountId, repo.accountId),
        eq(receipts.connectionKey, FIRST_RECEIPT),
        eq(receipts.subjectKey, r.base),
      ),
    )
    .for("update");
  const exact = rows.find((row) => row.occurrenceId === r.key);
  const old = exact && decision.parse(exact.actionResult);
  if (!old && at === undefined) return;
  const cut = checkpoint ?? (await intakeCut(tx, tagRepoKey(repo), unboundTagKey(repo)));
  type Decision = z.infer<typeof decision>;
  function classify(d: Decision, freshEntry: boolean) {
    if (!d.pending || !cut) return;
    const start = d.at - 86400000;
    // Compare each earlier authenticated entry to its own source and gap
    // boundary. A pending receipt only awaits proof of listener overlap.
    if (
      freshEntry &&
      (!d.epoch || cut.entryBounds.some((bound) => bound > start && bound <= d.at))
    ) {
      d.pending = false;
      d.skip = "first_day";
    } else if (freshEntry && cut.entryBounds.some((bound) => bound > d.at)) {
      d.pending = false;
      d.skip = "ambiguous_copy";
    } else if (cut.serviceSince <= start) {
      d.pending = false;
    } else if (cut.serviceSince > d.at || cut.since > d.at || cut.epoch !== d.epoch) {
      d.pending = false;
      d.skip = "ambiguous_copy";
    } else if (cut.possibleServiceSince > start) {
      d.pending = false;
      d.skip = "first_day";
    }
  }
  const actionResult =
    old ??
    decision.parse({
      at,
      epoch: cut?.entryEpoch ?? null,
      skip: null,
      pending: true,
      scope: r.scope,
      message: r.message,
      fields: r.fields,
    });
  const earlier = at !== undefined && at < actionResult.at;
  if (earlier) {
    actionResult.at = at;
    actionResult.epoch = cut?.entryEpoch ?? null;
    // A faster retry can prove an exact refusal, not that the earlier
    // entry also occurred on the first day. Recompute only its comparison.
    if (actionResult.skip) actionResult.skip = "ambiguous_copy";
    actionResult.pending = true;
  }
  if (!actionResult.epoch) {
    actionResult.skip = "first_day";
    actionResult.pending = false;
  }
  classify(actionResult, !old || earlier);
  // A positive exact lookup can precede an earlier entry on a slower hook.
  // Re-evaluate the entire comparison set after the admission barrier.
  let waiting = false;
  for (const row of rows) {
    if (row === exact) continue;
    const other = decision.parse(row.actionResult);
    const possible = guardedReplay(other, actionResult);
    const reverse = actionResult.at <= other.at && guardedReplay(actionResult, other);
    if (!possible && !reverse) continue;
    classify(other, false);
    if (possible && other.pending) waiting = true;
    if (possible && other.skip === "first_day" && !actionResult.skip && !actionResult.pending)
      actionResult.skip = "ambiguous_copy";
    // Tighten an already admitted later copy even if it has no worker.
    if (actionResult.skip === "first_day" && !other.skip && !other.pending && reverse)
      other.skip = "ambiguous_copy";
    if (!isDeepStrictEqual(other, row.actionResult))
      await tx.update(receipts).set({ actionResult: other }).where(eq(receipts.id, row.id));
  }
  if (exact) {
    if (!isDeepStrictEqual(exact.actionResult, actionResult))
      await tx.update(receipts).set({ actionResult }).where(eq(receipts.id, exact.id));
  } else
    await tx.insert(receipts).values({
      accountId: repo.accountId,
      provider: repo.provider,
      connectionKey: FIRST_RECEIPT,
      subjectKey: r.base,
      occurrenceId: r.key,
      payloadHash: digest([r.key]),
      actionResult,
    });
  return waiting && !actionResult.skip ? { ...actionResult, pending: true } : actionResult;
}

export async function mergeDirectRelease(
  tx: Tx,
  input: RemoteHookRetryEnvelope,
  original?: RemoteHookRetryEnvelope | null,
) {
  const { target: t, source: s } = input;
  if (input.event !== (t.provider === "github" ? "release" : "Release Hook") || s.kind !== "direct")
    return;
  if (
    original &&
    (original.source.kind !== "direct" ||
      original.source.installedGeneration !== s.installedGeneration ||
      original.source.hookId !== s.hookId ||
      original.target.accountId !== t.accountId ||
      tagRepoKey(original.target) !== tagRepoKey(t))
  )
    return;
  const p = releasePayload(t.provider, input.payload, {
    id: t.forgeRepoId,
    host: new URL(t.origin).host,
    url: t.repoUrl,
    fullPath: new URL(t.repoUrl).pathname.slice(1),
  });
  if (p && !p.headSha)
    await firstRelease(
      tx,
      t,
      tagRevision(t, p, input.payload, input),
      Math.min(Date.parse(input.receivedAt), Date.parse(original?.receivedAt ?? input.receivedAt)),
    );
}

const binding = z.strictObject({ accountId: z.string().min(1), integrationId: z.string().min(1) });
const original = z.union([
  z.strictObject({
    version: z.literal(1),
    terminal: z.literal(true),
    originalBinding: binding,
    receivedAt: z.iso.datetime(),
  }),
  remoteHookInstallationEnvelopeSchema.extend({ originalBinding: binding }),
]);
interface Parent {
  scope: string;
  installationId: string | null;
  deliveryId: string;
  event: string;
  bodySha256: string;
  installationFanout: JsonValue;
}

/** @public Called by the parent owner after locking the original installation binding. */
export async function recordNativeReleaseReceipt(
  tx: Tx,
  parent: Parent,
  verified: VerifiedGithubAppInstallationDelivery,
) {
  if (
    parent.scope !== "installation" ||
    parent.installationId !== verified.installationId ||
    parent.deliveryId !== verified.deliveryId ||
    parent.event !== verified.event ||
    parent.bodySha256 !== verified.bodySha256
  )
    throw new WebhookDeliveryConflictError();
  const { deliveryId, ...envelope } = verified;
  const incoming = remoteHookInstallationEnvelopeSchema.parse(envelope);
  const stored = original.safeParse(parent.installationFanout).data;
  if (
    !stored ||
    !deliveryId ||
    incoming.event !== "release" ||
    id(object(incoming.payload.installation).id) !== incoming.installationId
  )
    return;
  if (
    "installationId" in stored &&
    (stored.installationId !== incoming.installationId ||
      stored.event !== incoming.event ||
      stored.bodySha256 !== incoming.bodySha256)
  )
    throw new WebhookDeliveryConflictError();
  const { accountId, integrationId } = stored.originalBinding;
  const owner = await lockAccountDeletionAuthority(tx, accountId, "update");
  if (owner.deletionStartedAt) return;
  await lockRemoteCoverage(tx, accountId);
  const [integration] = await tx
    .select()
    .from(accountIntegrations)
    .where(
      and(
        eq(accountIntegrations.id, integrationId),
        eq(accountIntegrations.accountId, accountId),
        githubAppCoverageEligibleSql(),
        isNull(accountIntegrations.teardownPendingAt),
        eq(accountIntegrations.externalId, incoming.installationId),
      ),
    )
    .for("update");
  const repo = authenticatedWebhookRepository("github", incoming.payload);
  if (!integration || !repo) return;
  const t = { accountId, provider: "github" as const, origin: repo.origin, forgeRepoId: repo.id };
  const p = releasePayload("github", incoming.payload, {
    host: new URL(repo.origin).host,
    id: repo.id,
    url: repo.origin,
    fullPath: "_",
  });
  if (p)
    await firstRelease(
      tx,
      t,
      tagRevision(t, p, incoming.payload),
      Math.min(Date.parse(stored.receivedAt), Date.parse(incoming.receivedAt)),
    );
}
