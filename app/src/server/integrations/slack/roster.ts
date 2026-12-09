import { withSlackExternalClient } from "./external-work";
// The one roster walk, and why there is exactly one.
//
// unc addresses agents as `@tech`, `@be`, `@qa` — bare text that Slack's
// composer leaves literal, because it matches no Slack principal. That only
// holds if no Slack principal is named like one of our roles. A workspace user
// or user group named `tech` turns a role mention into a ping at a human AND
// hands back an encoded entity that will never resolve.
//
// There is no name-search endpoint on a bot token, so checking that costs one
// full `users.list` walk plus one `usergroups.list`. Roughly 50k users ≈ 250
// pages ≈ 12.5 minutes at Tier 2. Consequences, all load-bearing:
//
//  * **Backgrounded, never synchronous in a binding form.** An admin saving a
//    binding must not wait 12 minutes. `rosterScanState` defaults to `pending`;
//    this pass picks it up.
//  * **Keep a name SET, not a roster.** Names produce collision warnings.
//    Eligible workspace members also get email-matched to existing unc members;
//    profiles are discarded after each page. Lazy `users.info` remains necessary
//    for Slack Connect and cross-workspace participants absent from users.list.
//  * **Exclude our own `bot_user_id`.** The reserved alias `unc` is the bot's
//    own name; without this the check flags the app against itself. (Observed
//    live.)
//  * **Warn on PREFIX matches, not just exact.** A live workspace had
//    `@tech-team` and `@product_team`, which shadow `tech`/`product` in the
//    composer's autocomplete — a human typing `@tech` picks the group and never
//    produces a role mention. Exact-match-only reports that workspace clean.
import { resumeSlackIdentityHolds } from "./identity-holds";
import { and, eq, inArray, isNull, lte, ne, or } from "drizzle-orm";
import {
  SlackHousekeepingLeaseLostError,
  type SlackHousekeepingLease,
} from "./due-work/housekeeping-lease";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { SlackRosterWarning } from "@/server/db/json-types";
import type { AppDb } from "@/server/db/client";
import {
  projectIntegrations,
  projects,
  roles,
  slackProjectBindingSettings,
} from "@/server/db/schema";
import type { SlackBindingContext } from "@/server/integrations/slack/access";
import {
  defaultSlackClientFactory,
  defaultAccountSlackClientFactory,
  type AccountSlackClientFactory,
  isSlackBotUser,
  SlackApiError,
  type AccountIntegrationRow,
  type SlackClient,
  type SlackClientFactory,
  type SlackUser,
  flattenSlackBindingContext,
} from "./client";
import { tryEmailAutoMatch, lookupIdentity } from "./identity";
import {
  claimSlackRosterBindings,
  completeSlackRosterBindings,
  failSlackRosterBindings,
  heartbeatSlackRosterBindings,
  loadSlackAccountIntegration,
  mergeSlackBinding,
  rearmSlackRosterBindings,
  type SlackRosterBindingAuthority,
} from "./provider-storage";

/** Reserved alias for the coordinator — a role name by any other name. */
const RESERVED_COORDINATOR_ALIAS = "unc";

/** `users.list` is Tier 2 (~20 req/min); one page per 3s stays comfortably under. */
const PAGE_DELAY_MS = 3_000;

/** 200 is the documented `users.list` maximum. */
const PAGE_SIZE = 200;

/**
 * Hard stop on a single pass. 400 pages ≈ 80k users. A workspace larger than
 * that gets a truncated-but-logged result rather than an unbounded walk — the
 * cap is announced, never silent.
 */
const DEFAULT_MAX_PAGES = 400;

/**
 * A `running` scan whose HEARTBEAT is older than this is assumed dead.
 *
 * The walk bumps `rosterScanStartedAt` every page, so this is "no progress for
 * 30 minutes", not "started 30 minutes ago". A fixed deadline could not work: a
 * 400-page walk is ~20 minutes at the polite page delay before any rate
 * limiting, and the client honours `Retry-After` (up to 60s, three times) per
 * page on Tier-2 429s — so a rate-limited large workspace routinely runs
 * longer than any deadline worth setting, and a second instance stealing the
 * claim would discard the whole walk on every attempt.
 */
