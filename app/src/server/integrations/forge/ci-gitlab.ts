import { currentRequests } from "@/server/integrations/forge/current-requests";
import type { JsonValue } from "@/lib/json-value";
import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { readCiRun } from "@/lib/ci-status";
import { adoptedGitlabMrHostSql } from "@/server/engine/results/pinned-pr-key";
import type { Tx } from "@/server/task-state/tx";
import type { AppDb } from "@/server/db/client";
import { dbNow } from "@/server/db/sql-clock";
import {
  artifacts,
  integrationInbox as inbox,
  forgeCiHeadStates as heads,
} from "@/server/db/schema";
import { liveRequestOwnerSql } from "@/server/scheduler/due-owner-liveness";
import { CI_KEY, REQUEST_KEY } from "./machine-inbox";
import {
  FORGE_STAGED_FACT_CONNECTION_KEY as STAGED,
  FORGE_STAGED_FACT_RETAINED_MS,
} from "./staged-fact-namespace";

type Head = typeof heads.$inferSelect;
type Db = Tx | AppDb;

// Scalar settlement leaves its last poll key in place. Exact polls have a
// separate key space: a covered aggregate can still have a stalled sibling.
export function settledScalarClock(h: Head) {
  return (
    h.provider === "gitlab" &&
    h.pendingSince !== null &&
    h.pendingFingerprint !== null &&
    /^(?:[a-f0-9]{64}|lagging|empty_terminal)$/.test(h.pendingFingerprint) &&
    (h.inventoryStatus === "passed" ||
      h.inventoryStatus === "failed" ||
      h.inventoryStatus === "cancelled" ||
      h.inventoryStatus === "empty")
  );
}

// A queued scalar hook invalidates coverage, not the last inventory's
// settlement. Automatic admission also requires current coverage.
export function coveredScalarClock(h: Head) {
  return (
    settledScalarClock(h) &&
    h.coveredDemandRevision === h.demandRevision &&
    !h.terminalDemand &&
    !h.settledDemand
  );
}

export function devWitnesses(witnesses: Head["prWitnesses"]) {
  return witnesses
    .filter((w) => w.prNumber > 0)
    .map(({ prNumber, pipelineSha }) => ({ prNumber, pipelineSha: pipelineSha ?? null }));
}

const proofSchema = z.object({
  head: z.string(),
  mr: z.number().positive(),
  requestId: z.string().min(1),
  revision: z.number().optional(),
  status: z
    .enum(["empty", "passed", "failed", "cancelled", "pending", "unknown", "displaced"])
    .optional(),
  pipelineId: z.string().optional(),
  clockId: z.string().optional(),
});
export type MrProof = z.infer<typeof proofSchema>;
function mrProof(
  head: Head,
  mr: number | null,
  requestId: JsonValue | undefined,
  raw: JsonValue | undefined,
) {
  const p = proofSchema.safeParse(raw).data;
  return p && p.head === head.id && p.mr === mr && p.requestId === requestId ? p : undefined;
}
export function currentProof(head: Head, p: MrProof | undefined) {
  return p?.revision === head.demandRevision &&
    p.status &&
    ["passed", "failed", "cancelled", "empty"].includes(p.status)
    ? p.status
    : undefined;
}

// Express <> as two btree ranges on task_states_phase_idx so closed PRs
// sharing the same SHA need not drive the owner search.
export const livePhaseSql = sql`(ts.phase<'closed' or ts.phase>'closed')`;

