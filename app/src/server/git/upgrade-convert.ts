import { checkpoint, freezeClearance } from "./upgrade-checkpoint";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { eq, sql } from "drizzle-orm";

import { instanceSettings, projects, projectGitRemotes as remotes } from "@/server/db/schema";
import { decryptAppSecret, encryptAppSecret } from "../app-secrets/aead";
import { inventory } from "../../../scripts/git-push-v35-cutover";
import { requireEvidence, validateRoot, type Tx } from "./backfill-evidence";
import { fence, pendingWork } from "./backfill-fence";
import { pendingScope } from "./remote-settings";
import { digest, legacyOriginId } from "./legacy-authority";
import { repositoryCoordinates } from "./repo-url";
import { observerInventory } from "./observer-inventory";
import { readGithubAppCredentialGeneration } from "./github-app/config";
import { upgradePins } from "./upgrade-pins";
import { upgradeInput } from "./upgrade-source";
import {
  holdDigest,
  checkUpgrade,
  databaseIdentity,
  upgradeReceipt,
  type UpgradeState,
} from "./upgrade-state";

type Work = UpgradeState["work"][number];
const key = (r: Work) => JSON.stringify([r.kind, r.id]);
const fanout = "installation target admission";

function currentRoot(p: typeof projects.$inferSelect) {
  if (
    !p.repoUrl ||
    !p.forgeRepoId ||
    !p.gitProvider ||
    !p.defaultBranch ||
    !/^[1-9][0-9]{0,19}$/.test(p.forgeRepoId)
  )
    return null;
  try {
    return validateRoot(
      {
        repoUrl: p.repoUrl,
        origin: repositoryCoordinates(p.repoUrl).origin,
        gitProvider: p.gitProvider,
        forgeRepoId: p.forgeRepoId,
      },
      p.defaultBranch,
      p.id,
    );
  } catch {
    return null;
  }
}

async function convertRemote(tx: Tx, p: typeof projects.$inferSelect) {
  const root = currentRoot(p);
  const projectId = p.id;
  const existing = await tx.select().from(remotes).where(eq(remotes.projectId, projectId));
  if (existing.length) {
    requireEvidence(!p.repoUrl && !p.webhookSecret, "mixed Git authorities", projectId);
    return;
  }
  if (root) {
    const owner = { projectId, accountId: p.accountId };
    const id = legacyOriginId(owner);
    const aad = { table: "project_git_remotes", column: "webhook_secret_ciphertext", rowId: id };
    const secret =
      p.webhookSecret === null
        ? null
        : decryptAppSecret({ ...aad, table: "projects", rowId: projectId }, p.webhookSecret);
    const [remote] = await tx
      .insert(remotes)
      .values({
        ...owner,
        ...root,
        id,
        name: "origin",
        state: "quarantined",
        isDefault: false,
        webhookId: p.webhookId,
        webhookSecret: secret === null ? null : encryptAppSecret(aad, secret),
        webhookIntegrationId: p.webhookIntegrationId,
        webhookCutoverIntegrationId: p.webhookCutoverIntegrationId,
        webhookEventsVersion: p.webhookEventsVersion,
        webhookReplacementPendingAt: p.webhookReplacementPendingAt,
        webhookBotDenied: p.webhookBotDenied,
        webhookSetupFailure: p.webhookSetupFailure,
        forgeAutomation: p.forgeAutomation,
        forgeAutomationEpoch: p.forgeAutomationEpoch,
      })
      .returning();
    requireEvidence(
      remote &&
        (remote.webhookSecret === null ? null : decryptAppSecret(aad, remote.webhookSecret)) ===
          secret,
      "hook readback",
      projectId,
    );
  }
  return upgradePins(tx, p.accountId, projectId, root);
}

async function signing(tx: Tx) {
  // PostgreSQL JSON retains the exact rule timestamp, not a millisecond JS Date.
  return (
    await tx.execute<{ project_id: string; rule: Record<string, string> }>(sql`
 select project_id,to_jsonb(r) rule from project_branch_rules r
 union all select project_id,to_jsonb(r) rule from remote_branch_rules r
 order by project_id,rule`)
  ).rows;
}