export const STALE_RUNNING_MS = 30 * 60_000;

/**
 * Minimum role-name length for PREFIX matching. Exact matching is unconditional.
 *
 * This repo's own roles include `ts`, `ui`, `be`, `qa`. In a 50k-person
 * workspace `be` prefix-matches every ben, beth and becky — thousands of
 * warnings, and the one that matters (`@tech-team` shadowing `tech`) drowns.
 * A two-letter name is also where prefix shadowing is least likely to be real:
 * the composer needs a distinctive stem before autocomplete narrows to anything.
 *
 * Three, not four: `dev` is a common role name and `@dev-team` shadowing it is
 * precisely the true positive this check exists for.
 */
const MIN_PREFIX_ROLE_LENGTH = 3;

/** Cap on stored warnings; the remainder is counted, not dropped silently. */
const MAX_STORED_WARNINGS = 50;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface WorkspaceName {
  name: string;
  kind: "user" | "usergroup";
}

/**
 * Pure collision check.
 *
 * `reserved` are unc role names (plus `unc`); `names` are workspace
 * users/groups. Both are compared lowercased. A workspace name that *starts
 * with* a role name shadows it in autocomplete, so it is reported too — with
 * `match: 'prefix'`, not as a lesser finding.
 */
export function computeRoleNameCollisions(
  reserved: readonly string[],
  names: readonly WorkspaceName[],
): SlackRosterWarning[] {
  const reservedLower = [...new Set(reserved.map((r) => r.trim().toLowerCase()))].filter(Boolean);
  const seen = new Set<string>();
  const warnings: SlackRosterWarning[] = [];

  for (const entry of names) {
    const workspaceName = entry.name.trim().toLowerCase();
    if (!workspaceName) continue;
    for (const roleName of reservedLower) {
      if (!workspaceName.startsWith(roleName)) continue;
      const match = workspaceName === roleName ? "exact" : "prefix";
      if (match === "prefix" && roleName.length < MIN_PREFIX_ROLE_LENGTH) continue;
      const key = `${roleName}|${workspaceName}|${entry.kind}|${match}`;
      if (seen.has(key)) continue;
      seen.add(key);
      warnings.push({ roleName, workspaceName, kind: entry.kind, match });
    }
  }

  // Exact matches first, then alphabetical — a deterministic order so a stored
  // warning list only changes when the workspace does.
  return warnings.sort(
    (a, b) =>
      Number(a.match === "prefix") - Number(b.match === "prefix") ||
      a.roleName.localeCompare(b.roleName) ||
      a.workspaceName.localeCompare(b.workspaceName),
  );
}

export interface RosterScanResult {
  /** Capped at {@link MAX_STORED_WARNINGS}; the rest are counted in `warningsOverflow`. */
  warnings: SlackRosterWarning[];
  warningsOverflow: number;
  /** Workspace names considered (users + groups), not a stored roster. */
  nameCount: number;
  pages: number;
  truncated: boolean;
}

export interface WorkspaceRosterSnapshot {
  names: WorkspaceName[];
  nameCount: number;
  pages: number;
  truncated: boolean;
}

/** Load one workspace roster snapshot for every binding in an integration pass. */
export async function loadWorkspaceRosterSnapshot(
  client: SlackClient,
  botUserId: string,
  teamId: string | undefined,
  onPage: (pages: number) => Promise<void>,
  opts: {
    sleep?: (ms: number) => Promise<void>;
    maxPages?: number;
    beforeAttempt?: () => Promise<void>;
    onMember?: (member: SlackUser) => Promise<void>;
  } = {},
): Promise<WorkspaceRosterSnapshot> {
  const sleep = opts.sleep ?? defaultSleep;
  const maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
  const users = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  let truncated = false;
  for (;;) {
    await opts.beforeAttempt?.();
    const page = await client.usersList(
      { cursor, limit: PAGE_SIZE, teamId },
      { beforeAttempt: opts.beforeAttempt },
    );
    pages += 1;
    for (const member of page.members) {
      if (member.id === botUserId || isSlackBotUser(member) || member.deleted === true) continue;
      await opts.onMember?.(member);
      if (member.name) users.add(member.name.toLowerCase());
      if (member.profile?.display_name) users.add(member.profile.display_name.toLowerCase());
    }
    await onPage(pages);
    if (!page.nextCursor) break;
    if (pages >= maxPages) {
      truncated = true;
      break;
    }
    cursor = page.nextCursor;
    await sleep(PAGE_DELAY_MS);
  }
  const groups = new Set<string>();
  await opts.beforeAttempt?.();
  for (const group of await client.usergroupsList(
    { teamId },
    { beforeAttempt: opts.beforeAttempt },
  )) {
    if (group.handle) groups.add(group.handle.toLowerCase());
    if (group.name) groups.add(group.name.toLowerCase());
  }
  const names: WorkspaceName[] = [
    ...[...users].map((name): WorkspaceName => ({ name, kind: "user" })),
    ...[...groups].map((name): WorkspaceName => ({ name, kind: "usergroup" })),
  ];
  return { names, nameCount: names.length, pages, truncated };
}

