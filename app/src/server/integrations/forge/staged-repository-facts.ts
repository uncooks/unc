import { ciHintSchema, pipelineKindSchema, proofOwners, livePhaseSql } from "./ci-gitlab";
import { recoverRow, restarting } from "@/server/git/forge-recovery";
import { tagAccess, tagStageSchema, tagStages, type TagStage } from "./tag-stage";
import { CHANGE, lockTagRepository, atBirth } from "./tag-owner";
import { isDeepStrictEqual } from "node:util";
import { lockPinnedCiProjection } from "./ci-handoff";
import type { AppDb } from "@/server/db/client";

import { mergeCiHeadDemand } from "./ci-demand";
import {
  ciReaderAuthority,
  lockedCiOwners,
  readerlessCiAuthority,
  type PinnedOwner,
} from "./ci-pinned-owners";
import { requestsFor } from "./request-fence";
import { requestSchema } from "./request-schema";
import { armRequest } from "./request-work";
import { updateWebhookArtifactInTransaction } from "./artifact-state";
import { withoutProbeLimit } from "@/server/engine/mergeability-state";
import { and, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  forgeCiHeadStates as heads,
  hardDeletionRequests as requests,
  integrationInbox as inbox,
  projectGitRemotes as remotes,
  projects,
  tasks,
} from "@/server/db/schema";
import { assertAccountDeletionAuthorityHeld } from "@/server/db/account-deletion-authority";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import {
  lockProjectCoverage,
  assertProjectCoverage,
  lockLiveRemoteCoverage,
  lockRemoteCoverage,
  type RemoteRef,
} from "@/server/git/remote-connection";
import { matchesClone, digest } from "@/server/git/legacy-authority";
import { effectiveGitRepoUrl, repositoryCoordinates } from "@/server/git/repo-url";
import {
  remoteHookTargetSchema,
  type RemoteHookRetryEnvelope,
  type RemoteHookTarget,
} from "@/server/git/remote-hook-contracts";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { canonicalJson } from "@/server/task-state/effective-launch";
import type { Tx } from "@/server/task-state/tx";
import { lockForgeRemoteTargets, readForgeRemote } from "./remote-authority";
import { forgePayloadSchema, type ForgeCoreStatePayload } from "./contracts";
import type { NormalizedOccurrence } from "../routing/registry";
import {
  FORGE_STAGED_FACT_CONNECTION_KEY,
  FORGE_STAGED_FACT_RETAINED_MS,
} from "./staged-fact-namespace";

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

const gitlabMrSchema = z.strictObject({
  requestId: z.string(),
  targetProjectId: z.string(),
  pipeline: z.boolean(),
});
type GitlabMr = z.infer<typeof gitlabMrSchema>;

