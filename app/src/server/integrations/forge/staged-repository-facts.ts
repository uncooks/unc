import { and, eq, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  hardDeletionRequests as requests,
  integrationInbox as inbox,
  projectGitRemotes as remotes,
  projects,
  tasks,
} from "@/server/db/schema";
import { assertAccountDeletionAuthorityHeld } from "@/server/db/account-deletion-authority";
import {
  assertRemoteCoverageHeld,
  lockRemoteCoverage,
  type RemoteRef,
} from "@/server/git/remote-connection";
import { matchesClone, digest } from "@/server/git/legacy-authority";
import { repositoryCoordinates } from "@/server/git/repo-url";
import {
  remoteHookTargetSchema,
  type RemoteHookRetryEnvelope,
  type RemoteHookTarget,
} from "@/server/git/remote-hook-contracts";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { canonicalJson } from "@/server/task-state/effective-launch";
import type { Tx } from "@/server/task-state/tx";
import { lockForgeRemoteTargets, readForgeRemote } from "./remote-authority";
import { forgePayloadSchema } from "./contracts";
import type { NormalizedOccurrence } from "../routing/registry";
import { FORGE_STAGED_FACT_CONNECTION_KEY } from "./staged-fact-namespace";

const provenance = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("direct"),
    hookId: z.string().min(1),
    installedGeneration: z.uuid(),
  }),
  z.strictObject({
    kind: z.literal("installation"),
    installationId: z.string().min(1),
    integrationId: z.string().min(1),
  }),
]);

const frozenSchema = z.strictObject({
  version: z.literal(1),
  target: remoteHookTargetSchema,
  source: provenance,
  occurrence: z.string().min(1),
  /** Shared repository occurrence, without the attachment or the credential key. */
  semanticKey: z.string().length(64),
  completion: z
    .strictObject({
      kind: z.enum(["handed_off", "deletion_cancelled"]),
      retainThroughMs: z.number().int().nonnegative(),
    })
    .nullable(),
});

const retainedMs = 24 * 60 * 60_000;
type FrozenFact = z.infer<typeof frozenSchema>;
type FactOccurrence = Pick<
  NormalizedOccurrence,
  "accountId" | "provider" | "occurrenceId" | "eventClass" | "envelope" | "payload" | "receivedAt"
>;

interface RepositoryFactInput {
  target: RemoteHookTarget;
  source: RemoteHookRetryEnvelope["source"];
  occurrence: FactOccurrence;
  signedGitlabId?: string;
}

function ownership(ref: RemoteRef) {
  return and(
    eq(inbox.accountId, ref.accountId),
    eq(inbox.connectionKey, FORGE_STAGED_FACT_CONNECTION_KEY),
    sql`${inbox.accessTarget}->>'kind' = ${FORGE_STAGED_FACT_CONNECTION_KEY}`,
    sql`${inbox.accessTarget}#>>'{frozen,target,projectId}' = ${ref.projectId}`,
    sql`${inbox.accessTarget}#>>'{frozen,target,remoteId}' = ${ref.remoteId}`,
  );
}

// Unknown or malformed completion is not proof of settlement.
function pending() {
  return sql`( (${inbox.accessTarget}#>>'{frozen,completion,kind}') IS NULL
    OR (${inbox.accessTarget}#>>'{frozen,completion,kind}') NOT IN ('handed_off', 'deletion_cancelled') )`;
}

function payloadForFact(occurrence: FactOccurrence) {
  const payload = forgePayloadSchema.parse(occurrence.payload);
  if (
    occurrence.eventClass !== "provider_state_fact" ||
    !occurrence.envelope.actor.machine ||
    !["state", "pr", "push", "ci", "tag"].includes(payload.kind)
  )
    throw new Error("Non-fact occurrence cannot enter staged Forge state");
  return payload;
}

async function liveTarget(tx: Tx, target: RemoteHookTarget) {
  const row = await readForgeRemote(tx, target);
  return (
    !!row &&
    row.provider === target.provider &&
    row.origin === target.origin &&
    row.repoUrl === target.repoUrl &&
    row.forgeRepoId === target.forgeRepoId
  );
}