export interface ProofOwner {
  id: string;
  taskId: string;
  linked: boolean;
  mr: number;
  requestId: string;
  clock?: number;
  proof?: MrProof;
}
export async function proofOwners(db: Db, h: Head, pipelineId?: string) {
  const result: ProofOwner[] = [];
  if (h.provider !== "gitlab") return result;
  const rows = await db.execute<{
    id: string;
    task_id: string;
    mr: number;
    request_id: string;
    data: typeof artifacts.$inferSelect.refData;
    linked: boolean;
  }>(sql`
 select a.id,a.task_id,a.pr_number mr,a.ref_data->>'providerId' request_id,a.ref_data data,false linked
 from artifacts a join tasks t on t.id=a.task_id and t.project_id=a.project_id
 join task_states ts on ts.task_id=t.id and ${livePhaseSql}
 join projects p on p.id=t.project_id and p.canvas_deletion_started_at is null
 join project_git_remotes r on r.id=t.remote_id and r.project_id=t.project_id
 where r.account_id=${h.accountId} and r.git_provider='gitlab' and r.state='attached'
 and r.forge_repo_id=${h.forgeRepoId} and split_part(r.origin,'://',2)=${h.host}
 ${pipelineId ? sql`and (a.ref_data#>>'{gitlabCiProof,pipelineId}'=${pipelineId} or a.ref_data#>>'{gitlabCiProof,clockId}'=${pipelineId})` : sql.empty()}
 and a.type='pr' and a.pr_number>0 and lower(a.ref_data->>'headSha')=${h.headSha}
 and a.ref_data#>>'{repository,provider}'='gitlab'
 and (a.ref_data#>>'{repository,host}'=${h.host} or ${adoptedGitlabMrHostSql(sql`a`)}=${h.host})
 and a.ref_data#>>'{repository,forgeRepoId}'=${h.forgeRepoId}
 and jsonb_typeof(a.ref_data->'providerId')='string'
 union all
 select i.id::text,i.task_id,(i.payload->>'number')::int,i.payload->>'requestId',i.access_target->'frozen',true
 from ${currentRequests({ head: h, linkedOnly: true })} i join project_git_remotes r on r.id=i.payload->>'remoteId'
 join projects p on p.id=r.project_id and p.canvas_deletion_started_at is null
 where i.connection_key=${REQUEST_KEY} and i.account_id=${h.accountId} and i.provider='gitlab'
 ${pipelineId ? sql`and (i.access_target#>>'{frozen,gitlabCiProof,pipelineId}'=${pipelineId} or i.access_target#>>'{frozen,gitlabCiProof,clockId}'=${pipelineId})` : sql.empty()}
 and i.payload->>'artifactId' is null and i.payload->>'designationId' is not null
 and i.payload->>'sha'=${h.headSha} and r.forge_repo_id=${h.forgeRepoId}
 and split_part(r.origin,'://',2)=${h.host} and ${liveRequestOwnerSql(sql`i`)}`);
  for (const a of rows.rows) {
    const proof = mrProof(h, a.mr, a.request_id, a.data.gitlabCiProof);
    const clock = readCiRun(a.data)?.pipelineId;
    if (proof?.clockId !== String(clock) && proof) delete proof.clockId;
    result.push({
      id: a.id,
      taskId: a.task_id,
      linked: a.linked,
      mr: a.mr,
      requestId: a.request_id,
      clock,
      proof,
    });
  }
  return result;
}
export async function saveProof(tx: Tx, o: ProofOwner, proof: MrProof) {
  const value = JSON.stringify(proof);
  if (o.linked)
    await tx
      .update(inbox)
      .set({
        accessTarget: sql`jsonb_set(${inbox.accessTarget},'{frozen,gitlabCiProof}',${value}::jsonb)`,
      })
      .where(eq(inbox.id, o.id));
  else {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Locked structural PR metadata only; the head projection fence publishes changes.
    await tx
      .update(artifacts)
      .set({ refData: sql`jsonb_set(${artifacts.refData},'{gitlabCiProof}',${value}::jsonb)` })
      .where(eq(artifacts.id, o.id));
  }
}
export async function preserveSiblings(tx: Tx, h: Head, mr: number, requestId: string) {
  for (const o of await proofOwners(tx, h)) {
    const p = o.proof;
    if (p && currentProof(h, p) && (p.mr !== mr || p.requestId !== requestId))
      await saveProof(tx, o, { ...p, revision: h.demandRevision + 1 });
  }
}

export const ciHintSchema = z.object({
  head: z.string(),
  mr: z.number().optional(),
  requestId: z.string().optional(),
  mrPipeline: z.boolean().optional(),
});
export type CiHint = z.infer<typeof ciHintSchema>;
export const pipelineKindSchema = z.enum(["tag", "child"]);
export type Hint = CiHint & {
  fact: string;
  id: string | null;
  kind?: z.infer<typeof pipelineKindSchema>;
  mrPipelineRequestId?: string;
  /** The fact is not attached to the head: it only disproves an empty inventory. */
  unattached?: true;
  /** An unattached fact whose handoff has not run, so it can still be attached. */
  queued?: boolean;
};
export function hintPending(id: SQL) {
  return sql`exists(select 1 from integration_inbox hint where hint.connection_key=${STAGED}
 and hint.access_target#>>'{frozen,machine,ciHint,head}'=${id}::text)`;
}
/** Unknown or malformed completion is not proof that a staged fact was handed off. */
export function factPending() {
  return sql<boolean>`(${inbox.accessTarget}#>>'{frozen,machine,state}') is distinct from 'discarded' and ( (${inbox.accessTarget}#>>'{frozen,completion,kind}') IS NULL
    OR (${inbox.accessTarget}#>>'{frozen,completion,kind}') NOT IN ('handed_off', 'deletion_cancelled') )`;
}
/** A retained CI fact of the head's commit, whether or not it is attached to the head. */
function factNamesCommit(h: Head) {
  return sql`(${inbox.payload}#>>'{ci,headSha}'=${h.headSha}
    and ${inbox.payload}#>>'{repository,host}'=${h.host}
    and ${inbox.payload}#>>'{repository,id}'=${h.forgeRepoId}
    and ${inbox.accessTarget}#>>'{frozen,machine,state}'<>'discarded'
    and ${inbox.createdAt}>${dbNow()}-${FORGE_STAGED_FACT_RETAINED_MS}*interval '1 millisecond')`;
}
/** Branches that stored webhooks name for this commit and no handoff has added to the head yet. */
export async function queuedBranches(db: Db, h: Head): Promise<string[]> {
  const rows = await db
    .selectDistinct({ branch: sql<string>`${inbox.payload}#>>'{ci,branch}'` })
    .from(inbox)
    .where(
      and(
        eq(inbox.accountId, h.accountId),
        eq(inbox.provider, h.provider),
        eq(inbox.connectionKey, STAGED),
        factNamesCommit(h),
        factPending(),
        sql`${inbox.payload}#>>'{ci,branch}' is not null
          and ${inbox.payload}#>>'{ci,mergeRequestIid}' is null
          and ${inbox.accessTarget}#>'{frozen,machine,gitlabMr}' is null
          and ${inbox.accessTarget}#>>'{frozen,machine,pipelineKind}' is distinct from 'tag'`,
      ),
    );
  return rows.map(({ branch }) => branch);
}
const machineHintSchema = z.object({
  ciHint: ciHintSchema.optional(),
  terminalPipelineId: z.string().optional(),
  pipelineKind: pipelineKindSchema.optional(),
  gitlabMr: z
    .object({ requestId: z.string(), targetProjectId: z.string(), pipeline: z.boolean() })
    .optional(),
});
/**
 * Terminal pipelines attached to this head. With `commit`, also the retained facts that
 * name its commit: a pipeline can finish before any task's evidence for the head commits,
 * and such a fact elected no owner to carry the hint.
 */
export async function signedHints(db: Db, h: Head, commit = false): Promise<Hint[]> {
  if (h.provider !== "gitlab") return [];
  const attached = sql`${inbox.accessTarget}#>>'{frozen,machine,ciHint,head}'=${h.id}`;
  const rows = await db
    .select({
      fact: inbox.id,
      machine: sql<JsonValue>`${inbox.accessTarget}#>'{frozen,machine}'`,
      mr: sql<number | null>`(${inbox.payload}#>>'{ci,mergeRequestIid}')::int`,
      queued: factPending(),
    })
    .from(inbox)
    .where(
      and(
        eq(inbox.accountId, h.accountId),
        eq(inbox.provider, "gitlab"),
        eq(inbox.connectionKey, STAGED),
        commit
          ? or(attached, and(factNamesCommit(h), sql`${inbox.payload}#>>'{ci,terminal}'='true'`))
          : attached,
      ),
    );
  const hints = rows.flatMap(({ fact, machine, mr, queued }): Hint[] => {
    const {
      ciHint,
      terminalPipelineId,
      pipelineKind: kind,
      gitlabMr,
    } = machineHintSchema.parse(machine);
    if (ciHint?.head === h.id)
      return [
        {
          ...ciHint,
          fact,
          id: terminalPipelineId ?? null,
          kind,
          mrPipelineRequestId: ciHint.mrPipeline ? ciHint.requestId : undefined,
        },
      ];
    if (!terminalPipelineId) return [];
    const base = {
      head: h.id,
      fact,
      id: terminalPipelineId,
      kind,
      unattached: true as const,
      queued,
    };
    if (!mr && !gitlabMr) return [base];
    if (!mr || !gitlabMr?.requestId || gitlabMr.targetProjectId !== h.forgeRepoId) return [];
    const { requestId, pipeline } = gitlabMr;
    return [{ ...base, mr, requestId, mrPipelineRequestId: pipeline ? requestId : undefined }];
  });
  return hints.sort((a, b) => Number(!!a.unattached) - Number(!!b.unattached));
}
export async function consumeHints(tx: Tx, done: Hint[]) {
  if (done.length)
    await tx
      .update(inbox)
      .set({ accessTarget: sql`${inbox.accessTarget} #- '{frozen,machine,ciHint}'` })
      .where(
        inArray(
          inbox.id,
          done.map((h) => h.fact),
        ),
      );
}

export interface Episode {
  id: string;
  mr: number;
  requestId?: string;
  fingerprint: string | null;
  revision?: number;
  start: number;
  generation: number;
  outcome: string;
}
/** A published dev failure permits one baseline, never a proof of an exact verdict. */
export function gitlabBaseline(h: Head, prior: Episode[], owners: ProofOwner[]) {
  const failed =
    h.generation > 0 &&
    h.lastOutcome === "failed" &&
    !!h.lastFingerprint &&
    h.inventoryStatus !== "empty";
  return {
    common: failed && !prior.some((e) => e.mr === 0),
    initial:
      failed &&
      !prior.length &&
      !owners.some((o) => o.proof?.status && o.proof.status !== "displaced"),
  };
}
export async function episodes(db: Db, h: Head) {
  if (h.provider !== "gitlab") return [];
  const rows = await db.execute<{ [K in keyof Episode]: Episode[K] }>(sql`
 select distinct on (f->>'mr', f->>'requestId') i.id,(f->>'mr')::int mr,f->>'requestId' "requestId",
 f->>'fingerprint' fingerprint,(f->>'revision')::int revision,
 coalesce(s->>'episodeStart',s->>'generation')::int "start",(s->>'generation')::int generation,i.payload->>'outcome' outcome
 from integration_inbox i cross join lateral (select i.access_target->'frozen' f,i.payload->'settlement' s) e
 where i.account_id=${h.accountId} and i.provider='gitlab' and i.connection_key=${CI_KEY}
 and i.access_target#>>'{frozen,head}'=${h.id} and f ? 'fingerprint' and f ? 'mr'
 and s->>'headStateId'=${h.id} and (s->>'generation')::int<=${h.generation}
 order by f->>'mr', f->>'requestId',(s->>'generation')::int desc`);
  return rows.rows.map((e) => ({ ...e, requestId: e.requestId ?? undefined }));
}
export async function updateEpisode(tx: Tx, e: Episode, revision: number | null) {
  await tx
    .update(inbox)
    .set({
      accessTarget: sql`jsonb_set(${inbox.accessTarget},${revision === null ? "{frozen,fingerprint}" : "{frozen,revision}"}::text[],${JSON.stringify(revision)}::jsonb)`,
    })
    .where(eq(inbox.id, e.id));
}