const frozenSchema = z.strictObject({
  version: z.literal(1),
  target: remoteHookTargetSchema,
  source: provenance,
  occurrence: z.string().min(1),
  /** Shared repository occurrence, without the attachment or the credential key. */
  semanticKey: z.string().length(64),
  machine: z
    .strictObject({
      state: z.enum(["reserved", "admitted", "discarded"]),
      copies: z.array(z.uuid()),
      terminalPipelineId: z.string().optional(),
      ciHint: ciHintSchema.optional(),
      // A source flag alone carries no target identity.
      terminalMrPipeline: z.literal(true).optional(),
      gitlabMr: gitlabMrSchema.optional(),
      pipelineKind: pipelineKindSchema.optional(),
      recipients: z.array(
        z.strictObject({
          taskId: z.string(),
          sha: z.string(),
          pushId: z.string().nullable(),
          requests: z.array(requestSchema),
          ciArtifacts: z
            .array(
              z.strictObject({ artifactId: z.string(), number: z.number(), requestId: z.string() }),
            )
            .optional(),
          pipelineBinding: z
            .strictObject({
              id: z.string(),
              mr: z.number(),
              requestId: z.string(),
            })
            .optional(),
        }),
      ),
    })
    .optional(),
  completion: z
    .strictObject({
      kind: z.enum(["handed_off", "deletion_cancelled"]),
      retainThroughMs: z.number().int().nonnegative(),
    })
    .nullable(),
});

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
  reservation?: {
    pipelineId?: string;
    gitlabMr?: GitlabMr;
    pipelineKind?: z.infer<typeof pipelineKindSchema>;
  } & ({ binding: string; phase: "reserve" | "consume" } | { phase: "admit" });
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
  return sql`(${inbox.accessTarget}#>>'{frozen,machine,state}') is distinct from 'discarded' and ( (${inbox.accessTarget}#>>'{frozen,completion,kind}') IS NULL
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
    effectiveGitRepoUrl(row.repoUrl) === target.repoUrl &&
    row.forgeRepoId === target.forgeRepoId
  );
}

/** Transport owns authentication, the source coverage prefix and the exact attachment lock. */
export async function stageForgeRepositoryFact(
  tx: Tx,
  { target, source, occurrence, signedGitlabId, reservation }: RepositoryFactInput,
): Promise<"admitted" | "duplicate"> {
  assertProjectCoverage(tx, target.accountId, target.projectId);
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
    if (reservation?.phase === "reserve") return "duplicate";
    if (payload.providerTime) {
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
  const machine = payload.kind === "state" ? reservation : undefined;
  const terminalPipelineId =
    machine && payload.kind === "state" && payload.ci?.terminal ? machine.pipelineId : undefined;
  /** Join the row another copy of this fact stored, under its lock. Null when there is none. */
  const joinExisting = async (
    copy: NonNullable<typeof machine>,
  ): Promise<"admitted" | "duplicate" | null> => {
    const { phase } = copy;
    const [existing] = await tx
      .select()
      .from(inbox)
      .where(
        and(
          ownership(target),
          eq(inbox.provider, target.provider),
          eq(inbox.occurrenceId, occurrenceId),
        ),
      )
      .for("update", restarting() ? { noWait: true } : {});
    if (!existing) return null;
    const first = frozenSchema.parse(existing.accessTarget.frozen);
    const m = first.machine;
    if (
      existing.payloadHash !== payloadHash ||
      !m ||
      (phase === "consume" && !m.copies.includes(copy.binding) && m.state !== "admitted")
    )
      throw Error("Unproved machine occurrence");
    if (m.state === "admitted" || first.completion) return "duplicate";
    if (m.gitlabMr && !isDeepStrictEqual(m.gitlabMr, copy.gitlabMr))
      throw Error("Signed MR evidence changed");
    if (m.terminalPipelineId && m.terminalPipelineId !== terminalPipelineId)
      throw Error("Signed pipeline changed");
    m.terminalPipelineId = terminalPipelineId;
    m.pipelineKind ??= copy.pipelineKind;
    if (phase !== "reserve") {
      m.state = "admitted";
    } else {
      m.state = "reserved";
      if (!m.copies.includes(copy.binding)) m.copies.push(copy.binding);
    }
    await tx
      .update(inbox)
      .set({ accessTarget: { ...existing.accessTarget, frozen: first } })
      .where(eq(inbox.id, existing.id));
    return phase !== "reserve" ? "admitted" : "duplicate";
  };
  if (machine && payload.kind === "state") {
    const joined = await joinExisting(machine);
    if (joined) return joined;
    const { phase } = machine;
    if (phase === "consume") throw Error("Machine reservation missing");
    frozen.machine = {
      terminalPipelineId,
      state: phase === "admit" ? "admitted" : "reserved",
      copies: phase === "admit" ? [] : [machine.binding],
      gitlabMr: machine.gitlabMr,
      pipelineKind: machine.pipelineKind,
      recipients: await freezeRecipients(tx, target, payload, machine.pipelineId, machine.gitlabMr),
    };
  }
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
  // A concurrent copy committed first. A machine fact still has to record this copy on it.
  const joined = machine && (await joinExisting(machine));
  if (joined) return joined;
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
  return {
    kind,
    retainThroughMs: (await dueWorkTime(tx)).getTime() + FORGE_STAGED_FACT_RETAINED_MS,
  };
}

/** @public Staged receiver integration; never used by the scalar state worker. */
function destinationTag(ref: RemoteRef) {
  return and(
    tagStages,
    eq(inbox.accountId, ref.accountId),
    sql`${inbox.accessTarget}#>'{frozen,route,routing,destinations}' @> ${JSON.stringify([{ anchor: { projectId: ref.projectId, remoteId: ref.remoteId } }])}::jsonb`,
  );
}
export async function hasPendingForgeRepositoryFacts(tx: Tx, ref: RemoteRef): Promise<boolean> {
  const [row] = await tx
    .select({ id: inbox.id })
    .from(inbox)
    .where(and(or(ownership(ref), destinationTag(ref)), pending()))
    .limit(1);
  return !!row;
}

