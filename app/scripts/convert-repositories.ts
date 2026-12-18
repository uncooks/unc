import { and, eq, sql } from "drizzle-orm";
import { bindingMatches, gitTokenBinding } from "@/lib/sealed-secret";
import { decryptAppSecret, encryptAppSecret } from "@/server/app-secrets/aead";
import {
  projects,
  projectGitRemotes,
  accountKeys,
  secrets,
  accountIntegrationProjects,
  accountIntegrations,
  projectBranchRules,
} from "@/server/db/schema";
import { resolveExternalPublicOrigin } from "@/server/lib/external-origin";
import { SECRET_NAMES } from "@/server/kbs/secret-names";
import { parseForgeConnectionKey } from "@/server/integrations/forge/contracts";
import { forgeRepositoryDefaultKey } from "@/server/integrations/routing/forge-defaults";
import { forgeSeedStorageKey } from "@/server/integrations/routing/seed-state";
import { convertPins, validateRoot, type Root, type Tx } from "./convert-pins";
import {
  legacyPatId,
  legacyOriginId,
  legacyHookGeneration,
  matchesClone,
} from "@/server/git/legacy-authority";
import { patSecretTimestamp } from "@/server/git/pat-storage";
import { effectiveGitRepoUrl, repositoryCoordinates } from "@/server/git/repo-url";
import { loadProjectHookMode } from "@/server/git/github-app/project-hook-mode";

type Project = typeof projects.$inferSelect;
function identity(p: Project) {
  if (
    !p.repoUrl ||
    !p.gitProvider ||
    !p.defaultBranch ||
    !p.forgeRepoId ||
    !/^[1-9][0-9]{0,19}$/.test(p.forgeRepoId)
  )
    return null;
  try {
    return validateRoot(
      {
        repoUrl: p.repoUrl,
        gitProvider: p.gitProvider,
        forgeRepoId: p.forgeRepoId,
        origin: repositoryCoordinates(p.repoUrl).origin,
      },
      p.defaultBranch,
      p.id,
    );
  } catch {
    return null;
  }
}

async function movePat(tx: Tx, p: Project, root: Root) {
  const { accountId, id: projectId } = p;
  const [row] = await tx
    .select({ slot: secrets, stamp: patSecretTimestamp() })
    .from(secrets)
    .innerJoin(
      accountKeys,
      and(eq(accountKeys.id, secrets.kid), eq(accountKeys.accountId, accountId)),
    )
    .where(
      and(
        eq(secrets.accountId, accountId),
        eq(secrets.scope, "project"),
        eq(secrets.scopeId, projectId),
        eq(secrets.name, SECRET_NAMES.gitToken),
      ),
    );
  if (!row) return null;
  const { slot, stamp } = row;
  // The stored clone selection is logical. Credentials belong to the transport endpoint.
  const endpoint = repositoryCoordinates(effectiveGitRepoUrl(root.repoUrl));
  if (
    slot.bindPurpose !== "git-token" ||
    !bindingMatches(
      { purpose: slot.bindPurpose, target: slot.bindTarget, label: slot.bindLabel },
      gitTokenBinding(endpoint.repoUrl),
    )
  )
    return null;
  const id = legacyPatId(
    { accountId, projectId },
    { secretId: slot.id, secretUpdatedAt: new Date(stamp).toISOString() },
  );
  await tx.insert(accountIntegrations).values({
    id,
    accountId,
    provider: "git_pat",
    displayName: "Migrated project PAT",
    accessMode: "selected_projects",
    config: {
      provider: root.gitProvider,
      origin: endpoint.origin,
      owner: { login: p.gitTokenLogin, email: p.gitTokenEmail },
      refreshSeq: 0,
      expiresAt: null,
      verifiedSecret: { id: slot.id, updatedAt: stamp },
    },
    coverage: [
      {
        repoUrl: endpoint.repoUrl,
        repoUrlKey: endpoint.repoUrlKey,
        forgeRepoId: root.forgeRepoId,
        verifiedAt: null,
      },
    ],
  });
  await tx
    .insert(accountIntegrationProjects)
    .values({ accountId, projectId, accountIntegrationId: id });
  // Scope is a storage address, not part of the sealed Git token binding.
  await tx
    .update(secrets)
    .set({ scope: "account", scopeId: id, name: SECRET_NAMES.gitPatToken })
    .where(eq(secrets.id, slot.id));
  return id;
}

