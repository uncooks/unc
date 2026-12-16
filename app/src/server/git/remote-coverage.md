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

### Stopped database access

Keep general ingress closed and config edits frozen until these checks pass.
Drain old jobs, runtime sockets, app replicas and in-flight credential refreshes;
stop the old runtimes so their in-memory SSH jobs cannot resume. Take compatible
database and runtime-volume backups and retain the keyring and account custody.

Choose a protected host working directory for evidence, commands and output.
Keep it outside version control and use a new directory so redirections cannot
reuse files with weaker permissions. Stop if any command fails; do not treat a
partial output file as evidence.

```sh
umask 077
CUTOVER_DIR="$(realpath "$(mktemp -d)")"
```

Set up exactly one command group for the shell running the cutover. All SQL
blocks in this runbook are read-only: to run one, paste it into
`cutover_sql` using a quoted here-document, or save it in the private
directory and run `cutover_sql < "$CUTOVER_DIR/query.sql"`. Redirect stdout to
a protected file if the query is evidence to retain. Do not copy DB secrets
into shell arguments or publish a database port.

**Supplied Compose stacks.** Work from the checkout root on the Docker daemon
host. Use the existing project, env file and any overlays used by the
deployment; insert additional `-f` arguments in `base_compose` in the same
order throughout. Set `BASE_COMPOSE=docker-compose.prod.yml` for production
or `BASE_COMPOSE=docker-compose.yml` for evaluation. Pin `UNC_VERSION` to the
matched cutover release; the `app` and `migrate` services use that app image.
Keep `db` running and healthy and the serving `app` stopped after draining.
The one-shot app replaces its normal entrypoint with tsx and receives the
configured keyring and `DATABASE_URL` on the private Compose network; it
does not start an HTTP server or its dependencies. The supplied `migrate`
service runs the schema migration without starting app writers. If you use
the bundled runtime, stop it after draining with
`base_compose --profile runtime stop runtime`; stop external runtime peers
through their own service manager.

```sh
base_compose() { docker compose -f "$BASE_COMPOSE" "$@"; }
cutover_tsx() {
  base_compose run --rm --no-deps -T --entrypoint /app/node_modules/.bin/tsx app "$@"
}
cutover_migrate() { base_compose run --rm --no-deps -T migrate; }
cutover_sql() {
  base_compose exec -T db sh -ec '
    PGPASSWORD="$POSTGRES_PASSWORD" exec psql -X -v ON_ERROR_STOP=1 \
      -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"
  '
}
base_compose stop app
```

**Native app.** Work from `app/`. Use the intended deployment DB and the
original app-secret keyring and KBS custody from its protected environment.
Stop the serving app and configure libpq (such as a protected service and
password file) for `psql` to connect to the **same** database as
`DATABASE_URL`.

```sh
cutover_tsx() { pnpm exec tsx "$@"; }
cutover_migrate() { pnpm db:migrate; }
cutover_sql() { psql -X -v ON_ERROR_STOP=1; }
```

### Capture, migrate and transfer

Before backfill and again before reopening, require no rows from `cutover_sql`:

```sql
SELECT id, state
FROM git_push_requests
WHERE origin = 'ssh' AND state IN ('dispatching', 'awaiting_result', 'running');
```

Before migration, record the complete **legacy scalar** affirmative source set with
`cutover_sql`:

```sql
SELECT p.account_id, r.project_id, r.git_provider, r.repo_url, r.branch,
       to_char(r.checked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS checked_at
FROM project_branch_rules r JOIN projects p ON p.id = r.project_id
WHERE r.requires_signed_commits IS TRUE
ORDER BY r.project_id, r.branch;
```