/** Lock the intended task and validate its pin before applying a fact. */
async function stagedForgeFactMatchesTaskPin(
  tx: Tx,
  target: RemoteHookTarget,
  taskId: string,
): Promise<boolean> {
  assertProjectCoverage(tx, target.accountId, target.projectId);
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

const machineBatchSize = 128;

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
  options: { taskId?: string; machineBatch?: boolean } = {},
): Promise<boolean> {
  await lockProjectCoverage(tx, ref.accountId, [ref.projectId]);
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
  if (
    (frozen.machine && frozen.machine.state !== "admitted") ||
    frozen.completion ||
    !(await liveTarget(tx, frozen.target))
  )
    return false;
  await apply({ tx, id: row.id, frozen, payload: forgePayloadSchema.parse(row.payload) });
  // Commit progress with the corresponding urgent requests. Keep the final
  // batch intact as the completed fact's transactional evidence.
  if (
    options.machineBatch &&
    frozen.machine &&
    frozen.machine.recipients.length > machineBatchSize
  ) {
    frozen.machine.recipients.splice(0, machineBatchSize);
    await tx
      .update(inbox)
      .set({ accessTarget: { ...row.accessTarget, frozen } })
      .where(eq(inbox.id, row.id));
    return true;
  }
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
  ref: RemoteRef & { requestId: string; claimToken?: string },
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
  const affected = await tx
    .select()
    .from(inbox)
    .where(and(tagStages, or(ownership(ref), destinationTag(ref)), pending()))
    .for("update");
  const claim = { ...ref, claimToken: ref.claimToken ?? "" };
  if (affected.length) {
    await liveDeletion(tx, claim, !!account.deletionStartedAt);
    for (const row of affected) {
      const s = tagStageSchema.parse(row.accessTarget.frozen);
      if (s.target.remoteId === ref.remoteId) {
        s.claim = null;
        s.state = "discarded";
      } else excludeProject(s, ref.projectId, ref.remoteId);
      await tx
        .update(inbox)
        .set({ accessTarget: tagAccess(s) })
        .where(eq(inbox.id, row.id));
    }
  }
  const terminal = await completion(tx, "deletion_cancelled");
  await tx
    .update(inbox)
    .set({
      accessTarget: sql`jsonb_set(${inbox.accessTarget}, '{frozen,completion}', ${JSON.stringify(terminal)}::jsonb)`,
    })
    .where(and(ownership(ref), pending()));
  if (affected.length) await liveDeletion(tx, claim, !!account.deletionStartedAt);
}

function matchesGitlabRequest(
  request: { number: number; requestId: string },
  iid: number | undefined,
  proof: GitlabMr | undefined,
  repositoryId: string,
  corroborated: boolean,
) {
  if (iid && iid !== request.number) return false;
  if (proof?.targetProjectId && proof.targetProjectId !== repositoryId) return false;
  if (proof?.requestId && proof.requestId !== request.requestId) return false;
  return (
    corroborated ||
    (iid === request.number &&
      proof?.targetProjectId === repositoryId &&
      proof.requestId === request.requestId)
  );
}

