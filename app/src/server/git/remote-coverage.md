# Remote coverage handoff

The opt-in API is server only. No project, task, hook or Forge route switches implicitly. See [Remote hook integration and cutover](remote-hook-cutover.md) for hook wiring, offline evidence and deployment.

- Release app and runtime together at protocol 36. Quiesce v35 jobs, sockets, app replicas and in-flight App and bot refreshes before any v36 writes. Resume only matched v36 peers. Do not roll back old readers over new bot or App capability JSON. Refresh existing bots for direct membership deadlines and generation-bound write evidence. Refresh App installations for installation permissions.
- Before enabling remote callers, schedule recurring installation refreshes through syncInstallation, including idle installations. Refresh well before the 24-hour permission deadline to allow retries. Reconciliation settles pending generations; it does not refresh quiet installations periodically. Check the stored permission timestamp (permissionsCheckedAt or checkedAt), not coverageSyncedAt: contention can defer the permission update. Stale evidence removes the App from selection.
- For setup use only the staged router described below. It checks actor admission before provider work and at socket dispatch. On save, confirm the server-held proof with membership locked before project ownership, then confirm again after setup writes to catch expiry during lock waits.
- If setup returns git_pat_refresh_required, the GitLab membership deadline is earlier than the account PAT records. Have an account admin refresh the PAT before retrying setup. Do not retry with another credential or publish new coverage from setup.
- Replace scalar connectionReadySql and resolveProjectConnections projections with remoteConnections, keyed by owner and remote. It projects credential readiness and stored default-branch rules independently. See the remote branch-rule APIs in the cutover guide. Never write remote observations to project_branch_rules. SSH needs a pinned attached repository but no extra automation read; sshReady ignores only missing credentials.
- Replace resolveGitCredential and readProjectPat fallbacks in fetch, spawn, push and renewal with prepareRemoteCredential, retaining its original anchor. Retain the linked user fence and permission grant. The caller opens a READ COMMITTED transaction, calls assertRemoteCredential first and keeps that transaction open through the synchronous send. For runtime integration split lockRemoteCoverage and finishRemoteFence around runtime admission as in the remote provider fence, retaining key and user checks. Never send from preparation alone. Only renew the same App operation. Do not enable transport until immutable path, redirect and store guards cover retry and cleanup.
- Replace createGitProviderForProject only for admitted reads via createRemoteProvider. Keep webhook admin preparation separate. Hook teardown, write dispatch, existing journals and Forge need repository-specific authority before cutover. No automatic Connect. Remove project PATs, scalar grants and repository checks only after all consumers and retained work migrate.

## Enable pinned SSH after the stopped cutover

Keep general ingress closed and config edits frozen until these checks pass. Drain old jobs, runtime sockets, app replicas and in-flight credential refreshes; stop the old runtimes so their in-memory SSH jobs cannot resume. Before backfill and again before reopening, require no rows:

```sql
SELECT id, state
FROM git_push_requests
WHERE origin = 'ssh' AND state IN ('dispatching', 'awaiting_result', 'running');
```

Before migration, capture the affirmative rows in `project_branch_rules` (project, provider, URL and branch). Keep the affected lane closed until every saved affirmative is accounted for against the exact migrated remote and branch, remains readable at admission and both send fences, and cannot be overwritten by a sibling route. Never use a default or unrelated route's rule as a substitute.

```sql
SELECT project_id, git_provider, repo_url, branch
FROM project_branch_rules
WHERE requires_signed_commits
ORDER BY project_id, branch;
```

From `app/`, with the stopped deployment's database and app-secret keyring configured, apply the schema and run the offline cutover with a protected, fresh manifest. Save the baseline from the first preflight and reuse it when resuming an interrupted apply.

```sh
pnpm db:migrate
pnpm exec tsx scripts/git-backfill.ts preflight "$MANIFEST"
# Set BASELINE to the baseline printed by preflight.
pnpm exec tsx scripts/git-backfill.ts apply "$MANIFEST" "$BASELINE" --fenced-and-cutover-ready
pnpm exec tsx scripts/git-backfill.ts verify "$MANIFEST" "$BASELINE"
```