Build a protected `$CUTOVER_DIR/originals.json` array with one record per row: `accountId`,
`projectId`, `gitProvider`, `repoUrl` (the exact saved string), `branch`,
`checkedAt` (the UTC string above) and `forgeRepoId` (string). The ID must come from authenticated original repository
evidence that binds this legacy rule to the same repository at observation, such
as a retained verified repository snapshot with that immutable ID and route.
A fresh path lookup alone cannot prove the original ID: a replacement can reuse
the path. If original evidence is absent, contradictory or ambiguous, do not
invent an ID or open SSH. Record who validated the evidence and keep the source
receipts alongside the protected file. An empty scalar set uses `[]`, even when attached
remotes have signing requirements.

Capture also locks the remote routes and rule table when that storage exists.
It automatically records all attached true rules, including non-default remotes
and branches, with their stored remote and repository IDs. No manual entries
for these rules are needed. Keep this capture immutable; preflight rejects
changes to the attached set. If storage is not yet installed the attached set
is empty.

Capture under the writer hold **before** applying the schema. For both
command groups the input redirection is on the host: `/dev/stdin` is read by
the one-shot process, not a path to a host file inside a container. Do not
copy evidence into the app image or mount it for these stopped commands.

```sh
cutover_tsx scripts/git-signed-policy-cutover.ts capture /dev/stdin --writers-stopped \
  < "$CUTOVER_DIR/originals.json" > "$CUTOVER_DIR/capture.json"
cutover_migrate
```

Choose one entry path for the database:

- **Legacy conversion (unmoved destination):** set `MANIFEST` to the host
  path to the protected, fresh manifest (for example
  `$CUTOVER_DIR/manifest.json`). Save the first preflight output and reuse the
  same manifest and baseline to resume interrupted apply; do not take a new
  preflight after conversion has begun.

  ```sh
  cutover_tsx scripts/git-backfill.ts preflight /dev/stdin \
    < "$MANIFEST" > "$CUTOVER_DIR/manifest-preflight.json"
  BASELINE="$(jq -er '.baseline' "$CUTOVER_DIR/manifest-preflight.json")"
  cutover_tsx scripts/git-backfill.ts apply /dev/stdin "$BASELINE" --fenced-and-cutover-ready \
    < "$MANIFEST" > "$CUTOVER_DIR/manifest-apply.json"
  cutover_tsx scripts/git-backfill.ts verify /dev/stdin "$BASELINE" \
    < "$MANIFEST" > "$CUTOVER_DIR/manifest-verify.json"
  jq -n --slurpfile capture "$CUTOVER_DIR/capture.json" --slurpfile manifest "$MANIFEST" \
    --arg baseline "$BASELINE" \
    '{kind:"legacy",capture:$capture[0],manifest:$manifest[0],manifestBaseline:$baseline}' \
    > "$CUTOVER_DIR/entry.json"
  ```

- **Already attached:** do not run the legacy CLI (it expects an empty
  destination). Keep all writers stopped; the transfer preflight checks complete
  attached ownership, original immutable IDs, pins and drained requests and
  freezes the inventory. Partial conversions must finish under their original
  legacy baseline, not use this path to pass preflight.

  ```sh
  jq '{kind:"attached",capture:.}' "$CUTOVER_DIR/capture.json" > "$CUTOVER_DIR/entry.json"
  ```

For either path, run:

```sh
TRANSFER="$CUTOVER_DIR/transfer.json"
cutover_tsx scripts/git-signed-policy-cutover.ts preflight /dev/stdin --writers-stopped \
  < "$CUTOVER_DIR/entry.json" > "$TRANSFER"
cutover_tsx scripts/git-signed-policy-cutover.ts apply /dev/stdin --writers-stopped < "$TRANSFER"
cutover_tsx scripts/git-signed-policy-cutover.ts verify /dev/stdin --writers-stopped < "$TRANSFER"
```

Keep `transfer.json` immutable. Reuse it to resume or verify the exact
affirmative transfer **before** activation. Do not rerun the legacy verifier
after transfer; its baseline includes the old remote policy table contents.
The worklist includes both scalar and already-attached affirmatives. An exact
remote and branch appearing in both count once, with the later observation
as the threshold for a superseding false. The transfer tools verify each
exact tuple, never copy false/unknown, and
refuse unmatched, ambiguous or changed evidence rather than picking a sibling
or the current default.

