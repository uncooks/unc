import { artifactHeadShaSql } from "@/server/scheduler/due-owner-liveness";
import { tagWitnessSchema } from "./remote-ingress-contracts";
import { lockForgeIdentity } from "@/server/git/forge-recovery";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { integrationInbox as inbox, projectGitRemotes as remotes, tasks } from "@/server/db/schema";
import { digest } from "@/server/git/legacy-authority";
import {
  effectiveGitRepoUrl,
  pullRequestBelongsToRepository,
  repositoryCoordinates,
} from "@/server/git/repo-url";
import type { Tx } from "@/server/task-state/tx";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { tagRepoKey, type TagRepository } from "./tag-identity";
import { FORGE_STAGED_FACT_CONNECTION_KEY as STAGES } from "./staged-fact-namespace";

const PROOF = "forge-confirmed-tag:v1";
export const CHANGE = "forge-tag-prior:v1";
type Witness = z.infer<typeof tagWitnessSchema>;
const prior = z.strictObject({
  projectId: z.string(),
  taskId: z.string(),
  interval: z.number(),
  heads: z.array(
    tagWitnessSchema.extend({
      head: z.string(),
      tag: z.string().nullable(),
      valid: z.boolean(),
      cut: z.number().nullable().optional(),
    }),
  ),
});
type Projection = z.infer<typeof prior>["heads"][number];
const origin = (url: string) => {
  try {
    return repositoryCoordinates(url).origin;
  } catch {
    return null;
  }
};

export async function lockTagRepository(tx: Tx, repo: string) {
  await lockForgeIdentity(tx, "tag-owner:" + repo);
}

const unresolved = (repo: string) =>
  and(
    eq(inbox.connectionKey, STAGES),
    sql`${inbox.accessTarget}#>>'{frozen,repo}'=${repo} and ${inbox.accessTarget}#>>'{frozen,owner}' is null and ${inbox.accessTarget}#>>'{frozen,completion}' is null and ${inbox.accessTarget}#>>'{frozen,refusal}' is null`,
  );

export async function nextInterval(tx: Tx, t: TagRepository) {
  const repo = tagRepoKey(t);
  const { rows } = await tx.execute<{ next: number }>(sql`
    select greatest(0,
      (select (access_target#>>'{frozen,interval}')::int from integration_inbox
       where connection_key=${STAGES} and access_target#>>'{frozen,repo}'=${repo}
       order by (access_target#>>'{frozen,interval}')::int desc nulls last limit 1),
      (select (payload->>'cut')::int from integration_inbox
       where account_id=${t.accountId} and provider=${t.provider} and connection_key=${PROOF} and subject_key=${repo}
       order by (payload->>'cut')::int desc nulls last limit 1),
      (select (payload->>'interval')::int from integration_inbox
       where account_id=${t.accountId} and provider=${t.provider} and connection_key=${CHANGE} and subject_key=${repo}
       order by (payload->>'interval')::int desc nulls last limit 1)
    )+1 as next`);
  const [row] = rows;
  if (!row) throw Error("Missing interval");
  return row.next;
}