With writers still held, check for missing or invalid pins. Include active repository tasks and any retained writable coordinator checkout that could still request SSH. Settled history without an executable checkout does not need an attached remote. Require no rows; do not enable a legacy scalar lane to work around missing pins.

```sql
SELECT t.id, t.project_id, t.remote_id
FROM tasks t
JOIN projects p ON p.id = t.project_id
LEFT JOIN task_states s ON s.task_id = t.id
WHERE (
  ((t.delivery_code = 'required' OR t.code_target IS NOT NULL)
   AND s.phase IS DISTINCT FROM 'closed' AND t.error_archived_at IS NULL)
  OR EXISTS (
    SELECT 1 FROM agents a
    WHERE a.task_id = t.id AND a.wire_name = 'coordinator'
      AND a.runtime_id IS NOT NULL AND a.worktree_path <> ''
      AND a.execution_repo->>'kind' = 'git'
      AND a.execution_repo->>'readOnly' = 'false'
      AND a.execution_repo->'verifiedOwner' IS NOT NULL
  )
)
AND NOT EXISTS (
  SELECT 1 FROM project_git_remotes r
  WHERE r.id = t.remote_id AND r.account_id = p.account_id AND r.project_id = t.project_id
    AND r.state = 'attached' AND r.forge_repo_id IS NOT NULL
);
```

Start only matching protocol-36 app and runtime peers behind the hold. Expose runtime WebSockets and an authenticated operator-only allowlist for the three refresh procedures below. Reject general traffic, direct access to the app listener and mixed tRPC batches; do not merely hide the SSH button. Keep ordinary integration and grant changes frozen. Save this worklist after backfill so it includes migrated PATs, unhealthy integrations and ungranted integrations:

```sql
SELECT account_id, id, provider, lifecycle_revision, access_revision,
       health_checked_at, health_error, config->>'refreshSeq' AS refresh_seq,
       COALESCE(config #>> '{capabilities,permissionsCheckedAt}',
                config #>> '{capabilities,checkedAt}') AS permissions_checked_at
FROM account_integrations
WHERE provider IN ('github_app', 'gitlab_bot', 'git_pat')
  AND disabled_at IS NULL AND teardown_pending_at IS NULL
ORDER BY account_id, provider, id;
```

For each worklist row, an account admin invokes the existing refresh action or makes an authenticated `POST /api/trpc/<procedure>` with content type `application/json` and body `{"json":{...}}`:

| Provider    | Procedure                          | Input                                                               |
| ----------- | ---------------------------------- | ------------------------------------------------------------------- |
| GitHub App  | `accountGithubApp.refreshCoverage` | `integrationId`                                                     |
| GitLab bot  | `accountGitlabBot.refresh`         | `integrationId`                                                     |
| Account PAT | `accountGitPat.refresh`            | `accountId`, `integrationId`, `lifecycleRevision`, `accessRevision` |

Record successful full-scan responses and re-run the inventory. Check the same integration IDs, accounts, provider and access revisions; credential refresh can change lifecycle revisions. For App, require a non-suspended response and a permissions timestamp advanced past the saved value and staged startup. For bot and PAT, require ordinary success, a greater refresh sequence, a post-start health timestamp and no health error. A generic timestamp alone does not prove a complete scan. A denial, suspension, partial result or failure keeps ingress closed until a full successful retry. If denial persists (even if it correctly recorded a replacement), keep ingress closed until the **reconcile-denied-observers** per-route completion and audited retirement workflow is available. Do not remove an inventoried observer or manipulate SQL to pass reconciliation.

After all required scans are accounted for, recheck pins and active requests and enumerate blocked routes:

```sql
SELECT account_id, project_id, id, repository_conflict_revision
FROM project_git_remotes
WHERE state = 'attached' AND repository_conflict_revision IS NOT NULL
ORDER BY account_id, project_id, id;
```

Reopening general ingress does not unblock routes with a conflict revision. A route without an observation after completed reconciliation is unobserved, not a failed reconciliation; it does not need an automation grant to use a verified pinned SSH checkout.