With writers still held, use `cutover_sql` to check for missing or invalid pins. Include active repository tasks and any retained writable coordinator checkout that could still request SSH. Settled history without an executable checkout does not need an attached remote. Require no rows; do not enable a legacy scalar lane to work around missing pins.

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

Start only matching protocol-36 app and runtime peers behind the hold. Expose runtime WebSockets and an authenticated operator-only allowlist for the three refresh procedures below. Reject general traffic, direct access to the app listener and mixed tRPC batches; do not merely hide the SSH button. Keep ordinary integration and grant changes frozen. Save this worklist with `cutover_sql` after backfill so it includes migrated PATs, unhealthy integrations and ungranted integrations:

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

Record successful full-scan responses and re-run the inventory with `cutover_sql`. Check the same integration IDs, accounts, provider and access revisions; credential refresh can change lifecycle revisions. For App, require a non-suspended response and a permissions timestamp advanced past the saved value and staged startup. For bot and PAT, require ordinary success, a greater refresh sequence, a post-start health timestamp and no health error. A generic timestamp alone does not prove a complete scan. A denial, suspension, partial result or failure keeps ingress closed until a full successful retry. If denial persists (even if it correctly recorded a replacement), keep ingress closed until the **reconcile-denied-observers** per-route completion and audited retirement workflow is available. Do not remove an inventoried observer or manipulate SQL to pass reconciliation.

### Mandatory post-activation policy release check

Keep ingress held during the hook switch. Refresh other branches first;
reserve every tuple in `transfer.json` (including attached-only rules) for
the final exact refresh below instead of refreshing it twice. Use existing
credentials only. Choose one activation path:

- **Single native app without Redis.** On the app host, as its service OS
  user, stage the verified transfer before starting the matched app:

  ```sh
  umask 077
  ACTIVATION_DIR="$(realpath "$(mktemp -d)")"
  install -m 600 "$TRANSFER" "$ACTIVATION_DIR/transfer.json"
  export UNC_SIGNED_POLICY_ACTIVATION_DIR="$ACTIVATION_DIR"
  ```

  Pass that variable through the native service manager when starting the app.
  Keep ingress held. Wait for the activation log line and for an eligible v36
  runtime with repository-bound reads to be ready on the app. Set `APP_PID`
  to the logged Node PID **in the host PID namespace**, not the launcher or
  supervisor. Use the same host/service user:

  ```sh
  kill -s USR2 "$APP_PID"
  ```

  Wait for `[signed-policy] activation receipt ready`, then copy the result:

  ```sh
  install -m 600 "$ACTIVATION_DIR/activation-false-receipts.json" "$CUTOVER_DIR/activation-false-receipts.json"
  ```

  Stop the app to freeze writers for release. Remove the variable from the
  service manager and shell before the next start.