async function freezeRecipients(
  tx: Tx,
  target: RemoteHookTarget,
  payload: ForgeCoreStatePayload,
  pipelineId?: string,
  gitlabMr?: GitlabMr,
) {
  const recipients: NonNullable<FrozenFact["machine"]>["recipients"] = [];
  const ci = payload.ci;
  const identities = new Map<
    string,
    { sha: string; number: number; id?: string; exact: boolean }
  >();
  if (ci && target.provider === "gitlab" && (pipelineId || ci.pipelineSha)) {
    // Pipeline identity spans attachments. Seek proof keys before joining
    // the head and validating the live owners, never the target pin alone.
    const repo = and(
      eq(heads.accountId, target.accountId),
      eq(heads.provider, "gitlab"),
      eq(heads.forgeRepoId, target.forgeRepoId),
      eq(heads.host, new URL(target.origin).host),
    );
    const candidates = ci.pipelineSha
      ? await tx
          .select()
          .from(heads)
          .where(
            and(
              repo,
              sql`${heads.prWitnesses} @> ${JSON.stringify([{ pipelineSha: ci.pipelineSha }])}::jsonb`,
            ),
          )
      : [];
    const witnessed = new Set(candidates.map((h) => h.id));
    if (pipelineId) {
      const proved = await tx
        .select()
        .from(heads)
        .where(
          and(
            repo,
            sql`${heads.id} in (
        select case when id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then id::uuid end from (
        select ref_data#>>'{gitlabCiProof,head}' id from artifacts where type='pr'
          and ref_data#>>'{repository,provider}'='gitlab'
          and ref_data#>>'{repository,host}'=${new URL(target.origin).host}
          and ref_data#>>'{repository,forgeRepoId}'=${target.forgeRepoId}
          and (ref_data#>>'{gitlabCiProof,pipelineId}'=${pipelineId} or ref_data#>>'{gitlabCiProof,clockId}'=${pipelineId})
        union all
        select access_target#>>'{frozen,gitlabCiProof,head}' from integration_inbox where account_id=${target.accountId}
          and provider='gitlab' and connection_key='forge_machine:request:v1' and
          (access_target#>>'{frozen,gitlabCiProof,pipelineId}'=${pipelineId} or access_target#>>'{frozen,gitlabCiProof,clockId}'=${pipelineId})
        ) proofs
      )`,
          ),
        );
      for (const h of proved) if (!witnessed.has(h.id)) candidates.push(h);
    }
    for (const h of candidates) {
      if (ci.pipelineSha)
        for (const w of h.prWitnesses)
          if (w.pipelineSha === ci.pipelineSha)
            identities.set(h.id + ":" + w.prNumber, {
              sha: h.headSha,
              number: w.prNumber,
              exact: false,
            });
      if (pipelineId)
        for (const o of await proofOwners(tx, h, pipelineId)) {
          if (
            o.proof?.status === "displaced" ||
            (o.proof?.pipelineId !== pipelineId && o.proof?.clockId !== pipelineId)
          )
            continue;
          identities.set(h.id + ":" + o.mr + ":" + o.requestId, {
            sha: h.headSha,
            number: o.mr,
            id: o.requestId,
            exact: true,
          });
        }
    }
  }
  const matching = [...identities.values()];
  const known = matching.some((k) => k.exact) ? matching.filter((k) => k.exact) : matching;
  const numbers = new Set(
    payload.cores.flatMap((c) => (c.kind === "pr" ? [c.payload.prNumber] : [])),
  );
  const branches = new Set(
    payload.cores.flatMap((c) => (c.kind === "push" ? [c.payload.branch] : [])),
  );
  // Seed the same three possible owners as requestsFor and pushId.
  // An uncorroborated synthetic GitLab SHA still asks every live MR
  // for verification, even if a different request matches the SHA.
  const mr = Boolean(ci?.mergeRequestIid) || Boolean(ci && gitlabMr);
  const fallback = ci && !mr && target.provider === "gitlab" && !ci.sourceSha && !known.length;
  const byRequest = (sha: SQL, number: SQL, branch: SQL, id: SQL, taskId: SQL) => {
    if (!ci)
      return (
        or(
          numbers.size ? sql`${number} in ${[...numbers]}` : undefined,
          branches.size
            ? sql`(${branch} in ${[...branches]} or exists (
            select 1 from tasks base_owner where base_owner.id=${taskId}
            and base_owner.remote_id=${target.remoteId} and base_owner.base_branch in ${[...branches]}
          ))`
            : undefined,
        ) ?? sql`false`
      );
    if (mr)
      return (
        and(
          ci.mergeRequestIid ? sql`${number}=${ci.mergeRequestIid}` : undefined,
          gitlabMr?.requestId ? sql`${id}=${gitlabMr.requestId}` : undefined,
          ci.sourceSha ? sql`${sha}=${ci.sourceSha}` : undefined,
        ) ?? sql`true`
      );
    if (fallback) return sql`true`;
    return sql`${sha} in ${[ci.headSha ?? null, ...known.map((k) => k.sha)]}`;
  };
  const push = mr
    ? sql`false`
    : ci
      ? sql`lower(g.head_sha)=${ci.headSha ?? null}`
      : branches.size
        ? sql`ag.branch_name in ${[...branches]}`
        : sql`false`;
  const candidates = await tx.execute<{
    id: string;
    base: string | null;
    branch: string | null;
    sha: string;
  }>(sql`
    with evidence as (
      select a.task_id,lower(a.ref_data->>'headSha') sha from artifacts a
      join task_states ts on ts.task_id=a.task_id and ${livePhaseSql}
      where a.project_id=${target.projectId} and a.type='pr' and a.pr_number>0
        and ${byRequest(sql`lower(a.ref_data->>'headSha')`, sql`a.pr_number`, sql`a.ref_data->>'headBranch'`, sql`a.ref_data->>'providerId'`, sql`a.task_id`)}
      union all
      select p.task_id,p.submitted_head_sha from task_results r
      join task_states ts on ts.task_id=r.task_id and ${livePhaseSql}
      join result_attempt_publications p on p.attempt_id=r.current_attempt_id and p.task_id=r.task_id
      where r.state='open' and p.project_id=${target.projectId}
        and ${byRequest(sql`p.submitted_head_sha`, sql`p.provider_pull_request_number`, sql`p.head_branch`, sql`p.provider_pull_request_id`, sql`p.task_id`)}
      union all
      select g.task_id,lower(g.head_sha) from git_push_requests g join agents ag on ag.task_id=g.task_id
      and ag.wire_name='coordinator' and ag.branch_name=g.branch and ag.id=g.coordinator_agent_id
      join task_states ts on ts.task_id=g.task_id and ${livePhaseSql}
      where g.project_id=${target.projectId} and g.state='succeeded' and g.git_provider=${target.provider}
        and g.forge_repo_id=${target.forgeRepoId} and ${push}
    )
    select distinct t.id,t.base_branch as base,ag.branch_name as branch,e.sha
    from evidence e join tasks t on t.id=e.task_id
    left join agents ag on ag.task_id=t.id and ag.wire_name='coordinator'
    where t.project_id=${target.projectId} and t.remote_id=${target.remoteId}
    order by t.id,e.sha`);
  for (const task of candidates.rows) {
    const sha = task.sha;
    if (typeof sha !== "string" || !/^[a-f0-9]{40}$/i.test(sha)) continue;
    // Intake only records evidence, so a busy owner cannot refuse the delivery.
    // recoverMachineFacts proves it again under the owner locks before arming work.
    const { witness: owner } = await lockedCiOwners(
      tx,
      {
        accountId: target.accountId,
        taskId: task.id,
        headSha: sha.toLowerCase(),
        structuralOnly: true,
        excludeClosed: true,
      },
      "status",
    );
    if (!owner || owner.displaced || owner.pin.remoteId !== target.remoteId) continue;
    const corroborated = (r: { number: number; requestId: string }) =>
      !!(
        ci?.terminal &&
        pipelineId &&
        ci.pipelineSha &&
        ci.pipelineSha !== sha &&
        !ci.sourceSha &&
        known.length === 1 &&
        known[0]?.exact &&
        known[0].sha === sha &&
        known[0].number === r.number &&
        known[0].id === r.requestId
      );
    const matchesCi = (r: { number: number; requestId: string }) => {
      if (!ci) return false;
      if (ci.mergeRequestIid || gitlabMr)
        return (
          (!ci.sourceSha || ci.sourceSha === sha) &&
          matchesGitlabRequest(r, ci.mergeRequestIid, gitlabMr, target.forgeRepoId, corroborated(r))
        );
      if (ci.headSha === sha) return true;
      if (known.length)
        return known.some(
          (k) => k.sha === sha && k.number === r.number && (!k.id || k.id === r.requestId),
        );
      // A synthetic SHA can request verification, never a terminal hint by itself.
      return target.provider === "gitlab" && !ci.sourceSha;
    };
    const requests = requestsFor(owner, sha, task.base).filter((r) =>
      ci ? matchesCi(r) : numbers.has(r.number) || branches.has(r.branch) || branches.has(r.base),
    );
    // Preserve CI-only owners even when a missing URL or branch precludes a poll.
    const ciArtifacts = owner.prs.flatMap((a) => {
      if (
        !ci ||
        !a.prNumber ||
        typeof a.refData.providerId !== "string" ||
        requests.some((r) => r.artifactId === a.id)
      )
        return [];
      const witness = { artifactId: a.id, number: a.prNumber, requestId: a.refData.providerId };
      return matchesCi(witness) ? [witness] : [];
    });
    const pushId = (
      ci
        ? !ci.mergeRequestIid && !gitlabMr && ci.headSha === sha
        : task.branch && branches.has(task.branch)
    )
      ? owner.pushId
      : null;
    // Synthetic merge commits identify a source head only through an exact
    // provider pipeline and MR witness present at first bind.
    const bound = [...requests, ...ciArtifacts].find(corroborated);
    if (requests.length || ciArtifacts.length || pushId)
      recipients.push({
        taskId: task.id,
        sha,
        pushId,
        requests,
        ...(ciArtifacts.length && { ciArtifacts }),
        ...(bound &&
          pipelineId && {
            pipelineBinding: { id: pipelineId, mr: bound.number, requestId: bound.requestId },
          }),
      });
    if (recipients.length > machineBatchSize && !branches.size)
      throw Error("Machine fact fanout limit");
  }
  return recipients;
}