export async function scanWorkspaceRoster(
  client: SlackClient,
  opts: {
    reserved: readonly string[];
    /** Excluded from the walk — the app collides with its own reserved alias. */
    botUserId: string;
    /** Supplied only for an org-wide (Grid) install; `users.list` requires it there. */
    teamId?: string;
    sleep?: (ms: number) => Promise<void>;
    maxPages?: number;
    /** Called after each page — the claim heartbeat. Failure must not abort the walk. */
    onPage?: (pages: number) => Promise<void>;
  },
): Promise<RosterScanResult> {
  const snapshot = await loadWorkspaceRosterSnapshot(
    client,
    opts.botUserId,
    opts.teamId,
    opts.onPage ?? (() => Promise.resolve()),
    { sleep: opts.sleep, maxPages: opts.maxPages },
  );
  const allWarnings = computeRoleNameCollisions(opts.reserved, snapshot.names);
  return {
    // Exact matches sort first, so the cap sheds the least interesting tail.
    warnings: allWarnings.slice(0, MAX_STORED_WARNINGS),
    warningsOverflow: Math.max(0, allWarnings.length - MAX_STORED_WARNINGS),
    nameCount: snapshot.nameCount,
    pages: snapshot.pages,
    truncated: snapshot.truncated,
  };
}

export interface RosterScanDeps {
  clientFactory?: SlackClientFactory;
  accountClientFactory?: AccountSlackClientFactory;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  log?: (message: string) => void;
  maxPages?: number;
  lease?: SlackHousekeepingLease;
}

/** Run one claimed installation and preserve a fresh binding heartbeat until its stale deadline. */
export async function runRosterScanForInstallation(
  db: AppDb,
  installationId: string,
  deps: RosterScanDeps = {},
): Promise<Date | null> {
  const installation = await loadSlackAccountIntegration(db, installationId);
  if (installation?.disabledAt !== null) return null;
  await scanOneAccountIntegration(db, installation, deps);
  const rows = await db
    .select({
      state: slackProjectBindingSettings.rosterScanState,
      startedAt: slackProjectBindingSettings.rosterScanStartedAt,
    })
    .from(projectIntegrations)
    .innerJoin(
      slackProjectBindingSettings,
      eq(slackProjectBindingSettings.projectIntegrationId, projectIntegrations.id),
    )
    .where(
      and(
        eq(projectIntegrations.accountIntegrationId, installationId),
        isNull(projectIntegrations.disabledAt),
        inArray(slackProjectBindingSettings.rosterScanState, ["pending", "running"]),
      ),
    );
  const now = deps.now?.() ?? new Date();
  const deadlines = rows.map((row) =>
    row.state === "pending" || row.startedAt === null
      ? now
      : new Date(row.startedAt.getTime() + STALE_RUNNING_MS),
  );
  return deadlines.length === 0
    ? null
    : new Date(Math.min(...deadlines.map((date) => date.getTime())));
}