- **Supplied single-app Docker Compose stack without Redis.** Work from the
  checkout root on the Docker daemon host with the same project and `.env`
  used by the deployment. Set `BASE_COMPOSE=docker-compose.prod.yml` for the
  production stack, or `BASE_COMPOSE=docker-compose.yml` for the evaluation
  stack. Both name the service `app` and use the `app` image built by
  `Dockerfile.app`: Node is container PID 1 and runs as UID/GID `1001:1001`.
  Use the matched v36 image tag; if the deployment uses
  `docker-compose.build.yml` or another overlay, keep it in the same order
  after the base and before the temporary override below. Keep ingress held
  and confirm the DB is up and the schema migration has completed before
  recreating the app. Stop on any failed command.

  Use `TRANSFER` from the stopped transfer above. Make a temporary,
  writable bind mount on a filesystem that supports hard links, and inject
  the **container** path in the temporary Compose override (exporting the host
  path alone does not pass the activation variable through):

  ```sh
  umask 077
  export SIGNED_POLICY_HOST_DIR="$(realpath "$(mktemp -d)")"
  install -m 600 "$TRANSFER" "$SIGNED_POLICY_HOST_DIR/transfer.json"
  ACTIVATION_OVERRIDE="$CUTOVER_DIR/activation.compose.yml"
  cat > "$ACTIVATION_OVERRIDE" <<'YAML'
  services:
    app:
      environment:
        UNC_SIGNED_POLICY_ACTIVATION_DIR: /run/unc-signed-policy
      volumes:
        - type: bind
          source: ${SIGNED_POLICY_HOST_DIR:?stage the protected transfer directory}
          target: /run/unc-signed-policy
          read_only: false
          bind:
            create_host_path: false
  YAML

  cutover_compose() {
    base_compose -f "$ACTIVATION_OVERRIDE" "$@"
  }

  # Set ownership from inside the container's user namespace. This one-shot
  # container only sets file permissions; the serving app still runs as nextjs.
  cutover_compose run --rm --no-deps -T --user 0:0 --entrypoint /bin/sh app -ec '
    d=/run/unc-signed-policy
    chmod 0700 "$d"
    chmod 0600 "$d/transfer.json"
    chown 1001:1001 "$d/transfer.json" "$d"
  '
  cutover_compose up -d --no-deps --force-recreate app
  ```

  Wait for the activation log line and an eligible v36 runtime to be ready
  on the app. If you use the bundled runtime, start it after the activation
  app is healthy using `cutover_compose --profile runtime up -d --no-deps runtime`
  with the deployment's normal runtime configuration. Signal the **container**, never run host `kill` on a PID logged
  inside it (PID 1 in the supplied image):

  ```sh
  base_compose -f "$ACTIVATION_OVERRIDE" kill -s USR2 app
  cutover_compose logs -f app
  ```

  After `[signed-policy] activation receipt ready`, exit log following and
  copy the result through the app user's access to the mount. Use the private
  working directory for the destination:

  ```sh
  cutover_compose exec -T app cat /run/unc-signed-policy/activation-false-receipts.json \
    > "$CUTOVER_DIR/activation-false-receipts.json"
  cutover_compose stop app
  ```

  To retry while the app is still running under the hold, wait for the attempt
  to finish and, if a receipt exists, archive it inside the mount with a unique
  audit name before signaling again:

  ```sh
  cutover_compose exec -T app mv /run/unc-signed-policy/activation-false-receipts.json \
    "/run/unc-signed-policy/activation-false-receipts.$(date -u +%Y%m%dT%H%M%SZ).json"
  ```

  Then repeat the signal and receipt copy.
  Do not use the activation override on normal startup. After the stopped
  release check below passes, recreate `app` using the original Compose files
  **without** the temporary override, so neither the mount nor the activation
  variable survives. Keep ingress held until the rest of the release gates pass.

- **Existing Redis replica deployment.** Run the operator CLI from `app/` on
  a trusted deployment host with the matched v36 app environment, including
  `DATABASE_URL`, keyring and the same `UNC_REDIS_URL` and `UNC_REDIS_PREFIX` as
  the socket-owning app. The CLI starts an outbound replica peer and uses the
  existing authenticated runtime relay. A ready v36 runtime with repository-bound
  reads must be connected to an eligible app replica.

  ```sh
  umask 077
  pnpm exec tsx scripts/git-signed-policy-cutover.ts activate "$TRANSFER" --activation-ingress-held \
    > "$CUTOVER_DIR/activation-false-receipts.json"
  ```

None of these paths exposes an HTTP route, a browser token or repository credentials.
Restrict files, process signaling and the app environment to trusted deployment
operators; the HTTP allowlist remains runtime WebSockets and the three admin
observer operations above.

A blocked log without a newly published receipt is not success. For a native
retry, wait for the attempt to finish and move any existing receipt to a
protected audit file before signaling again. No Redis or storage migration is
needed for either single-app path.