type MachineFact = NonNullable<FrozenFact["machine"]>;

/**
 * Demand for a branch commit no live task owns, read for the create loops of
 * the fact's own attachment. A merge request pipeline or a tag has no branch.
 */
async function loopDemand(
  tx: Tx,
  ref: RemoteHookTarget,
  m: MachineFact,
  payload: z.infer<typeof forgePayloadSchema>,
) {
  const ci = payload.kind === "state" ? payload.ci : undefined;
  if (!ci?.headSha || m.pipelineKind === "tag" || m.gitlabMr || ci.mergeRequestIid) return null;
  // A later batch of the same fact settles it. Only that one adds demand.
  if (m.recipients.length > machineBatchSize) return null;
  const head = {
    accountId: ref.accountId,
    provider: ref.provider,
    host: new URL(ref.origin).host,
    forgeRepoId: ref.forgeRepoId,
    headSha: ci.headSha.toLowerCase(),
  };
  const { loopWitnesses, loopReaders } = await lockedCiOwners(
    tx,
    { ...head, projectIds: [ref.projectId] },
    "retain",
  );
  const witness = loopWitnesses.find((w) => w.remoteId === ref.remoteId);
  if (!witness) return null;
  const reader = loopReaders.find((r) => r.pin.remoteId === ref.remoteId);
  return {
    head,
    merge: (signedFact: MachineFact | undefined) =>
      mergeCiHeadDemand(tx, {
        authority: reader
          ? ciReaderAuthority(reader.pin)
          : readerlessCiAuthority(ref.accountId, witness),
        readerless: !reader,
        projectIds: [ref.projectId],
        sha: head.headSha,
        branch: ci.branch,
        ...(ci.terminal && {
          terminal: true,
          signedFact,
          terminalPipelineId: m.terminalPipelineId,
        }),
        observation: true,
        settled: true,
      }),
  };
}