async function deploymentHasGit(tx: Tx) {
  const { rows } = await tx.execute(sql`
 select 1 from projects where repo_url is not null or git_provider is not null or forge_repo_id is not null or git_token_login is not null or webhook_id is not null or webhook_secret_ciphertext is not null or forge_automation is not null
 union all select 1 from account_integrations where provider in ('gitlab_bot','github_app','git_pat')
 union all select 1 from secrets where name in ('git_token','git_pat_token','gitlab_bot_token')
 union all select 1 from github_app_installation_reconciles
 union all select 1 from project_git_remotes
 union all select 1 from project_branch_rules
 union all select 1 from project_webhook_registrations
 union all select 1 from project_hook_cleanups
 union all select 1 from integration_inbox where connection_key='forge_staged_fact:v1' and event_type='gitlab.tag.state'
 union all select 1 from webhook_deliveries
 union all select 1 from git_push_requests
 union all select 1 from tasks where code_target is not null or remote_id is not null or delivery_code='required'
 union all select 1 from agents where execution_repo->>'kind'='git'
 union all select 1 from result_attempt_publications
 limit 1`);
  return rows.length > 0;
}

async function scopedWork(tx: Tx, pendingRows: Awaited<ReturnType<typeof pendingWork>>["rows"]) {
  const all = pendingRows.map(({ kind, id }) => ({ kind, id }));
  const global = new Map(all.map((r) => [key(r), r]));
  requireEvidence(global.size === all.length, "duplicate pending key", "work");
  const owners = new Map<string, Map<string, Work>>();
  const add = (id: string, r: Work) => {
    const rows = owners.get(id) ?? new Map<string, Work>();
    rows.set(key(r), r);
    owners.set(id, rows);
  };
  // Direct owners survive a missing or repointed attachment. Only fall back
  // to route and grant matching for work without durable project ownership.
  const direct = new Set<string>();
  for (const { kind, id, owners: projects } of pendingRows) {
    for (const owner of projects ?? []) {
      if (!owner) continue;
      const work = { kind, id };
      add(owner, work);
      direct.add(key(work));
    }
  }
  // A delivery can still be pending after every target has settled. Frozen
  // owners take precedence over current grants, even for a deleted project.
  const deliveries = all.filter((r) => r.kind === "delivery recovery").map((r) => r.id);
  const targets = await tx.execute<{
    receipt_id: string;
    project_id: string;
    id: string;
    valid: boolean;
  }>(sql`
 select t.receipt_id,t.target->>'projectId' project_id,jsonb_build_array(t.receipt_id,t.remote_id)::text id,
 (t.target->>'remoteId'=t.remote_id and t.target->>'accountId'=t.account_id
 and (t.project_id is null or t.target->>'projectId'=t.project_id)
 and d.scope='installation' and d.installation_id=t.installation_id) valid
 from webhook_installation_targets t join webhook_deliveries d on d.id=t.receipt_id
 where t.receipt_id=any(${sql.param(deliveries)}::text[])
 or t.outcome is null or t.claim_token is not null or t.claim_until is not null`);
  for (const target of targets.rows) {
    requireEvidence(target.valid && target.project_id, "installation target mismatch", "work");
    for (const work of [
      { kind: "delivery recovery", id: target.receipt_id },
      { kind: fanout, id: target.id },
    ]) {
      if (!global.has(key(work))) continue;
      add(target.project_id, work);
      direct.add(key(work));
    }
  }
  // An installation grant survives an unrepresentable saved repository.
  const grants = await tx.execute<{ project_id: string; installation_id: string }>(sql`
 select p.id project_id,i.external_id installation_id from account_integrations i
 join github_app_installation_reconciles r on r.installation_id=i.external_id
 join projects p on p.account_id=i.account_id
 where i.provider='github_app' and (
 (i.access_mode='all_projects' and p.git_provider='github') or exists (
 select from account_integration_projects g where g.account_integration_id=i.id
 and g.account_id=i.account_id and g.project_id=p.id))`);
  const matched = new Set(direct);
  for (const grant of grants.rows) {
    const work = { kind: "installation reconcile", id: grant.installation_id };
    if (!global.has(key(work))) continue;
    add(grant.project_id, work);
    matched.add(key(work));
  }
  for (const remote of await tx.select().from(remotes)) {
    const pending = await pendingWork(tx, pendingScope(remote), true);
    for (const { kind, id } of pending.rows) {
      const r = { kind, id };
      if (direct.has(key(r))) continue;
      if (r.kind === fanout) continue;
      requireEvidence(global.has(key(r)), "pending inventory changed", remote.projectId);
      add(remote.projectId, r);
      matched.add(key(r));
    }
  }
  const unscoped = all.filter((r) => !matched.has(key(r)));
  requireEvidence(!unscoped.some((r) => r.kind === fanout), "missing target", "work");
  for (const [category, rows] of Object.entries(await inventory(tx))) {
    for (const r of rows) add(r.projectId, { kind: "push:" + category, id: r.id });
  }
  const script = async (name: string) =>
    sql.raw(await readFile(new URL("../../../scripts/" + name, import.meta.url), "utf8"));
  const {
    rows: [report],
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Release-owned read-only task preflight.
  } = await tx.execute<{
    execution_blockers: { project_id: string; task_id: string; owner_id: string; reason: string }[];
  }>(await script("task-repository-preflight.sql"));
  for (const b of report?.execution_blockers ?? [])
    add(b.project_id, { kind: b.reason, id: JSON.stringify([b.task_id, b.owner_id]) });
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Release-owned read-only tag receipt preflight.
  const tags = await tx.execute<{ id: string; project_id: string | null }>(
    await script("gitlab-tag-replay-preflight.sql"),
  );
  for (const r of tags.rows) {
    const work = { kind: "missing tag receipt", id: r.id };
    if (r.project_id) add(r.project_id, work);
    else unscoped.push(work);
  }
  return { unscoped, owners };
}