The output includes only completed exact false receipts, not credentials.
A retained exact true does not require a receipt; if no captured rules were
refreshed and all remain true, `[]` is sufficient for the stopped release check.
Unknown or unselectable authority does not produce a receipt; a credential-less
route may instead retain its transferred true without acquiring a grant. A
reservation timestamp or successful inventory is not a completion receipt. If
the command fails, keep the gate closed and retry under the hold (don't use
a partial or empty output from a
failed invocation). Do not run any further branch refresh after collecting
receipts; another reservation or settlement can invalidate them.

Drain and freeze writers again after the **last** activation refresh and
before opening ingress. Build the final check input using the saved transfer.
Run the release check with the same command group as capture; for Compose,
`cutover_tsx` uses the original Compose files, not the activation override.
The serving app stays stopped:

```sh
jq -n --slurpfile transfer "$TRANSFER" \
  --slurpfile receipts "$CUTOVER_DIR/activation-false-receipts.json" \
  '{transfer:$transfer[0],receipts:$receipts[0]}' > "$CUTOVER_DIR/release.json"
cutover_tsx scripts/git-signed-policy-cutover.ts release /dev/stdin --writers-stopped \
  < "$CUTOVER_DIR/release.json"
```

This checks unchanged routes, the original exact tuples, and either retained
true or a newer matching definitive false receipt. Missing, changed, unreadable
or unproven policy keeps affected SSH held. Do not use pre-activation apply to
pass an activation check. Keep scheduled writers held between this check and
the ingress switch. Rollback uses the compatible database and runtime-volume
backups as a pair; never reopen on mixed protocol/schema versions.

After all required scans are accounted for, use `cutover_sql` to recheck pins
and active requests and enumerate blocked routes while still held:

```sql
SELECT account_id, project_id, id, repository_conflict_revision
FROM project_git_remotes
WHERE state = 'attached' AND repository_conflict_revision IS NOT NULL
ORDER BY account_id, project_id, id;
```

After the release and SQL audits pass, remove any native activation opt-in and
start the matched app under the hold. For Compose, recreate the app with its
normal configuration, with no activation override:

```sh
base_compose up -d --no-deps --force-recreate app
```

### Historical branch links — required before reopening ingress

Keep ingress closed until the matching browser is deployed and the checks below
pass together. Use disposable fixtures for replacement and retirement.

- In `components/app-sidebar-right.tsx`, replace `ArtifactRow`'s reconstructed
  `artifactHref` for `branch-pushed` only. Call
  `task.resolveHistoricalBranchLink.mutate({taskId, artifactId: artifact.id})`
  with the owning task. Do not require or fall back to project Git settings.
- For both replay and live rows in `lib/chat-transcript-events.ts` and
  `components/chat/transcript-event-row.tsx`, ignore any branch event URL
  **including cached v35 rows**. Branch before the generic URL fallback.
  Use the owning task and original event ID:
  `task.resolveHistoricalBranchLink.mutate({taskId, eventId: ev.id})`.
  Missing IDs or uncorroborated legacy data mean text only. New wire payloads
  omit branch URLs; stored events are unchanged. Keep PR, commit and other
  actions separate.
- Add the exact procedure path to the `httpLink` side of the split in
  `lib/trpc-links.ts`. Use the imperative client on explicit click, no prefetch,
  background refresh, automatic retry or persistent href. At most one open
  in flight per item. Multi-operation HTTP requests get null for these opens.
  One open permits one proof: PAT/bot metadata plus verification, or App
  metadata with at most one authorization retry. Each App attempt can issue
  two installation-token POSTs including one clock-skew retry (four total).
  SSH admission is independent of historical link proof.
- Reserve a blank tab during the click and detach its opener. Navigate it
  with a `no-referrer` policy only for a still-current successful response.
  A successful open returns a URL for immediate navigation. Later forge
  changes can invalidate it.
  Discard on item/task/account/access or remote changes, newer request or
  unmount. On null, rejection, cancellation or invalidation close the inert
  tab and retain the text. A new click starts from scratch.