/** Transport owns authentication, the full account prefix and the exact attachment lock. */
export async function stageForgeRepositoryFact(
  tx: Tx,
  { target, source, occurrence, signedGitlabId }: RepositoryFactInput,
): Promise<"admitted" | "duplicate"> {
  assertRemoteCoverageHeld(tx, target.accountId);
  if (!(await liveTarget(tx, target))) throw new Error("Staged Forge fact target changed");
  const payload = payloadForFact(occurrence);
  if (
    occurrence.accountId !== target.accountId ||
    occurrence.provider !== target.provider ||
    occurrence.envelope.provider !== target.provider ||
    payload.repository.host !== new URL(target.origin).host ||
    payload.repository.id !== target.forgeRepoId ||
    !matchesClone(repositoryCoordinates(target.repoUrl), payload.repository.url, target.provider)
  )
    throw new Error("Staged Forge fact repository mismatch");

  const semanticKeyFor = (key: string) =>
    digest([target.accountId, target.provider, target.origin, target.forgeRepoId, key]);
  const rowKey = (semanticKey: string) => digest([target.projectId, target.remoteId, semanticKey]);
  const contentHash = (key: string) => digest([key, canonicalJson(payload)]);
  let key = occurrence.occurrenceId;
  if (payload.kind === "tag") {
    if (payload.providerTime) {
      // A retained SHA-only key proves replay only when its body also proves the revision.
      const [legacy] = await tx
        .select({ hash: inbox.payloadHash })
        .from(inbox)
        .where(
          and(
            ownership(target),
            eq(inbox.provider, target.provider),
            eq(inbox.occurrenceId, rowKey(semanticKeyFor(key))),
          ),
        );
      if (legacy?.hash === contentHash(key)) return "duplicate";
      key = JSON.stringify([key, "push", payload.providerTime]);
    } else if (target.provider === "gitlab" && source.kind === "direct" && signedGitlabId) {
      // Message identity is local to this signed hook, not a cross-hook push ID.
      key = JSON.stringify([key, "gitlab-message", source.installedGeneration, signedGitlabId]);
    }
  }
  const frozen = frozenSchema.parse({
    version: 1,
    target,
    source:
      source.kind === "direct"
        ? {
            kind: source.kind,
            hookId: source.hookId,
            installedGeneration: source.installedGeneration,
          }
        : {
            kind: source.kind,
            installationId: source.installationId,
            integrationId: source.integrationId,
          },
    occurrence: key,
    semanticKey: semanticKeyFor(key),
    completion: null,
  });
  const occurrenceId = rowKey(frozen.semanticKey);
  const payloadHash = contentHash(key);
  const [inserted] = await tx
    .insert(inbox)
    .values({
      accountId: target.accountId,
      provider: target.provider,
      connectionKey: FORGE_STAGED_FACT_CONNECTION_KEY,
      occurrenceId,
      payloadHash,
      eventClass: "provider_state_fact",
      eventType: occurrence.envelope.type,
      actor: occurrence.envelope.actor,
      envelope: occurrence.envelope,
      payload,
      receivedAt: occurrence.receivedAt,
      accessTarget: { kind: FORGE_STAGED_FACT_CONNECTION_KEY, frozen },
    })
    .onConflictDoNothing({
      target: [inbox.accountId, inbox.provider, inbox.connectionKey, inbox.occurrenceId],
    })
    .returning();
  if (inserted) return "admitted";
  const [row] = await tx
    .select({ payloadHash: inbox.payloadHash })
    .from(inbox)
    .where(
      and(
        ownership(target),
        eq(inbox.provider, target.provider),
        eq(inbox.occurrenceId, occurrenceId),
      ),
    );
  if (row?.payloadHash !== payloadHash) throw new Error("Staged Forge fact identity conflict");
  return "duplicate";
}

async function completion(tx: Tx, kind: NonNullable<FrozenFact["completion"]>["kind"]) {
  return { kind, retainThroughMs: (await dueWorkTime(tx)).getTime() + retainedMs };
}

/** @public Staged receiver integration; never used by the scalar state worker. */
export async function hasPendingForgeRepositoryFacts(tx: Tx, ref: RemoteRef): Promise<boolean> {
  const [row] = await tx
    .select({ id: inbox.id })
    .from(inbox)
    .where(and(ownership(ref), pending()))
    .limit(1);
  return !!row;
}