async function moveRouting(tx: Tx, p: Project, root: Root, id: string, pat: string | null) {
  const saved = p.forgeAutomation;
  if (
    !saved ||
    // Only the saved clone host and its exact transport host describe this repository.
    (saved.host !== new URL(root.repoUrl).host && saved.host !== new URL(root.origin).host) ||
    saved.provider !== root.gitProvider ||
    saved.repositoryId !== root.forgeRepoId
  )
    return;
  const { provider, connectionKey: key } = saved;
  const config = parseForgeConnectionKey(provider, key);
  if (!config) return;
  if (config.via === "pat") {
    if (!pat || config.projectId !== p.id) return;
  } else {
    const grant = await tx.execute(sql`select 1 from account_integrations i
 where i.id=${config.integrationId} and i.account_id=${p.accountId} and i.provider=${provider === "github" ? "github_app" : "gitlab_bot"}
 and (i.access_mode='all_projects' or exists(select from account_integration_projects g where g.account_id=i.account_id and g.account_integration_id=i.id and g.project_id=${p.id}))`);
    if (!grant.rows.length) return;
  }
  const next = forgeRepositoryDefaultKey(
    { accountId: p.accountId, provider, connectionKey: key },
    { origin: root.origin, id: root.forgeRepoId },
  ).connectionKey;
  await tx.execute(sql`update integration_connection_defaults d set connection_key=${next} where account_id=${p.accountId}
 and default_project_id=${p.id} and provider=${provider} and connection_key=${key}
 and not exists(select from integration_connection_defaults n where n.account_id=d.account_id and n.provider=d.provider and n.connection_key=${next})`);
  const seed = forgeSeedStorageKey(key, id);
  for (const table of ["integration_loop_seed_states", "integration_loop_seed_demands"]) {
    await tx.execute(sql`update ${sql.identifier(table)} s set connection_key=${seed}
 where project_id=${p.id} and provider=${provider} and connection_key=${key}
 and not exists(select from ${sql.identifier(table)} n where n.project_id=s.project_id and n.provider=s.provider and n.connection_key=${seed})`);
  }
  return { ...saved, host: new URL(root.origin).host };
}

async function moveJobs(tx: Tx, p: Project, remoteId: string, appWork: boolean) {
  // Claims fence both sources. Only the live desired operation owns the retry clock.
  await tx.execute(sql`with source as (
 select w.*,a.demand_generation, a.claim_until app_until,a.claim_token app_token,
 (${appWork} and a.retry_gave_up_at is null and (a.due_at is not null or a.claim_token is not null)) app_live
 from project_webhook_reconciles w left join project_hook_reconciles a on a.project_id=w.project_id and a.remote_id is null
 where w.project_id=${p.id}
 )
 insert into project_hook_reconciles(project_id,remote_id,demand_generation,due_at,claim_token,claim_until,
 retry_attempts,retry_first_failed_at,retry_not_before,retry_gave_up_at,retry_last_error,created_at,updated_at)
 select project_id,${remoteId},coalesce(demand_generation,0)+1,coalesce(due_at,claim_until),
 case when app_until > claim_until or claim_until is null then app_token else claim_token end,
 greatest(app_until,claim_until), retry_attempts,retry_first_failed_at,retry_not_before,retry_gave_up_at,retry_last_error,created_at,updated_at
 from source where not app_live`);
  await tx.execute(sql`update project_hook_reconciles a set remote_id=${remoteId},
 demand_generation=demand_generation+1,due_at=coalesce(a.due_at,a.claim_until),
 claim_token=case when w.claim_until>a.claim_until or a.claim_until is null then w.claim_token else a.claim_token end,
 claim_until=greatest(a.claim_until,w.claim_until)
 from (select claim_until,claim_token from project_webhook_reconciles where project_id=${p.id}
 union all select null,null where not exists(select from project_webhook_reconciles where project_id=${p.id})) w
 where ${appWork} and a.project_id=${p.id} and a.remote_id is null and not exists(select from project_hook_reconciles j where j.remote_id=${remoteId})`);
  // Both winners carry the ordinary lease high-water. Consume that source
  // only after its exact attachment has the merged job in this transaction.
  await tx.execute(sql`delete from project_webhook_reconciles w
    where w.project_id=${p.id} and exists (
      select from project_hook_reconciles j where j.project_id=w.project_id and j.remote_id=${remoteId}
    )`);
}