- Verify a delayed matching A proof actually navigates from the sidebar,
  persisted v35 transcript and new SSH transcript even with a sibling default.
  For each delayed success, verify the destination has a null `window.opener`
  and the forge receives no `Referer` header.
  Record A's SSH push, replace A with B at the same path, then check a tab with
  cached v35 data and reload all three readers. Require retained labels, no
  navigation to B and no stale href. Repeat with missing coverage and retired
  or reused names. Confirm no probes on ordinary history loads or SSH push.

Reopening general ingress does not unblock routes with a conflict revision. A route without an observation after completed reconciliation is unobserved, not a failed reconciliation; it does not need an automation grant to use a verified pinned SSH checkout.

## Project settings and creation handoff

The protected projectRemotesRouter in trpc/routers/project-remotes.ts is deliberately absent from appRouter. Mount as projectRemotes **only at coordinated offline cutover**. No feature flag, scalar Git mirror, warmup, branch cache, automatic hook or Forge activation. Project setup inserts the verified origin before createOnboardingManagerTasks so createTaskWithLifecycle pins each seeded Code task and its base in that transaction. No Git leaves seeds unpinned.

- Replace project.repositoryCoverage (including useRepositoryCoverage, Git-step queries and all invalidations, including integration/access changes) with coverage({accountId, repoUrl, projectId?}). Use ready, kind, integrationId, label and problems. Discovery is not proof. For ordinary ProjectCreateForm and repository settings remove PAT sealing, token controls and credential assertions. Use probe with the same arguments; include projectId only for attaching. Show Integrations for uncovered/tied URLs. Pass the entire returned preview unchanged (repoUrl, origin, gitProvider, forgeRepoId, defaultBranch). Discard on URL change or conflict. Save repeats verification; never reconstruct server handles.
- createForAccount({accountId, slug, description?, memoryEnabled?, defaultKinds?, playbookIds?, preview?}) returns {id, slug, accountId}. Omit preview for no Git. On successful create refetch project metadata and settings. Do not retry a completed setup on a lost response: refresh onboarding status/project list.
- First run only: keep the current screens. Use coverage to populate the existing App/bot selection (kind and integrationId must match); never auto-select a PAT instead. Flush sources, draft.source, integrationId and URL. Use the **revision returned by that flush**, not a captured render revision, in probeOnboarding({accountId, repoUrl, step:"git", revision, gitToken?}). Only the PAT source sends the staged sealed token. Skip → Back may still have connectRepository false at Git. After success save connectRepository true and advance to Project against the flushed revision. Probe again with step:"project" and current saved revision, then createOnboarding with the creation fields, that revision, exact Project preview and same sealed gitToken for PAT only. Skip sets connectRepository false and submits neither token nor preview. Refresh stale progress, never retry against a newer draft automatically. Only PRECONDITION_FAILED with repository_runtime_required signals reconnect, not PAT denial/expiry (BAD_REQUEST); keep the user on Git for correction. The token stays in memory only. Re-read bootstrap status after completion.
- Merge list({accountId}) / get({accountId, projectId}) by projectId with non-Git project metadata. Use defaultRemoteId (null = no Git), attached remotes and their own connection; show non-attached states for recovery only. Send accountId, projectId and returned version on configuration edits. add takes preview and name (required after first). setDefault, updateBranch (+defaultBranch), removalPreflight and remove take remoteId. Preflight blockers are advisory; switch default first if others remain. Refetch both views on successful write, projectChanged or conflict. Never retarget. Do not invalidate pinned work on a default change.
- Show `conflicted` as a repository identity block, even with working credentials. Only offer “Reverify original repository” on an attached row with a non-null `recoveryVersion` (current account admin/owner). Confirm the displayed name, URL and original provider ID. After restoring that repository at its route, explicitly call `projectRemotes.reverify({accountId, projectId, remoteId: row.id, recoveryVersion: row.recoveryVersion})`. Send the reviewed row’s remote ID and recovery version unchanged. No SSH key or client proof. Existing eligible App, bot or account PAT coverage must prove the original ID. No credential fallback on denial. SSH itself needs no new grant.
- `{status: "verified"}` clears only that marker and emits projectChanged; refetch list, get and metadata. Signed policy and other admission checks still apply to a **new** operation. Never retry work or reverify automatically. FORBIDDEN: remove the action and refresh access. CONFLICT: reload and review the current row. PRECONDITION_FAILED: verification unresolved; check the original route, Integrations and runtime. Refetch even on failure or lost response: fresh contradictory evidence can advance the marker. Ordinary probes and inventory refresh cannot clear it. Ship the authenticated observation producers and reconcile existing evidence before enabling recovery; upgrade all socket owners together.
- Remove scalar project.probeRepository, repositoryCoverage, createForAccount and project.update Git fields/side effects, project token reads/projections and secret writes together. Keep non-Git updates, branch naming and author preferences. Convert e2e fixtures separately. Before mounting updateBranch at cutover, deploy matching replicas and runtimes with both `repository-bound-branches-v1` and `settings-branch-proof-v1` for GitHub and GitLab. An editor-only runtime cannot verify settings. Save checks the exact branch on the pinned repository and rejects stale proof or changed authority. A confirmed missing branch returns `BAD_REQUEST`.