// Filter by the requested head before consulting the latest push for each
// matching branch. Stale witnesses still count against uniqueness.
async function* projections(
  tx: Tx,
  t: TagRepository,
  scope: { head?: string; taskId?: string; projectId?: string },
) {
  const repo = tagRepoKey(t);
  let after = "";
  for (;;) {
    const rows = await tx.execute<{
      id: string;
      task: string;
      project: string;
      pin: string;
      epoch: number;
      head: string;
      tag: string | null;
      branch: string | null;
      url: string | null;
      pin_url: string;
      target: (typeof tasks.$inferSelect)["codeTarget"];
      valid: boolean | null;
      cut: number | null;
    }>(sql`
 with pins as (select t.id,t.project_id,t.remote_id,t.code_target_epoch,t.code_target,r.repo_url
 from tasks t join project_git_remotes r on r.id=t.remote_id and r.project_id=t.project_id
 where r.account_id=${t.accountId} and r.git_provider=${t.provider} and r.origin=${t.origin} and r.forge_repo_id=${t.forgeRepoId}
 and ${scope.projectId ? sql`r.project_id=${scope.projectId}` : sql`r.state='attached'`}
 ${
   scope.head
     ? sql`and t.id in (
   select task_id from git_push_requests where state='succeeded' and git_provider=${t.provider} and lower(head_sha)=${scope.head}
   union all select task_id from artifacts where type='pr' and ${artifactHeadShaSql(sql`artifacts`)}=${scope.head}
   union all select task_id from integration_inbox where account_id=${t.accountId} and provider=${t.provider} and connection_key=${PROOF} and subject_key=${repo} and payload->>'head'=${scope.head}
 )`
     : sql.empty()
 }
 ${scope.taskId ? sql`and t.id=${scope.taskId}` : sql.empty()})
 select w.*,p.id as task,p.project_id as project,p.remote_id as pin,p.code_target_epoch as epoch,p.code_target as target,p.repo_url as pin_url
 from pins p join lateral (
 select 'push:'||g.id as id,lower(g.head_sha) as head,null::text as tag,g.branch,g.repo_url as url,
 (g.forge_repo_id=${t.forgeRepoId} and (g.code_target_epoch=p.code_target_epoch or (g.code_target_epoch is null and p.code_target is null))
 and not exists(select from (
   select n.created_at,n.id from git_push_requests n
   where n.task_id=p.id and n.branch=g.branch and n.state='succeeded' and n.git_provider=g.git_provider and n.head_sha is not null
   order by n.created_at desc,n.id desc limit 1
 ) newest where (newest.created_at,newest.id)>(g.created_at,g.id))) as valid,null::int as cut
 from git_push_requests g where g.task_id=p.id and g.project_id=p.project_id and g.state='succeeded' and g.git_provider=${t.provider} and g.head_sha is not null and (g.forge_repo_id=${t.forgeRepoId} or g.forge_repo_id is null and g.repo_url=p.repo_url)
 ${scope.head ? sql`and lower(g.head_sha)=${scope.head}` : sql.empty()}
 union all select 'pr:'||a.id,lower(a.ref_data->>'headSha'),null,a.ref_data->>'headBranch',a.pr_url,p.code_target is not null and not exists (
   select from (select n.head_sha from git_push_requests n
    where n.task_id=p.id and n.branch=a.ref_data->>'headBranch' and n.state='succeeded' and n.git_provider=${t.provider}
      and n.forge_repo_id=${t.forgeRepoId} and n.head_sha is not null
    order by n.created_at desc,n.id desc limit 1) latest
   where lower(latest.head_sha)<>lower(a.ref_data->>'headSha')
 ),null::int from artifacts a where a.task_id=p.id and a.type='pr' and a.ref_data->>'headSha' is not null
 ${scope.head ? sql`and lower(a.ref_data->>'headSha')=${scope.head}` : sql.empty()}
 union all select 'tag:'||i.id::text,i.payload->>'head',i.payload->>'tag',null,null,true,(i.payload->>'cut')::int from integration_inbox i where i.task_id=p.id and i.connection_key=${PROOF} and i.subject_key=${repo} and i.payload->>'remoteId'=p.remote_id and (i.payload->>'epoch')::int=p.code_target_epoch
 ${scope.head ? sql`and i.payload->>'head'=${scope.head}` : sql.empty()}
 ) w on true where w.id>${after} order by w.id limit 100`);
    for (const r of rows.rows) {
      after = r.id;
      const pr = r.id.startsWith("pr:");
      if (
        pr
          ? !pullRequestBelongsToRepository(r.url, effectiveGitRepoUrl(r.pin_url), t.provider)
          : r.url && origin(r.url) !== t.origin
      )
        continue;
      const target = r.target;
      const valid =
        (r.valid ?? false) &&
        (!target ||
          (target.repository.provider === t.provider &&
            target.repository.forgeRepoId === t.forgeRepoId &&
            origin(target.repository.repoUrl) === t.origin &&
            (r.tag !== null || target.branch === r.branch)));
      yield {
        taskId: r.task,
        projectId: r.project,
        remoteId: r.pin,
        epoch: r.epoch,
        witness: r.id,
        head: r.head,
        tag: r.tag,
        valid,
        cut: r.cut,
      };
    }
    if (rows.rows.length < 100) break;
  }
}

async function privateRecord(
  tx: Tx,
  t: TagRepository,
  key: string,
  id: string,
  payload: Parameters<typeof digest>[0] & import("@/lib/json-value").JsonValue,
  taskId?: string,
) {
  const now = await dueWorkTime(tx);
  const actor = { providerUserId: "", isBot: false, machine: true };
  const envelope = {
    type: key,
    provider: t.provider,
    actor,
    subject: {},
    receivedAt: now.toISOString(),
  };
  await tx
    .insert(inbox)
    .values({
      accountId: t.accountId,
      provider: t.provider,
      taskId,
      connectionKey: key,
      occurrenceId: id,
      subjectKey: tagRepoKey(t),
      eventClass: "provider_state_fact",
      eventType: key,
      actor,
      envelope,
      payload,
      payloadHash: digest([payload]),
      accessTarget: { kind: key, frozen: { version: 1 } },
      receivedAt: now,
    })
    .onConflictDoNothing();
}