export async function migrateStoppedGit(tx: Tx) {
  await fence(tx);
  await tx.execute(
    sql`lock table accounts,result_attempts,result_items,result_attempt_publications,task_subscriptions,fork_spawn_attempts in share mode nowait`,
  );
  const [existing] = await tx
    .select()
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "git_upgrade"));
  if (existing) {
    const base = await checkUpgrade(tx);
    if (base.converted) await checkpoint(tx, base);
    return base;
  }
  const run = randomUUID();
  const database = await databaseIdentity(tx);
  const all = (await pendingWork(tx, sql.empty(), true)).rows;
  const converted = all.length > 0 || (await deploymentHasGit(tx));
  const projectRows = await tx.select().from(projects).orderBy(projects.id);
  requireEvidence(!projectRows.some((p) => p.gitUpgrade), "missing receipt", "database");
  const result = upgradeReceipt.parse({
    run,
    database,
    version: 1,
    converted,
    projects: [],
    inventory: [],
    issuer: null,
    work: [],
    observers: [],
  });
  if (converted) {
    result.issuer = await readGithubAppCredentialGeneration(tx);
    const deleting = new Set(
      (
        await tx.execute<{ id: string }>(
          sql`select id from accounts where deletion_started_at is not null`,
        )
      ).rows.map((a) => a.id),
    );
    const rules = await signing(tx);
    const held = new Map<string, string[]>();
    for (const p of projectRows) held.set(p.id, (await convertRemote(tx, p)) ?? []);
    const { unscoped, owners } = await scopedWork(tx, all);
    result.work = unscoped;
    const projectIds = new Set(projectRows.map((p) => p.id));
    for (const [owner, keys] of owners)
      if (!projectIds.has(owner)) result.work.push(...keys.values());
    result.work = [...new Map(result.work.map((r) => [key(r), r])).values()];
    const live = await observerInventory(tx, true);
    result.observers = live.observers.map(
      ({ id, accountId, binding, generation, expires, candidates }) => ({
        id,
        accountId,
        binding,
        generation,
        expires,
        routes: candidates.map((r) => r.id),
      }),
    );
    for (const p of projectRows) {
      const id = p.id;
      const work = [...(owners.get(id)?.values() ?? [])];
      const source = deleting.has(p.accountId)
        ? null
        : ((await upgradeInput(tx, p))?.source ?? null);
      const observers = result.observers
        .filter((o) => o.routes.includes(legacyOriginId({ projectId: id, accountId: p.accountId })))
        .map((o) => digest([o]));
      if (source?.kind === "project_pat") observers.push(source.binding);
      const state: UpgradeState = {
        run,
        source,
        work,
        tasks: held.get(id) ?? [],
        observers,
        hook: !!(
          p.webhookBotDenied ??
          p.webhookId ??
          p.webhookSecret ??
          p.webhookReplacementPendingAt
        ),
        signing: rules.filter((r) => r.project_id === id).map((r) => r.rule),
        status: source ? "pending" : "unavailable",
      };
      await tx.update(projects).set({ gitUpgrade: state }).where(eq(projects.id, id));
      result.projects.push(id);
      result.inventory.push(holdDigest(state));
    }
    await freezeClearance(tx, result, live);
    requireEvidence(isDeepStrictEqual(rules, await signing(tx)), "signing changed", "database");
  }
  await tx.insert(instanceSettings).values({ key: "git_upgrade", value: result });
  return checkUpgrade(tx);
}