/** A workspace identity scan has no project dependency and persists no roster. */
async function scanInstallationIdentityRoster(
  db: AppDb,
  installation: AccountIntegrationRow,
  deps: RosterScanDeps,
): Promise<void> {
  const client = (deps.accountClientFactory ?? defaultAccountSlackClientFactory)(installation);
  await deps.lease?.beforeAttempt();
  const authTest = await client.authTest({ beforeAttempt: deps.lease?.beforeAttempt });
  const maxPages = deps.maxPages ?? DEFAULT_MAX_PAGES;
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < maxPages; pageNumber++) {
    await deps.lease?.beforeAttempt();
    const page = await client.usersList(
      {
        cursor,
        limit: PAGE_SIZE,
        teamId: authTest.is_enterprise_install ? installation.externalWorkspaceId : undefined,
      },
      { beforeAttempt: deps.lease?.beforeAttempt },
    );
    for (const member of page.members) {
      const existing = await lookupIdentity(db, {
        accountId: installation.accountId,
        provider: "slack",
        externalWorkspaceId: installation.externalWorkspaceId,
        externalUserId: member.id,
      });
      if (existing) await resumeSlackIdentityHolds(db, existing);
      else
        await tryEmailAutoMatch(db, {
          integration: installation,
          slackUser: member,
          authTest,
          authority: {
            fence: {
              accountIntegrationId: installation.id,
              accountId: installation.accountId,
              lifecycleRevision: installation.lifecycleRevision,
              accessRevision: installation.accessRevision,
            },
            lease: deps.lease,
          },
        });
    }
    if (!page.nextCursor) return;
    if (pageNumber + 1 === maxPages) {
      deps.log?.("roster_identity_scan_truncated");
      return;
    }
    cursor = page.nextCursor;
    await (deps.sleep ?? defaultSleep)(PAGE_DELAY_MS);
  }
}