## Project settings and creation handoff

The protected projectRemotesRouter in trpc/routers/project-remotes.ts is deliberately absent from appRouter. Mount as projectRemotes **only at coordinated offline cutover**. No feature flag, scalar Git mirror, warmup, branch cache, automatic hook or Forge activation. Project setup inserts the verified origin before createOnboardingManagerTasks so createTaskWithLifecycle pins each seeded Code task and its base in that transaction. No Git leaves seeds unpinned.

- Replace project.repositoryCoverage (including useRepositoryCoverage, Git-step queries and all invalidations, including integration/access changes) with coverage({accountId, repoUrl, projectId?}). Use ready, kind, integrationId, label and problems. Discovery is not proof. For ordinary ProjectCreateForm and repository settings remove PAT sealing, token controls and credential assertions. Use probe with the same arguments; include projectId only for attaching. Show Integrations for uncovered/tied URLs. Pass the entire returned preview unchanged (repoUrl, origin, gitProvider, forgeRepoId, defaultBranch). Discard on URL change or conflict. Save repeats verification; never reconstruct server handles.
- createForAccount({accountId, slug, description?, memoryEnabled?, defaultKinds?, playbookIds?, preview?}) returns {id, slug, accountId}. Omit preview for no Git. On successful create refetch project metadata and settings. Do not retry a completed setup on a lost response: refresh onboarding status/project list.
- First run only: keep the current screens. Use coverage to populate the existing App/bot selection (kind and integrationId must match); never auto-select a PAT instead. Flush sources, draft.source, integrationId and URL. Use the **revision returned by that flush**, not a captured render revision, in probeOnboarding({accountId, repoUrl, step:"git", revision, gitToken?}). Only the PAT source sends the staged sealed token. Skip → Back may still have connectRepository false at Git. After success save connectRepository true and advance to Project against the flushed revision. Probe again with step:"project" and current saved revision, then createOnboarding with the creation fields, that revision, exact Project preview and same sealed gitToken for PAT only. Skip sets connectRepository false and submits neither token nor preview. Refresh stale progress, never retry against a newer draft automatically. Only PRECONDITION_FAILED with repository_runtime_required signals reconnect, not PAT denial/expiry (BAD_REQUEST); keep the user on Git for correction. The token stays in memory only. Re-read bootstrap status after completion.
- Merge list({accountId}) / get({accountId, projectId}) by projectId with non-Git project metadata. Use defaultRemoteId (null = no Git), attached remotes and their own connection; show non-attached states for recovery only. Send accountId, projectId and returned version on all edits. add takes preview and name (required after first). setDefault, updateBranch (+defaultBranch), removalPreflight and remove take remoteId. Preflight blockers are advisory; switch default first if others remain. Refetch both views on successful write, projectChanged or conflict. Never retarget. Do not invalidate pinned work on a default change.
- Remove scalar project.probeRepository, repositoryCoverage, createForAccount and project.update Git fields/side effects, project token reads/projections and secret writes together. Keep non-Git updates, branch naming and author preferences. Convert e2e fixtures separately. **Do not mount updateBranch** until the runtime verifies branch existence against the exact pinned repository and settlement fences that proof. Syntax and credential checks alone are not sufficient.

### Release blockers

Stop intake, drain with old consumers and stop workers. Run app/scripts/task-repository-preflight.sql before checkpoint and after backfill. Require all counts zero, including missing_bases, before resume. Establish reachable bases from frozen evidence for the pinned repository (PR target or goal source where applicable), never later defaults. Keep unverifiable history blocked. Verify seeded task pins. Require remote-aware execution, policy, task setup, hook reconciliation and Forge consumers. All claim writers (including linked execution/resume, cleanup and provider queues) must lock project before remote/task and recheck attachment; do not enable removal until then. Scoped journals must replace conservative project/account blockers. No intermediate retirement commits or background teardown from settings. Gate **both project and organization hard deletion** before irreversible work until hook teardown and runtime cleanup use every remote (including non-default) and retained cleanup authority. Do not cascade away unresolved ownership.