/** Lock the intended task and validate its pin before applying a fact. */
async function stagedForgeFactMatchesTaskPin(
  tx: Tx,
  target: RemoteHookTarget,
  taskId: string,
): Promise<boolean> {
  assertRemoteCoverageHeld(tx, target.accountId);
  const [task] = await tx
    .select({ deliveryCode: tasks.deliveryCode, codeTarget: tasks.codeTarget })
    .from(tasks)
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.projectId, target.projectId),
        eq(tasks.remoteId, target.remoteId),
      ),
    )
    .for(TASK_ROW_LOCK);
  if (!task || (task.deliveryCode !== "required" && !task.codeTarget)) return false;
  const repo = task.codeTarget?.repository;
  try {
    if (
      repo &&
      (repo.provider !== target.provider ||
        repo.forgeRepoId !== target.forgeRepoId ||
        !matchesClone(repositoryCoordinates(target.repoUrl), repo.repoUrl, target.provider))
    )
      return false;
  } catch {
    return false;
  }
  return liveTarget(tx, target);
}

/** @public Unmounted DB-only handoff. Applying downstream state and settling the fact share a commit. */
export async function handoffStagedForgeRepositoryFact(
  tx: Tx,
  ref: RemoteRef,
  factId: string,
  apply: (fact: {
    tx: Tx;
    id: string;
    frozen: FrozenFact;
    payload: z.infer<typeof forgePayloadSchema>;
  }) => Promise<void>,
  options: { taskId?: string } = {},
): Promise<boolean> {
  await lockRemoteCoverage(tx, ref.accountId);
  await lockForgeRemoteTargets(tx, [ref]);
  const select = () =>
    tx
      .select()
      .from(inbox)
      .where(and(ownership(ref), pending(), eq(inbox.id, factId)));
  // Repository-only sinks do not touch task state. Task-backed sinks take the
  // task lock before the inbox lock, so their effect and settlement are atomic.
  if (options.taskId) {
    const [candidate] = await select();
    if (
      !candidate ||
      !(await stagedForgeFactMatchesTaskPin(
        tx,
        frozenSchema.parse(candidate.accessTarget.frozen).target,
        options.taskId,
      ))
    )
      return false;
  }
  const [row] = await select().for("update");
  if (!row) return false;
  const frozen = frozenSchema.parse(row.accessTarget.frozen);
  if (frozen.completion || !(await liveTarget(tx, frozen.target))) return false;
  await apply({ tx, id: row.id, frozen, payload: forgePayloadSchema.parse(row.payload) });
  await tx
    .update(inbox)
    .set({
      accessTarget: {
        ...row.accessTarget,
        frozen: { ...frozen, completion: await completion(tx, "handed_off") },
      },
    })
    .where(eq(inbox.id, row.id));
  return true;
}

/** @public Staged hard-delete dependency. A matching request and live deletion clock own cancellation. */
export async function cancelStagedForgeRepositoryFactsForDeletion(
  tx: Tx,
  ref: RemoteRef & { requestId: string },
): Promise<void> {
  await lockRemoteCoverage(tx, ref.accountId, { deletionOwned: true });
  const account = await assertAccountDeletionAuthorityHeld(tx, ref.accountId);
  const [project] = await tx
    .select({ deleting: projects.canvasDeletionStartedAt })
    .from(projects)
    .where(and(eq(projects.accountId, ref.accountId), eq(projects.id, ref.projectId)))
    .for("update");
  const [remote] = await tx
    .select({ id: remotes.id })
    .from(remotes)
    .where(
      and(
        eq(remotes.accountId, ref.accountId),
        eq(remotes.projectId, ref.projectId),
        eq(remotes.id, ref.remoteId),
      ),
    )
    .for("update");
  const [request] = await tx
    .select({ id: requests.id })
    .from(requests)
    .where(
      and(
        eq(requests.id, ref.requestId),
        eq(requests.accountId, ref.accountId),
        or(
          and(
            eq(requests.kind, "project"),
            eq(requests.projectId, ref.projectId),
            sql`${!!project?.deleting}::boolean`,
          ),
          and(
            eq(requests.kind, "account"),
            isNull(requests.projectId),
            sql`${account.deletionStartedAt !== null}::boolean`,
          ),
        ),
      ),
    )
    .for("no key update");
  if (!remote || !request)
    throw new Error("Staged Forge fact cancellation has no deletion authority");
  const terminal = await completion(tx, "deletion_cancelled");
  await tx
    .update(inbox)
    .set({
      accessTarget: sql`jsonb_set(${inbox.accessTarget}, '{frozen,completion}', ${JSON.stringify(terminal)}::jsonb)`,
    })
    .where(and(ownership(ref), pending()));
}