export async function scanOneAccountIntegration(
  db: AppDb,
  integration: AccountIntegrationRow,
  deps: RosterScanDeps = {},
  claimedAt = deps.now?.() ?? new Date(),
): Promise<boolean> {
  const log = deps.log ?? (() => undefined);
  const clientFactory = deps.clientFactory ?? defaultSlackClientFactory;
  const staleBefore = new Date(claimedAt.getTime() - STALE_RUNNING_MS);
  const candidates = await db
    .select({
      binding: projectIntegrations,
      settings: slackProjectBindingSettings,
      project: projects,
    })
    .from(projectIntegrations)
    .innerJoin(
      slackProjectBindingSettings,
      eq(slackProjectBindingSettings.projectIntegrationId, projectIntegrations.id),
    )
    .innerJoin(projects, eq(projects.id, projectIntegrations.projectId))
    .where(
      and(
        eq(projectIntegrations.accountIntegrationId, integration.id),
        isNull(projectIntegrations.disabledAt),
        or(
          // `error` stays claimable: the installation retry that follows a failed walk must rescan it.
          inArray(slackProjectBindingSettings.rosterScanState, ["pending", "error"]),
          and(
            eq(slackProjectBindingSettings.rosterScanState, "running"),
            or(
              isNull(slackProjectBindingSettings.rosterScanStartedAt),
              lte(slackProjectBindingSettings.rosterScanStartedAt, staleBefore),
            ),
          ),
        ),
      ),
    );
  const authorities: SlackRosterBindingAuthority[] = candidates.map((row) => ({
    bindingId: row.binding.id,
    bindingRevision: row.binding.bindingRevision,
    projectId: row.project.id,
  }));
  if (authorities.length === 0) {
    const [liveBinding] = await db
      .select({ id: projectIntegrations.id })
      .from(projectIntegrations)
      .where(
        and(
          eq(projectIntegrations.accountIntegrationId, integration.id),
          isNull(projectIntegrations.disabledAt),
        ),
      )
      .limit(1);
    if (liveBinding) return false;
    await scanInstallationIdentityRoster(db, integration, deps);
    return true;
  }
  const installationFence = {
    accountIntegrationId: integration.id,
    accountId: integration.accountId,
    lifecycleRevision: integration.lifecycleRevision,
    accessRevision: integration.accessRevision,
  };
  const claimedIds = await claimSlackRosterBindings(
    db,
    installationFence,
    authorities,
    claimedAt,
    staleBefore,
    deps.lease,
  );
  const held = new Map<string, SlackBindingContext>();
  for (const row of candidates) {
    if (!claimedIds.has(row.binding.id)) continue;
    held.set(row.binding.id, {
      integration,
      binding: mergeSlackBinding(row.binding, row.settings),
      project: row.project,
    });
  }
  const first = held.values().next().value;
  if (!first) return false;

  let heldSince = claimedAt;
  const heldAuthorities = () => authorities.filter((authority) => held.has(authority.bindingId));
  const heartbeat = async (): Promise<void> => {
    if (held.size === 0) return;
    const beatAt = deps.now?.() ?? new Date();
    const liveIds = await heartbeatSlackRosterBindings(
      db,
      installationFence,
      heldAuthorities(),
      heldSince,
      beatAt,
      deps.lease,
    );
    for (const bindingId of held.keys()) if (!liveIds.has(bindingId)) held.delete(bindingId);
    heldSince = beatAt;
  };

  try {
    const runtime = flattenSlackBindingContext(first);
    const client = withSlackExternalClient(
      db,
      integration,
      "slack_housekeeping",
      clientFactory(runtime),
      {
        workKind: "account_integrations",
        workId: integration.id,
        leaseToken: deps.lease?.token ?? claimedAt.toISOString(),
        firstFailedAt: integration.rosterRetryFirstFailedAt,
        now: deps.now?.(),
      },
    );
    await deps.lease?.beforeAttempt();
    const authTest = await client.authTest({ beforeAttempt: deps.lease?.beforeAttempt });
    const snapshot = await loadWorkspaceRosterSnapshot(
      client,
      authTest.user_id,
      authTest.is_enterprise_install ? integration.externalWorkspaceId : undefined,
      heartbeat,
      {
        sleep: deps.sleep,
        maxPages: deps.maxPages,
        beforeAttempt: deps.lease?.beforeAttempt,
        onMember: async (member) => {
          const existing = await lookupIdentity(db, {
            accountId: runtime.accountId,
            provider: "slack",
            externalWorkspaceId: runtime.externalWorkspaceId,
            externalUserId: member.id,
          });
          if (existing) await resumeSlackIdentityHolds(db, existing);
          else
            await tryEmailAutoMatch(db, {
              integration: runtime,
              slackUser: member,
              authTest,
              authority: { fence: installationFence, lease: deps.lease },
            });
        },
      },
    );
    const projectIds = [...new Set([...held.values()].map((context) => context.project.id))];
    const roleRows =
      projectIds.length === 0
        ? []
        : await db
            .select({ projectId: roles.projectId, name: roles.name })
            .from(roles)
            .where(and(inArray(roles.projectId, projectIds), isNull(roles.deletedAt)));
    const rolesByProject = new Map<string, string[]>();
    for (const row of roleRows) {
      rolesByProject.set(row.projectId, [...(rolesByProject.get(row.projectId) ?? []), row.name]);
    }
    const results = [...held].map(([bindingId, context]) => {
      const warnings = computeRoleNameCollisions(
        [RESERVED_COORDINATOR_ALIAS, ...(rolesByProject.get(context.project.id) ?? [])],
        snapshot.names,
      );
      return {
        bindingId,
        warnings: warnings.slice(0, MAX_STORED_WARNINGS),
        overflow: Math.max(0, warnings.length - MAX_STORED_WARNINGS),
      };
    });
    const completedAt = deps.now?.() ?? new Date();
    if (results.length > 0)
      await completeSlackRosterBindings(
        db,
        installationFence,
        heldAuthorities(),
        heldSince,
        {
          completedAt,
          truncated: snapshot.truncated,
          results,
        },
        deps.lease,
      );
    log(
      `roster scan for account integration ${integration.id}: ${String(snapshot.pages)} page(s), ${String(snapshot.nameCount)} names, ${String(held.size)} binding(s)`,
    );
  } catch (error) {
    if (error instanceof SlackHousekeepingLeaseLostError) throw error;
    const code = error instanceof SlackApiError ? error.code : "provider_call_failed";
    const failedAt = deps.now?.() ?? new Date();
    if (held.size > 0)
      await failSlackRosterBindings(
        db,
        installationFence,
        heldAuthorities(),
        heldSince,
        failedAt,
        code,
        deps.lease,
      );
    log(`roster scan for account integration ${integration.id} failed: ${code}`);
    if (deps.lease) throw error;
  }
  return true;
}