export async function recoverMachineFacts(db: AppDb, id?: string) {
  const rows = await db
    .select({ id: inbox.id, access: inbox.accessTarget })
    .from(inbox)
    .where(
      and(
        eq(inbox.connectionKey, FORGE_STAGED_FACT_CONNECTION_KEY),
        pending(),
        id !== undefined ? eq(inbox.id, id) : undefined,
        sql`${inbox.accessTarget}#>'{frozen,machine}' is not null`,
      ),
    )
    .orderBy(inbox.id);
  for (const row of rows)
    await recoverRow(db, async (tx) => {
      const ref = frozenSchema.parse(row.access.frozen).target;
      if (!(await lockLiveRemoteCoverage(tx, ref.accountId, ref.projectId))) return;
      try {
        await lockForgeRemoteTargets(tx, [ref]);
      } catch (error) {
        // Project deletion fences the target before it cancels the frozen fact.
        if (error instanceof CoverageChangedError) return;
        throw error;
      }
      const [current] = await tx
        .select()
        .from(inbox)
        .where(and(eq(inbox.id, row.id), pending()))
        .for("update", { noWait: true });
      if (!current) return;
      const frozen = frozenSchema.parse(current.accessTarget.frozen);
      const m = frozen.machine;
      if (m?.state === "reserved") {
        const copies = JSON.stringify(m.copies);
        const { rows } = await tx.execute(sql`select 1 from webhook_deliveries d
        where d.status <> 'done' and d.retry_gave_up_at is null and
          d.scope='remote' and d.remote_id=${ref.remoteId} and (d.retry_repo_snapshot#>>'{forgeRouting,machine,binding}') =any(array(select jsonb_array_elements_text(${copies}::jsonb))) limit 1`);
        if (!rows.length) {
          m.state = "discarded";
          await tx
            .update(inbox)
            .set({ accessTarget: { ...current.accessTarget, frozen } })
            .where(eq(inbox.id, row.id));
        }
        return;
      }
      if (m?.state !== "admitted") return;
      // Resolve the entire frozen batch before any enqueue. Reader loss does
      // not revoke ownership; keep the admitted fact for a later scan.
      const ready: { r: (typeof m.recipients)[number]; owner: PinnedOwner }[] = [];
      for (const r of m.recipients.slice(0, machineBatchSize)) {
        const {
          owners: [owner],
          liveWitness,
          deferred,
        } = await lockedCiOwners(tx, {
          accountId: ref.accountId,
          taskId: r.taskId,
          headSha: r.sha,
          excludeClosed: true,
        });
        if (!owner && (liveWitness || deferred.length)) {
          const [same] = await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(eq(tasks.id, r.taskId), eq(tasks.remoteId, ref.remoteId)));
          if (same) return;
        }
        if (owner?.pin.remoteId === ref.remoteId && !owner.displaced) ready.push({ r, owner });
      }
      const loops = await loopDemand(tx, ref, m, forgePayloadSchema.parse(current.payload));
      const shas = new Set(ready.map(({ r }) => r.sha));
      if (loops) shas.add(loops.head.headSha);
      const publish = await lockPinnedCiProjection(
        tx,
        [...shas].map((headSha) => ({
          accountId: ref.accountId,
          provider: ref.provider,
          host: new URL(ref.origin).host,
          forgeRepoId: ref.forgeRepoId,
          headSha,
        })),
      );
      await handoffStagedForgeRepositoryFact(
        tx,
        ref,
        row.id,
        async ({ payload, frozen: handed }) => {
          const ci = payload.kind === "state" && ref.provider === "gitlab" ? payload.ci : undefined;
          const pushed = new Set(
            payload.kind === "state"
              ? payload.cores.flatMap((c) => (c.kind === "push" ? [c.payload.branch] : []))
              : [],
          );
          for (const { r, owner } of ready) {
            let live =
              !ci?.mergeRequestIid && !m.gitlabMr && !!r.pushId && r.pushId === owner.pushId;
            let exactMr: string | undefined;
            let witnessedMr: typeof r.pipelineBinding;
            const binding = r.pipelineBinding;
            const corroborated = (request: { number: number; requestId: string }) =>
              !!(
                binding &&
                ci?.pipelineSha &&
                ci.pipelineSha !== r.sha &&
                !ci.sourceSha &&
                binding.id === m.terminalPipelineId &&
                binding.mr === request.number &&
                binding.requestId === request.requestId
              );
            const matches = (request: { number: number; requestId: string }) =>
              !(ci?.mergeRequestIid ?? m.gitlabMr) ||
              matchesGitlabRequest(
                request,
                ci?.mergeRequestIid,
                m.gitlabMr,
                ref.forgeRepoId,
                corroborated(request),
              );
            for (const poll of r.requests) {
              if (!matches(poll)) continue;
              await armRequest(tx, poll, true);
              const artifact =
                pushed.has(poll.base) && owner.prs.find((a) => a.id === poll.artifactId);
              if (artifact)
                await updateWebhookArtifactInTransaction(
                  tx,
                  artifact,
                  `target-push:${row.id}`,
                  withoutProbeLimit,
                );
            }
            // lockedCiOwners already proves repository and head. Recheck only
            // the frozen artifact or linked designation, not polling's target base.
            for (const request of [...r.requests, ...(r.ciArtifacts ?? [])]) {
              const d = owner.attempt?.designation;
              const current =
                request.artifactId !== null
                  ? owner.prs.some(
                      (a) =>
                        a.id === request.artifactId &&
                        a.prNumber === request.number &&
                        a.refData.providerId === request.requestId,
                    )
                  : owner.linked &&
                    d &&
                    "designationId" in request &&
                    d.id === request.designationId &&
                    d.providerPullRequestNumber === request.number &&
                    d.providerPullRequestId === request.requestId;
              if (!current || !matches(request)) continue;
              live = true;
              if (ci?.mergeRequestIid === request.number) exactMr = request.requestId;
              if (corroborated(request)) witnessedMr = binding;
            }
            const terminal =
              ci?.terminal &&
              (witnessedMr !== undefined ||
                (ci.headSha === r.sha && (!ci.mergeRequestIid || exactMr)));
            if (live)
              await mergeCiHeadDemand(tx, {
                authority: ciReaderAuthority(owner.pin),
                projectIds: [ref.projectId],
                sha: r.sha,
                prNumber: witnessedMr?.mr ?? (exactMr ? ci?.mergeRequestIid : undefined),
                signedRequestId: witnessedMr?.requestId ?? exactMr,
                ...(terminal && {
                  terminal: true,
                  signedFact: handed.machine,
                  terminalPipelineId: m.terminalPipelineId,
                  terminalMrPipeline: !!witnessedMr || (!!exactMr && m.gitlabMr?.pipeline),
                }),
                observation: true,
                settled: true,
              });
          }
          await loops?.merge(handed.machine);
        },
        { machineBatch: true },
      );
      await publish();
    });
}