async function convert(tx: Tx, p: Project) {
  const root = identity(p);
  const owner = { accountId: p.accountId, projectId: p.id };
  const id = legacyOriginId(owner);
  if (p.repoUrl && p.gitProvider && p.defaultBranch) {
    let repo;
    try {
      repo = repositoryCoordinates(p.repoUrl);
    } catch {
      repo = null;
    }
    const aad = { table: "project_git_remotes", rowId: id, column: "webhook_secret_ciphertext" };
    const secret =
      p.webhookSecret === null
        ? null
        : decryptAppSecret({ ...aad, table: "projects", rowId: p.id }, p.webhookSecret);
    const callback =
      root && p.webhookId && secret
        ? resolveExternalPublicOrigin() + "/api/webhooks/" + encodeURIComponent(p.id)
        : null;
    // Read the original App restore mode before transferring the project token.
    const appWork =
      root?.gitProvider === "github" && (await loadProjectHookMode(tx, p.id))?.mode !== "none";
    const pat = root ? await movePat(tx, p, root) : null;
    const mapped = root ? await moveRouting(tx, p, root, id, pat) : null;
    await tx.insert(projectGitRemotes).values({
      ...owner,
      id,
      name: "origin",
      state: root ? "attached" : "quarantined",
      isDefault: !!root,
      repoUrl: p.repoUrl,
      repoUrlKey: repo?.repoUrlKey ?? id,
      origin: repo?.origin ?? id,
      gitProvider: p.gitProvider,
      forgeRepoId: root?.forgeRepoId ?? null,
      defaultBranch: p.defaultBranch,
      webhookId: p.webhookId,
      webhookSecret: secret === null ? null : encryptAppSecret(aad, secret),
      webhookIntegrationId: p.webhookIntegrationId,
      webhookCutoverIntegrationId: p.webhookCutoverIntegrationId,
      webhookEventsVersion: p.webhookEventsVersion,
      webhookReplacementPendingAt: p.webhookReplacementPendingAt,
      webhookBotDenied: p.webhookBotDenied,
      webhookSetupFailure: p.webhookSetupFailure,
      webhookCallbackUrl: callback,
      webhookInstalledGeneration:
        callback && root && p.webhookId
          ? legacyHookGeneration(owner, root.forgeRepoId, p.webhookId, callback)
          : null,
      forgeAutomation: mapped ?? p.forgeAutomation,
      forgeAutomationEpoch: p.forgeAutomationEpoch,
    });
    if (root) {
      await moveJobs(tx, p, id, appWork);
      for (const rule of await tx
        .select()
        .from(projectBranchRules)
        .where(eq(projectBranchRules.projectId, p.id))) {
        if (matchesClone(root, rule.repoUrl, rule.gitProvider))
          await tx
            .update(projectBranchRules)
            .set({ remoteId: id })
            .where(
              and(
                eq(projectBranchRules.projectId, p.id),
                eq(projectBranchRules.branch, rule.branch),
              ),
            );
      }
    }
    await tx
      .update(projects)
      .set({
        repoUrl: null,
        gitProvider: null,
        defaultBranch: null,
        ...(root ? { forgeRepoId: null } : {}),
        ...(pat ? { gitTokenLogin: null, gitTokenEmail: null } : {}),
        webhookSecret: null,
        webhookId: null,
        webhookEventsVersion: 0,
        webhookIntegrationId: null,
        webhookCutoverIntegrationId: null,
        webhookReplacementPendingAt: null,
        webhookSetupFailure: null,
        webhookBotDenied: null,
        forgeAutomation: null,
        forgeAutomationEpoch: sql`gen_random_uuid()::text`,
      })
      .where(eq(projects.id, p.id));
  }
  await convertPins(tx, p.accountId, p.id, root);
}

export async function convertRepositories(tx: Tx) {
  const remoteTrigger = await tx.execute(
    sql`select 1 from pg_trigger where tgrelid='project_git_remotes'::regclass and tgname='unc_loop_seed_input_changed'`,
  );
  const tables = [
    ...(remoteTrigger.rows.length ? ["project_git_remotes"] : []),
    "projects",
    "account_integrations",
    "account_integration_projects",
    "secrets",
    "integration_connection_defaults",
  ];
  for (const table of tables)
    await tx.execute(
      sql`alter table ${sql.identifier(table)} disable trigger unc_loop_seed_input_changed`,
    );
  for (const p of await tx.select().from(projects).orderBy(projects.id)) await convert(tx, p);
  for (const table of tables)
    await tx.execute(
      sql`alter table ${sql.identifier(table)} enable trigger unc_loop_seed_input_changed`,
    );
}