/**
 * Re-arm every binding of a project, e.g. after a role is created or renamed.
 *
 * The collision check answers "does any workspace name shadow one of THIS
 * project's role names?", so its answer expires when the role set changes.
 * Without this a project that scanned clean silently goes dirty and nobody
 * learns until a human's `@tech` mention fails to reach unc.
 */
export async function rearmRosterScansForProject(db: AppDbOrTx, projectId: string): Promise<void> {
  const rows = await db
    .select({ id: projectIntegrations.id })
    .from(projectIntegrations)
    .where(eq(projectIntegrations.projectId, projectId));
  for (const row of rows) await requestRosterScan(db, row.id);
}

/**
 * `subteam_created` / `subteam_updated` — a user group changed (W8d).
 *
 * The collision check is POINT-IN-TIME: it answers "does any workspace name
 * shadow one of this project's role names?" against the groups that existed when
 * it ran. A `@qa` or `@be` group created after binding silently turns role
 * addressing into a ping at humans — next to a `done` badge — and nobody learns
 * until a mention fails to reach unc. So a usergroup change expires the answer.
 *
 * ONE conditional statement, not read-then-write. `subteam_updated` also fires
 * for membership edits, so an admin adding twenty people emits twenty events;
 * `WHERE roster_scan_state <> 'pending'` makes all but the first a no-op, and it
 * cannot race the scanner's `pending → running` claim the way a read followed by
 * an unconditional `requestRosterScan` could. An event that lands while a walk is
 * RUNNING does re-arm: that walk's answer predates the change, and the claim
 * guard (`stillOurs`) means it can no longer write its stale warnings.
 *
 * Scoped to the binding the event was delivered to — one integration, one
 * workspace, no cross-workspace lookup.
 */
export async function handleUsergroupChangeEvent(
  db: AppDb,
  opts: { integration: AccountIntegrationRow },
): Promise<{ rearmed: boolean }> {
  if (opts.integration.disabledAt != null) return { rearmed: false };
  const rows = await db
    .select({
      bindingId: projectIntegrations.id,
      bindingRevision: projectIntegrations.bindingRevision,
      projectId: projectIntegrations.projectId,
    })
    .from(projectIntegrations)
    .innerJoin(
      slackProjectBindingSettings,
      eq(slackProjectBindingSettings.projectIntegrationId, projectIntegrations.id),
    )
    .where(
      and(
        eq(projectIntegrations.accountIntegrationId, opts.integration.id),
        isNull(projectIntegrations.disabledAt),
        ne(slackProjectBindingSettings.rosterScanState, "pending"),
      ),
    );
  if (rows.length === 0) return { rearmed: false };
  const rearmed = await rearmSlackRosterBindings(
    db,
    {
      accountIntegrationId: opts.integration.id,
      accountId: opts.integration.accountId,
      lifecycleRevision: opts.integration.lifecycleRevision,
      accessRevision: opts.integration.accessRevision,
    },
    rows,
  );
  return { rearmed };
}

/**
 * The re-arm write. Clears the previous run's OUTPUT as well as its state:
 * leaving stale warnings and a stale error next to a `pending` badge is how a
 * status panel tells an admin the workspace is dirty when the scan that said so
 * has been superseded.
 */
/** Re-arm a scan unconditionally (admin action). Never runs the walk inline. */
export async function requestRosterScan(db: AppDbOrTx, integrationId: string): Promise<boolean> {
  const [row] = await db
    .select({
      bindingId: projectIntegrations.id,
      bindingRevision: projectIntegrations.bindingRevision,
      projectId: projectIntegrations.projectId,
      accountIntegrationId: projectIntegrations.accountIntegrationId,
    })
    .from(projectIntegrations)
    .where(and(eq(projectIntegrations.id, integrationId), isNull(projectIntegrations.disabledAt)))
    .limit(1);
  if (!row) return false;
  const installation = await loadSlackAccountIntegration(db, row.accountIntegrationId);
  if (!installation) return false;
  return rearmSlackRosterBindings(
    db,
    {
      accountIntegrationId: installation.id,
      accountId: installation.accountId,
      lifecycleRevision: installation.lifecycleRevision,
      accessRevision: installation.accessRevision,
    },
    [row],
    true,
  );
}