### Release blockers

Stop intake, drain with old consumers and stop workers. Run app/scripts/task-repository-preflight.sql before checkpoint and after backfill. Require all counts zero, including missing_bases, before resume. Establish reachable bases from frozen evidence for the pinned repository (PR target or goal source where applicable), never later defaults. Keep unverifiable history blocked. Verify seeded task pins. Require remote-aware execution, policy, task setup, hook reconciliation and Forge consumers. All claim writers (including linked execution/resume, cleanup and provider queues) must lock project before remote/task and recheck attachment; do not enable removal until then. Scoped journals must replace conservative project/account blockers. No intermediate retirement commits or background teardown from settings. Gate **both project and organization hard deletion** before irreversible work until hook teardown and runtime cleanup use every remote (including non-default) and retained cleanup authority. Do not cascade away unresolved ownership.

## UI cutover

The client is built on the projectRemotes contract but switches on what the server serves. remoteCutover.surfaces reports three groups from appRouter._def.procedures: remotes (list, get, coverage, probe, probeOnboarding, createForAccount, createOnboarding, add, setDefault), removal (removalPreflight, remove) and branchEditing (updateBranch). A group is on only when every procedure in it is mounted. Until then New project, the Projects table, onboarding and Repository & Git settings use the scalar procedures unchanged. The UI does not ship separately: release it only together with the mount and the e2e reruns below.

- **Switch.** Mounting projectRemotes in the served record of trpc/router.ts is the only switch. There is no flag and no NODE_ENV gate. Every write forces a fresh surfaces read as its last await before sending, and sends only if the form, draft and path that started it are still current. On a mismatch it sends nothing and shows the stale notice. Remounted forms then use the served contract.
- **Scalar retirement in the same release.** surfaces detects capability; it does not fence writes. A tab loaded before the switch can still call the scalar procedures. Retire every scalar Git route at the same offline switch, together with its token reads and secret writes:
  - project.probeRepository;
  - project.repositoryCoverage;
  - the Git fields of project.createForAccount, including the onboarding intent it carries;
  - project.update repository URL, default branch and git token replacement.

  After that, a stale scalar write fails with NOT_FOUND instead of writing the old shape. Keep the non-Git fields of project.update.