interface TagDeletionClaim {
  requestId: string;
  accountId: string;
  projectId: string;
  claimToken: string;
}
async function liveDeletion(tx: Tx, input: TagDeletionClaim, account = false) {
  const [row] = await tx
    .select()
    .from(requests)
    .where(
      and(
        eq(requests.id, input.requestId),
        eq(requests.accountId, input.accountId),
        eq(requests.kind, account ? "account" : "project"),
        account ? isNull(requests.projectId) : eq(requests.projectId, input.projectId),
        eq(requests.claimToken, input.claimToken),
        isNull(requests.blockedReason),
        sql`${requests.claimUntil}>clock_timestamp()`,
        account
          ? undefined
          : sql`not exists(select from hard_deletion_requests takeover where takeover.account_id=${input.accountId} and takeover.kind='account')`,
      ),
    )
    .for("no key update");
  if (!row || !input.claimToken) throw Error("Tag deletion claim displaced");
}
function excludeProject(s: TagStage, id: string, remote?: string) {
  const route = s.route?.routing;
  if (
    route?.destinations.some(
      (d) => d.anchor.projectId === id && (!remote || d.anchor.remoteId === remote),
    )
  ) {
    route.destinations = route.destinations.filter((d) => d.anchor.projectId !== id);
    route.candidates = route.candidates.filter((c) => c.projectId !== id);
  }
  if (s.owner?.projectId === id && (!remote || s.owner.remoteId === remote)) {
    s.excluded.push("*");
    s.owner = null;
  }
}