// Capture only changing tasks. An empty prior projection is the absence
// witness for a first push, PR or tag in this interval.
export async function beforeTagOwnerChange(tx: Tx, ids: string[]) {
  if (!ids.length) return;
  const pins = await tx
    .select({
      taskId: tasks.id,
      projectId: tasks.projectId,
      accountId: remotes.accountId,
      provider: remotes.gitProvider,
      origin: remotes.origin,
      id: remotes.forgeRepoId,
    })
    .from(tasks)
    .innerJoin(remotes, eq(tasks.remoteId, remotes.id))
    .where(inArray(tasks.id, ids));
  const ordered = pins
    .flatMap((p) => (p.id ? [{ ...p, forgeRepoId: p.id }] : []))
    .sort((a, b) => tagRepoKey(a).localeCompare(tagRepoKey(b)));
  for (const p of ordered) {
    const repo = tagRepoKey(p);
    await lockTagRepository(tx, repo);
    const [open] = await tx.select({ id: inbox.id }).from(inbox).where(unresolved(repo)).limit(1);
    if (!open) continue;
    const interval = (await nextInterval(tx, p)) - 1;
    const heads: Projection[] = [];
    for await (const h of projections(tx, p, { taskId: p.taskId })) heads.push(h);
    await privateRecord(tx, p, CHANGE, digest([repo, interval, p.taskId]), {
      taskId: p.taskId,
      projectId: p.projectId,
      interval,
      heads,
    });
  }
}

export async function* atBirth(
  tx: Tx,
  t: TagRepository,
  interval: number | undefined,
  scope: { head?: string; projectId?: string },
) {
  const seen = new Set<string>();
  const visible = (h: Projection) => interval === undefined || h.cut == null || interval > h.cut;
  if (interval !== undefined) {
    const changes = await tx
      .select({ payload: inbox.payload })
      .from(inbox)
      .where(
        and(
          eq(inbox.accountId, t.accountId),
          eq(inbox.provider, t.provider),
          eq(inbox.connectionKey, CHANGE),
          eq(inbox.subjectKey, tagRepoKey(t)),
          sql`(${inbox.payload}->>'interval')::int>=${interval}`,
          scope.projectId ? sql`${inbox.payload}->>'projectId'=${scope.projectId}` : undefined,
        ),
      )
      .orderBy(sql`(${inbox.payload}->>'interval')::int`);
    for (const row of changes) {
      const p = prior.parse(row.payload);
      if (seen.has(p.taskId)) continue;
      seen.add(p.taskId);
      for (const h of p.heads) if (visible(h) && (!scope.head || scope.head === h.head)) yield h;
    }
  }
  for await (const h of projections(tx, t, scope)) if (!seen.has(h.taskId) && visible(h)) yield h;
}

export async function tagOwner(
  tx: Tx,
  t: TagRepository,
  tag: string,
  head: string,
  interval?: number,
  expected?: Witness,
) {
  let selected: Projection | undefined;
  for await (const h of atBirth(tx, t, interval, { head })) {
    if (h.tag !== null && h.tag !== tag) continue;
    if (selected && selected.taskId !== h.taskId) return null;
    if (
      !selected ||
      h.witness === expected?.witness ||
      (!expected && (h.tag || (!selected.valid && h.valid)))
    )
      selected = h;
  }
  if (!selected?.valid) return null;
  const w = {
    taskId: selected.taskId,
    projectId: selected.projectId,
    remoteId: selected.remoteId,
    epoch: selected.epoch,
    witness: selected.witness,
  };
  return expected && digest([expected]) !== digest([w]) ? null : w;
}

export async function confirmTag(
  tx: Tx,
  t: TagRepository,
  w: Witness,
  tag: string,
  head: string,
  binding: string,
) {
  // Confirmation only adds a witness. Births already allocated at this
  // cut must ignore it even if a later destructive change saves a prior.
  const repo = tagRepoKey(t);
  await lockTagRepository(tx, repo);
  const cut = (await nextInterval(tx, t)) - 1;
  await privateRecord(
    tx,
    t,
    PROOF,
    digest([tagRepoKey(t), w.taskId, w.remoteId, w.epoch, tag, head]),
    { remoteId: w.remoteId, epoch: w.epoch, tag, head, binding, cut },
    w.taskId,
  );
}