- **Account PAT listing.** Ordinary forms never ask for a token. A PAT reaches a project only through account PAT management with an explicit grant. Org Integrations must list the account PATs and focus the one named by a connection's integrationId. Re-verify this on the mounted router with the e2e case "a PAT-backed remote's Connection Open → opens its integration". Onboarding keeps its PAT step and sends the sealed token only for the PAT source.
- **Integration signals.** Coverage reads refetch on mount, on focus and after a denial (staleTime 0), so returning from Integrations shows the new answer. No user signal is published when an integration's grants change, or when it is installed, suspended, revoked or deleted. Publish one for both grant and lifecycle changes before cross-tab live updates can be relied on.
- **removal gate.** Mount removalPreflight and remove only after every claim writer locks project before remote/task and rechecks attachment (see Release blockers). The dialog treats preflight as advisory. A stale answer (CONFLICT or PRECONDITION_FAILED) starts one recovery per dialog session: a fresh get, then at most one preflight at the returned version. Check again repeats that recovery on request.
- **branchEditing gate.** Mount updateBranch only after the runtime verifies that the branch exists on the exact selected remote, and save rechecks remote identity before writing. The branch editor is built and tested against the typed contract but stays read-only until branchEditing is on.
- **Playbook eligibility.** playbook.listForProject and install decide repository eligibility from the scalar repoUrl via hasRepo. They must read attached remotes before the switch, so that the first attach and the last removal change which workflows a project offers. The client already invalidates playbook.listForProject({projectId}) after every add and remove settlement, including uncertain outcomes and after the form unmounted.
- **Per-remote hooks and Forge.** Settings show one connection per remote. They send no scalar hook or Forge request for a non-default remote. Webhook and Forge actions per remote come with their repository-scoped server contracts.
- **Rollback boundary.** Before the first write through the new contract, rolling back means redeploying without the mount; the UI then returns to the scalar path. Any new-path write ends that window: a create with or without Git, a first attach, an add, a default change, a branch save or a removal. After one, the scalar fields no longer describe the project (there is no scalar mirror), so roll forward instead.

### Verification at cutover

Fixture lanes run on every build. They stub the projectRemotes contract in the browser and prove client behaviour only:

- e2e/project-settings.spec.ts, its remotes describe block;
- e2e/onboarding-remote-fixtures.spec.ts.

Convert them to the mounted router at cutover and retire e2e/helpers/remote-fixtures.ts with them. Keep their assertions.

Mandatory at cutover, against the mounted router:

- The live lane, on its own instance: `pnpm test:e2e project-remotes-cutover.spec.ts`. It intercepts nothing, uses real Git (UNC_E2E_REAL_GIT=1), and fails setup unless the real surfaces report remotes and removal. Its updateBranch case requires branchEditing. Add a CI step in shard 1 after the onboarding remote fixtures step: `unset PLAYWRIGHT_BASE_URL; pnpm test:e2e project-remotes-cutover.spec.ts`.
- e2e/onboarding-first-run.spec.ts, with its legacy assertions moved to the served contract. Keep the URL sanitization, the no-secret check and the second-tab race.
- The PAT Connection Open case above.

The remaining gates are not covered by any lane: Release blockers, the removal and branchEditing gates, playbook eligibility, integration signals and scalar retirement.

### Legacy removal points

Remove these after the scalar retirement above:

- components/project-settings-repository.tsx: RepositoryRows, RepoAttachForm with AttachConfirmDialog and localAttachErrors, GitTokenForm and the legacy branch of ProjectSettingsRepository. ProjectConnectionRow, BranchNameTemplateField and WebhookRow stay.
- components/project-create-form.tsx: the scalar normal and onboarding paths (probeRepository, createForAccount, GitTokenRow and PAT sealing in normal mode).
- components/onboarding-git.tsx: the scalar branch of continueWithRepository (project.probeRepository).
- components/repository-fields.tsx: the legacy branch of useRepositoryCoverage.
- contexts/user-ui-events.tsx, app/onboarding/page.tsx and onboarding-git.tsx: project.repositoryCoverage invalidations.
- Once no rollback is possible: hooks/use-remote-surfaces.ts, components/repository-cutover.tsx, the remoteCutover router and every surfaces check.