/** @public Must run inside the project cascade before removing any owner evidence. */
export async function guardTagBirthsBeforeProjectCascade(tx: Tx, input: TagDeletionClaim) {
  const { accountId, projectId } = input;
  const account = await lockRemoteCoverage(tx, accountId, { deletionOwned: true });
  if (account.deletionStartedAt) throw Error("Account deletion supersedes project");
  const [project] = await tx
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.accountId, accountId)))
    .for("update");
  if (!project?.canvasDeletionStartedAt) throw Error("Missing project deletion");
  await liveDeletion(tx, input);
  const rows = await tx
    .select()
    .from(inbox)
    .where(and(eq(inbox.accountId, accountId), tagStages))
    .orderBy(inbox.id)
    .for("update");
  const stages = rows.map((row) => tagStageSchema.parse(row.accessTarget.frozen));
  const repos = new Set(stages.map((s) => s.repo));
  for (const repo of [...repos].sort()) await lockTagRepository(tx, repo);
  await liveDeletion(tx, input);
  // Proof consults the shared birth, even when cancellation finished its
  // own stage. The outstanding copies determine which births need fencing.
  const unresolved = new Set(
    stages
      .filter((s) => s.target.projectId !== projectId && !s.completion && !s.owner)
      .map((s) => s.birth),
  );
  for (const [index, s] of stages.entries()) {
    if (unresolved.has(s.binding) && !s.owner) {
      const payload = forgePayloadSchema.safeParse(rows[index]?.payload).data;
      if (!payload || !("tag" in payload)) s.excluded.push("*");
      else
        for await (const h of atBirth(tx, s.target, s.interval, { projectId })) {
          if (!h.tag || h.tag === payload.tag) s.excluded.push(digest([s.birth, h.head]));
        }
    }
    excludeProject(s, projectId);
    await liveDeletion(tx, input);
    await tx
      .update(inbox)
      .set({ accessTarget: tagAccess(s) })
      .where(eq(inbox.id, s.binding));
  }
  await tx
    .delete(inbox)
    .where(
      and(
        eq(inbox.accountId, accountId),
        eq(inbox.connectionKey, CHANGE),
        sql`${inbox.payload}->>'projectId'=${projectId}`,
      ),
    );
  await liveDeletion(tx, input);
}
