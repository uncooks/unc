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

**Populated scalar database: stop here.** This manual SSH procedure does
not apply to that conversion. The normal migration records project holds.
On startup the matched app checks the inventory and keeps ordinary work
disabled. It rejects `UNC_GIT_MAINTENANCE` or `UNC_SIGNED_POLICY_ACTIVATION_DIR`
before listening. Keep ingress closed and the holds intact. The offline
conversion owner is responsible for the
[startup, observer and signing handoff](remote-hook-cutover.md#joint-operator-handoff).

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

Choose one entry path for this manual procedure, never for a populated automatic conversion:

- **Manual backfill (unmoved destination):** set `MANIFEST` to the host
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
```

For manual backfill only, adopt Forge before applying the signed-policy
transfer. Skip this step for an already-attached installation.

```sh
cutover_tsx scripts/git-backfill.ts adopt-forge /dev/stdin "$BASELINE" --fenced-and-cutover-ready \
  < "$MANIFEST" > "$CUTOVER_DIR/manifest-adopt-forge.json"
```

Then apply and verify the signed-policy transfer for either entry path:

```sh
cutover_tsx scripts/git-signed-policy-cutover.ts apply /dev/stdin --writers-stopped < "$TRANSFER"
cutover_tsx scripts/git-signed-policy-cutover.ts verify /dev/stdin --writers-stopped < "$TRANSFER"
```

Keep `transfer.json` immutable. For manual backfill, run Forge adoption after the signed-policy
preflight, which rechecks the original backfill inventory. Finish adoption
before the signed-policy apply; its branch-rule writes change that inventory.
Keep the original manifest and baseline for an exact adoption retry before
policy apply. The already-attached entry path does not adopt legacy Forge data.

Reuse `transfer.json` to resume or verify the exact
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

### Observer compatibility and outage boundary

**Before scheduling the outage**, run ordinary authenticated App coverage refresh
for each enabled installation. A current complete, unsuspended count from 0 to
100 fits this upgrade. A suspended, failed or otherwise unverified response is
**size not verified**, even if cached coverage is small. Stop on unknown size
or overflow. Multi-page App inventories require future stable provider proof.
For bots rehearse the largest cumulative group exclusion query through the same
GitLab and proxy versions, including URI limits and pagination headers. These
are compatibility checks, never release evidence. Stage valid sessions for
current account admins, including for accounts without granted integrations.
Finish ordinary non-worklist branch refreshes before stopping normal writers
or defer them until after the switch; they cannot run in maintenance.

Drain App reconciles, ordinary jobs and live agent work, stop all old replicas
and runtimes. Keep integration, membership, issuer, key and forge access changes
frozen. After transfer verification, with writers still stopped, capture once.
Protect the signed journal outside the repo on local durable storage owned by
the app user. Keep its checkpoints on the same filesystem: publishing a synced
file under its sequence number requires hard links and directory sync.
Preserve the same deployment auth secret and keyring; never print
credentials, cookies, responses from the provider or sealed payloads. Independently
retain the original pin and append-only checkpoints (protected backup on every
change). Neither the app account nor an operator who can replace **both**
history and current state is outside the trust boundary. Do not copy older
files over live state. Allow only one activation writer.

Native: as the service user set:

```sh
export UNC_OBSERVER_DIR="$(realpath "$(mktemp -d)")"
observer_cli() { cutover_tsx scripts/git-signed-policy-cutover.ts "$@" /dev/stdin --writers-stopped; }
```

Compose: instead use a private bind mount and pass the run pins into one-shot
commands. Keep the environment and mounts for these commands through release:

```sh
export OBSERVER_HOST_DIR="$(realpath "$(mktemp -d)")"
base_compose run --rm --no-deps -T --user 0:0 -v "$OBSERVER_HOST_DIR:/run/observers" \
  --entrypoint /bin/sh app -ec 'chmod 700 /run/observers; chown 1001:1001 /run/observers'
observer_cli() {
  base_compose run --rm --no-deps -T -v "$OBSERVER_HOST_DIR:/run/observers" \
    -e UNC_OBSERVER_DIR=/run/observers -e UNC_OBSERVER_RUN -e UNC_OBSERVER_ORIGINAL \
    --entrypoint /app/node_modules/.bin/tsx app scripts/git-signed-policy-cutover.ts "$@" /dev/stdin --writers-stopped
}
```

**Do not start manual activation after a populated scalar conversion.**
The [automatic hold](#stopped-database-access) applies to both command groups.

For either command group when manual activation applies:

```sh
observer_cli observers < "$TRANSFER" > "$CUTOVER_DIR/original.json"
export UNC_OBSERVER_ORIGINAL="$(jq -er .original "$CUTOVER_DIR/original.json")"
export UNC_OBSERVER_RUN="$(jq -er .runId "$CUTOVER_DIR/original.json")"
export UNC_GIT_MAINTENANCE=activation
```

Use the **matched** v36 builds with cutover proof support, not just any v36.
Pass all four UNC variables (directory, both pins and maintenance mode) to the
activation app. For replicas pass all four to the outbound signing CLI too.
Use the same protected, writable journal directory (not a copy), service UID,
deployment secret and database for the app, CLI and stopped checks. Serialize
all scans, signing and stopped commands; never remove a live busy guard.
Keep public traffic closed. Isolate direct listener access to trusted runtime
and operator sources. Allow only /ws/runtime with existing admission and PoP,
the single unbatched admin POST below, and required authenticated custody:
local POST /api/kbs/v0/auth and /api/kbs/v0/attest and GET
/api/kbs/v0/resource/{accountId}/account-key/current, or Trustee POST
/api/kbs/v0/launch-statement and existing external Trustee endpoints. Preserve
TLS, API key and cookie protections. No sign-in or ordinary API access. GET
/api/health is private loopback only for Compose liveness. Rehearse cold
admission and readmission before relying on this setup. Scheduler and ordinary
socket processing remain paused; normal reconnect must replay retained work.

**After activation startup and before triggering signing**, for every observer
in original.json, including ungranted and unhealthy ones, use the staged account
admin session to POST /api/trpc/reconcileObserver with application/json:

```json
{
  "json": {
    "action": "scan",
    "original": "ORIGINAL_UUID",
    "runId": "RUN_UUID",
    "accountId": "ACCOUNT",
    "integrationId": "INTEGRATION"
  }
}
```

- Require complete (or explicitly retired below). The App must supply fresh
  installation permissions, explicit null suspension and one authenticated
  inventory with matching unique IDs/routes, total and no continuation. Bot
  proof requires explicit direct/non-direct classification, complete direct
  evidence and authenticated first pages ordered by ID using id_after for
  projects and skip_groups[] for groups. X-Page, X-Next-Page and filtered
  X-Total must prove the remainder. Missing headers, ignored filters, changing
  sets, limits or unsupported builds: keep held, check proxy and provider
  support and retry after remediation. No offset fallback or grant workaround.
  PAT requires every configured path. Absence from a complete enumeration
  does not verify a route.
- Incomplete: investigate access, expiry, provider support and runtime
  availability; retry under the hold. A definitive HTTP refusal at headers
  (even if its body disconnects), a certified no-execution refusal, or a
  fully classified page without pagination proof requires a complete retry.
  None adds or clears a lost-response veto. Keep valid contradictions even
  on failure. A lost reply, truncated successful inventory or unclassified
  row requires fresh positive evidence; omission on retry is insufficient.
  `unresolved` counts interrupted routes
  requiring fresh positive evidence. `unresolvedMarkers` lists attachments
  still needing a fresh contradictory observation and committed marker.
  Denied: repeat the scan. Only two
  consecutive independently completed PAT vectors with identical exact
  identities and definitive write denial or identity mismatch, and current
  deadline evidence, permit confirm. GitLab denials without authenticated
  deadlines are ineligible. Review both protected attempt digests, scope,
  markers and the returned receiptId. With the writer idle, read the private
  journal as the service user (the first 64 characters are its authentication
  tag; the rest is JSON). Match the current run, account and integration duty,
  distinct first/last attempts, equal path identity digests and outcomes, and
  current deadline. Do not copy the journal into the request. Only then have a current admin repeat
  the POST with action "retire" and that exact "receiptId" added. Preserve
  the actor, time, run, generations and proofs in private history. This retires
  only the run duty, not access, integration, or marker. No waiver for unknowns.
- On interruption, drift or stale evidence, stop activation and investigate.
  Preserve history. After proving no owner remains, archive an orphan busy
  guard. Use `observer_cli restart < "$TRANSFER"` saving output to a fresh
  protected file. Keep original pin and set UNC_OBSERVER_RUN to the new runId;
  update activation environments, restart and rescan **all**. Never repeat
  initial capture to drop duties. A lost response requires fresh positive
  identity on every possibly affected route; a refused contradiction needs
  a committed marker on that exact attachment. Omission cannot resolve either.
  If immutable obligations changed, proof cannot be recovered or checkpoints
  are corrupt, keep closed and escalate; do not edit evidence. Rollback requires
  the compatible stopped DB, runtime volumes and key custody as a set; preserve
  unresolved evidence and revalidate before reopening.

### Mandatory post-activation policy release check

Keep ingress held during the hook switch. Do not refresh unrelated branches here;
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
        UNC_GIT_MAINTENANCE: activation
        UNC_OBSERVER_DIR: /run/observers
        UNC_OBSERVER_ORIGINAL: ${UNC_OBSERVER_ORIGINAL:?}
        UNC_OBSERVER_RUN: ${UNC_OBSERVER_RUN:?}
        UNC_SIGNED_POLICY_ACTIVATION_DIR: /run/unc-signed-policy
      volumes:
        - "${OBSERVER_HOST_DIR:?}:/run/observers"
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
  release check below passes, recreate `app` using the fenced-normal override below
  **without** the activation override, so neither the mount nor the activation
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
operators; use only the maintenance allowlist above.

A blocked log without a newly published receipt is not success. For a native
retry, wait for the attempt to finish and move any existing receipt to a
protected audit file before signaling again. No Redis or storage migration is
needed for either single-app path.

Run the **entire exact worklist** even when every transferred rule remains
true. A successful invocation records completion and the ordered false-receipt
digest in the authenticated journal for this run and transfer. Use only its
published output, including `[]` when no false receipts resulted. For nonempty
worklists, writing `[]` yourself without completion cannot pass. A new scan,
restart or signing attempt invalidates previous completion. On failure, hold
and rerun the whole list after remediation; never splice attempts.

An exact existing true remains an SSH veto if selection finds only a missing
credential or a fenced App read establishes missing Administration read.
Neither grants access or earns false credit. Do not broaden grants. Unknown
policy, stale authority, settlement loss and partial attempts block completion.
Do not refresh any branch again before the switch.

Drain and freeze writers again after the **last** activation refresh and
before opening ingress. Build the final check input using the saved transfer.
Use the stopped observer command group for joint release.
The serving app stays stopped:

```sh
jq -n --slurpfile transfer "$TRANSFER" \
  --slurpfile receipts "$CUTOVER_DIR/activation-false-receipts.json" \
  '{transfer:$transfer[0],receipts:$receipts[0]}' > "$CUTOVER_DIR/release.json"
observer_cli release \
  < "$CUTOVER_DIR/release.json" > "$CUTOVER_DIR/checked-$UNC_OBSERVER_RUN.json"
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

**Independent parent gate — currently blocked.** Neither stopped success nor
staged tests authorize ingress. Require the [production pinned CI and replay
rehearsal](remote-hook-cutover.md#production-pinned-ci-and-replay-gate) on
the matched build; leave controls and ingress off without that evidence.

After joint release and SQL audits pass, retain the run-bound checkedAt and
exclusive validUntil deadline (null only when none). Stop activation, remove
all activation pins, opt-ins and mounts from serving processes, and start the
matched app with **only UNC_GIT_MAINTENANCE=fenced** added to its normal
environment. For Compose:

```sh
printf '%s\n' 'services:' '  app:' '    environment:' '      UNC_GIT_MAINTENANCE: fenced' > "$CUTOVER_DIR/fenced.yml"
base_compose -f "$CUTOVER_DIR/fenced.yml" up -d --no-deps --force-recreate app
```

Require a fresh runtime connection to this fenced app. Verify private health,
lease and store/key evidence, and that observer POST, provider dispatch and
ordinary work are unavailable. Neither fenced phase should advance reseal
demand, consume first-runtime role setup or acknowledge retained work.
Keep all writers fenced until the ingress boundary. Require the protected
check output for the pinned original and active run; reject missing, malformed
or mismatched output. At the actual switch require trusted UTC at or after
checkedAt, and trusted UTC plus clock uncertainty and maximum switch duration
strictly before validUntil (unless explicitly null). If late or uncertain, do not switch; stop and restart
reconciliation under the original obligations. Only at that boundary enable
normal traffic and scheduled writers by rolling in matched apps without the
fence (Compose: `base_compose up -d --no-deps --force-recreate app`). Require
a fresh normal runtime connection, first-runtime adapter/model repair where
due, retiring-key reseal demand and exactly-once retained work reconciliation.
Do not promote a fenced socket in place. The CLI does not open ingress.

### Historical branch links — required before reopening ingress

The browser gate is in place. Ingress stays closed until the joint deploy-time
check at the end of this section passes against a live forge.

What the browser does:

- No historical branch URL is built, stored or rendered. The sidebar
  (`components/app-sidebar-right.tsx`) no longer derives a `branch-pushed`
  link from project Git settings, and the transcript mapper
  (`lib/chat-transcript-events.ts`) drops the `url` of every `branch-pushed`
  event, including cached v35 rows. The transcript row
  (`components/chat/transcript-event-row.tsx`) branches on `branch-pushed`
  before any URL fallback, and those rows never fold into Activity. The commit
  drawer (`components/diff-drawer-stack.tsx`) shows its branch and base refs
  as text; the task-scope drawer keeps its links. PR, commit and other links
  are unchanged.
- A row opens only on an explicit click or key press, and only with an exact
  identity and its owning task. The sidebar sends
  `{taskId, artifactId}`, the transcript `{taskId, eventId}`. Anything else is
  text. Without the sidebar's Git controls (a task that delivers code in a
  project with a current repository), the newest retained branch keeps a Git
  section holding only that row, even when a PR, which that section does not
  draw, would otherwise stand in for it. Nothing is asked on render, refetch,
  reconnect, replay or SSH push.
- `lib/historical-branch-open.ts` owns every open. The click reserves
  `about:blank` and sets its `opener` to null, then sends one call through the
  provider's imperative client. `lib/trpc-links.ts` sends the procedure on its
  own `httpLink` request, never in a batch, so a mutation from the same tick
  cannot turn the answer into null. There is no retry, cache or stored href.
- A still-current `http(s)` answer navigates the reserved tab from inside its
  blank document: a `no-referrer` meta policy plus a `rel="noreferrer"`
  anchor, so the forge sees no `Referer` and no opener. The URL is used once.
- Null, a non-web URL or an error closes the tab, keeps the text and shows
  "Couldn't verify this branch". So does a reply still missing when the
  click's browser deadline passes (`HISTORICAL_BRANCH_OPEN_DEADLINE_MS`, 30
  seconds): the request is aborted, the row is free, a late reply is dropped
  and the next click sends a fresh request. Repeat clicks while the reserved
  tab is open add nothing; once the user closes that tab, the next click starts
  a fresh check. A blocked tab sends nothing and shows
  "Couldn't open a new tab for this branch".
- A reply that is no longer current closes the tab silently. That covers a
  newer open, the row's task, item or viewer changing or unmounting (checked
  in the layout commit, `hooks/use-historical-branch-open.ts`), page unload,
  sign-out and RPC auth loss (both also refuse new opens until the next signed-in
  mount), a 1008 socket close, `projectListChanged` and that project's
  `projectChanged`. Changes the browser never observes are covered only by
  the server re-reading the pin and membership when it answers.

What is proven, and how:

- Unit tests cover the transport split, the open lifecycle, the hook's
  commit-time ownership, the auth seams, the mapper, grouping and both row
  renderers.
- `e2e.historicalBranchFixture` (e2e builds only) writes the evidence the
  engine writes: a pinned remote A, a succeeded push request and its
  `branch-pushed` artifact on the same DB clock, and the event in its v35, SSH
  or legacy shape. It also drives sibling default, same-path replacement,
  retirement and access-signal transitions. A PGlite test runs the real
  resolver on that evidence. The sidebar, v35 and SSH evidence reaches the
  repository check with A's coordinates and the legacy event does not. A
  sibling default stops at coverage, and a same-path replacement is refused by
  the pin check before any probe.
- `e2e/historical-branch-links.spec.ts`, desktop and mobile, against the real
  router: no resolver request on load, reload or replay; an open beside a
  same-tick Fetch goes out as its own unbatched POST with the exact input;
  after a same-path replacement the sidebar, v35, live SSH and cached v35 rows
  (stale URL written into the IndexedDB journal, replay held until a
  replay-only marker is shown applied) stay readable, carry no href and every
  open is denied, including modified clicks, Enter and retry. With A retired
  and no repository left, a task holding a PR and its branch shows the branch
  alone, and its opens are denied before and after reload.
- The same spec with a simulated resolver reply stands in for forge proof:
  a delayed verified answer for `fix/retry+metrics` navigates exactly once to
  `…/tree/fix/retry%2Bmetrics` with a null `window.opener` and no `Referer`.
  Held replies are dropped after in-app navigation, reload, a real remote
  transition (`projectChanged`), a `projectListChanged` publish, a simulated
  1008 close, RPC auth loss and sign-out. A withdrawn-access error denies.
  On the page's controlled clock, a reply stalled past the deadline closes the
  tab and denies for the sidebar, v35 and SSH rows; the retry asks again and
  opens once while the stalled reply changes nothing.
- Not proven here: a real forge proof. This lane has no forge, so every real
  answer is a denial and every success is simulated.

Still required at deploy time, jointly against a live forge with disposable
repositories: a delayed proof for A opens from the sidebar, a persisted v35
row and a new SSH row while a sibling is the default; after A is replaced by
B at the same path (and with missing coverage, retired or reused names) a tab
holding cached v35 data and a reload of all three readers keep their labels,
never navigate to B and hold no stale href; ordinary history loads and SSH
pushes issue no probes. One open permits one proof: PAT/bot metadata plus
verification, or App metadata with at most one authorization retry. Each App
attempt can issue two installation-token POSTs including one clock-skew retry
(four total). SSH admission is independent of historical link proof.

Reopening general ingress does not unblock routes with a conflict revision. A route without an observation after completed reconciliation is unobserved, not a failed reconciliation; it does not need an automation grant to use a verified pinned SSH checkout.

## Project settings and creation handoff

The protected projectRemotesRouter in trpc/routers/project-remotes.ts is deliberately absent from appRouter. Mount as projectRemotes **only at coordinated offline cutover**. No feature flag, scalar Git mirror, warmup, branch cache, automatic hook or Forge activation. Project setup inserts the verified origin before createOnboardingManagerTasks so createTaskWithLifecycle pins each seeded Code task and its base in that transaction. No Git leaves seeds unpinned.

- Replace project.repositoryCoverage (including useRepositoryCoverage, Git-step queries and all invalidations, including integration/access changes) with coverage({accountId, repoUrl, projectId?}). Use ready, kind, integrationId, label and problems. Discovery is not proof. For ordinary ProjectCreateForm and repository settings remove PAT sealing, token controls and credential assertions. Use probe with the same arguments; include projectId only for attaching. Show Integrations for uncovered/tied URLs. Pass the entire returned preview unchanged (repoUrl, origin, gitProvider, forgeRepoId, defaultBranch). Discard on URL change or conflict. Save repeats verification; never reconstruct server handles.
- createForAccount({accountId, slug, description?, memoryEnabled?, defaultKinds?, playbookIds?, preview?}) returns {id, slug, accountId}. Omit preview for no Git. On successful create refetch project metadata and settings. Do not retry a completed setup on a lost response: refresh onboarding status/project list.
- First run only: keep the current screens. Use coverage to populate the existing App/bot selection (kind and integrationId must match); never auto-select a PAT instead. Flush sources, draft.source, integrationId and URL. Use the **revision returned by that flush**, not a captured render revision, in probeOnboarding({accountId, repoUrl, step:"git", revision, gitToken?}). Only the PAT source sends the staged sealed token. Skip → Back may still have connectRepository false at Git. After success save connectRepository true and advance to Project against the flushed revision. Probe again with step:"project" and current saved revision, then createOnboarding with the creation fields, that revision, exact Project preview and same sealed gitToken for PAT only. Skip sets connectRepository false and submits neither token nor preview. Refresh stale progress, never retry against a newer draft automatically. Only PRECONDITION_FAILED with repository_runtime_required signals reconnect, not PAT denial/expiry (BAD_REQUEST); keep the user on Git for correction. The token stays in memory only. Re-read bootstrap status after completion.
- Forge Connect, Disconnect and `setForgeRoutingDefault` are separate staged writes for an exact attachment. Selecting a Git default is not an automation choice and does not activate Forge. Disconnect even when suspended. Ordinary catalog reconciliation does not adopt scalar choices.
- Merge list({accountId}) / get({accountId, projectId}) by projectId with non-Git project metadata. Use defaultRemoteId (null = no Git), attached remotes and their own connection; show non-attached states for recovery only. Send accountId, projectId and returned version on configuration edits. add takes preview and name (required after first). setDefault, updateBranch (+defaultBranch), removalPreflight and remove take remoteId. Preflight blockers are advisory; switch default first if others remain. Refetch both views on successful write, projectChanged or conflict. Never retarget. Do not invalidate pinned work on a default change.
- Show `conflicted` as a repository identity block, even with working credentials. Only offer “Reverify original repository” on an attached row with a non-null `recoveryVersion` (current account admin/owner). Confirm the displayed name, URL and original provider ID. After restoring that repository at its route, explicitly call `projectRemotes.reverify({accountId, projectId, remoteId: row.id, recoveryVersion: row.recoveryVersion})`. Send the reviewed row’s remote ID and recovery version unchanged. No SSH key or client proof. Existing eligible App, bot or account PAT coverage must prove the original ID. No credential fallback on denial. SSH itself needs no new grant.
- `{status: "verified"}` clears only that marker and emits projectChanged; refetch list, get and metadata. Signed policy and other admission checks still apply to a **new** operation. Never retry work or reverify automatically. FORBIDDEN: remove the action and refresh access. CONFLICT: reload and review the current row. PRECONDITION_FAILED: verification unresolved; check the original route, Integrations and runtime. Refetch even on failure or lost response: fresh contradictory evidence can advance the marker. Ordinary probes and inventory refresh cannot clear it. Ship the authenticated observation producers and reconcile existing evidence before enabling recovery; upgrade all socket owners together.
- Remove scalar project.probeRepository, repositoryCoverage, createForAccount and project.update Git fields/side effects, project token reads/projections and secret writes together. Keep non-Git updates, branch naming and author preferences. Convert e2e fixtures separately. Before mounting updateBranch at cutover, deploy matching replicas and runtimes with both `repository-bound-branches-v1` and `settings-branch-proof-v1` for GitHub and GitLab. An editor-only runtime cannot verify settings. Save checks the exact branch on the pinned repository and rejects stale proof or changed authority. A confirmed missing branch returns `BAD_REQUEST`.

### Release blockers

[Populated automatic conversions](#stopped-database-access) remain held for the offline conversion owner.

Stop intake, drain with old consumers and stop workers. For manual backfill only, run app/scripts/task-repository-preflight.sql before checkpoint and after backfill. Require all counts zero, including missing_bases, before resume. Establish reachable bases from frozen evidence for the pinned repository (PR target or goal source where applicable), never later defaults. Keep unverifiable history blocked. Verify seeded task pins. Require remote-aware execution, policy, task setup, hook reconciliation and Forge consumers. All claim writers (including linked execution/resume, cleanup and provider queues) must lock project before remote/task and recheck attachment; do not enable removal until then. Under the account coverage fence, block removal for the exact intake or frozen selected/continuation attachment across pending transport and taskless routing, undrained mail (original and winning edit sources plus the actual destination), staged observations, and unresolved dispatch or reconciliation. Disconnect stops new authority; it does not cancel those obligations or block unrelated siblings. Use the staged hook teardown contract: commit the retiring state with frozen cleanup evidence, let the dedicated worker settle it, and finalize only after a locked settled read. Settings must not perform background or provider teardown themselves. Gate **both project and organization hard deletion** before irreversible work until hook teardown and runtime cleanup use every remote (including non-default) and retained cleanup authority. Do not cascade away unresolved ownership.

## UI cutover

The client is built on the projectRemotes contract but switches on what the server serves. remoteCutover.surfaces reports four groups from appRouter._def.procedures: remotes (list, get, coverage, probe, probeOnboarding, createForAccount, createOnboarding, add, setDefault), removal (removalPreflight, remove), branchEditing (updateBranch) and recovery (reverify). A group is on only when every procedure in it is mounted. Until then New project, the Projects table, onboarding and Repository & Git settings use the scalar procedures unchanged. The UI does not ship separately: release it only together with the mount and the e2e reruns below.

- **Switch.** Mounting projectRemotes in the served record of trpc/router.ts is the only switch. There is no flag and no NODE_ENV gate. Every write forces a fresh surfaces read as its last await before sending, and sends only if the form, draft and path that started it are still current. On a mismatch it sends nothing and shows the stale notice. Remounted forms then use the served contract.
- **Scalar retirement in the same release.** surfaces detects capability; it does not fence writes. A tab loaded before the switch can still call the scalar procedures. Retire every scalar Git route at the same offline switch, together with its token reads and secret writes:
  - project.probeRepository;
  - project.repositoryCoverage;
  - the Git fields of project.createForAccount, including the onboarding intent it carries;
  - project.update repository URL, default branch and git token replacement.

  After that, a stale scalar write fails with NOT_FOUND instead of writing the old shape. Keep the non-Git fields of project.update.

- **Account PAT listing.** Ordinary forms never ask for a token. A PAT reaches a project only through account PAT management with an explicit grant. Org Integrations must list the account PATs and focus the one named by a connection's integrationId. Re-verify this on the mounted router with the e2e case "a PAT-backed remote's Connection Open → opens its integration". Onboarding keeps its PAT step and sends the sealed token only for the PAT source.
- **Integration signals.** Coverage reads refetch on mount, on focus and after a denial (staleTime 0), so returning from Integrations shows the new answer. PAT, GitHub App and GitLab bot grant removal and local unbind already publish `projectChanged` after commit to readers of each project that lost access. This includes narrowing All Projects to Selected. Do not duplicate those notifications. Before relying on live cross-tab updates, cover grant additions and remaining lifecycle changes such as installation, suspension and provider-side revocation.
- **removal gate.** Mount removalPreflight and remove only after every claim writer locks project before remote/task and rechecks attachment (see Release blockers). The dialog treats preflight as advisory. A stale answer (CONFLICT or PRECONDITION_FAILED) starts one recovery per dialog session: a fresh get, then at most one preflight at the returned version. Check again repeats that recovery on request.
- **branchEditing gate.** The staged save checks the exact repository and branch and rechecks authority. Deploy compatible replicas and runtimes together and verify the mounted save before enabling branch editing. The branch editor is built and tested against the typed contract but stays read-only until branchEditing is on.
- **Playbook eligibility.** Listing and installation use attachment metadata. At offline cutover switch mountedMetadataMode from pre-cutover (scalar fallback only with no remote history) to remote-only. Verify both operations against the mounted router after first attach, disconnection, last removal and reattachment. Only attachment counts, not readiness.
- **Recovery.** Mount reverify only with authenticated conflict producers, reconciled evidence and matching socket owners. Check the reviewed identity with admin and member accounts. Refresh project and connection views without replaying work.
- **Per-remote hooks and Forge.** Settings show one connection per remote. They send no scalar hook or Forge request for a non-default remote. Webhook and Forge actions per remote come with their repository-scoped server contracts.
- **Rollback boundary.** Before the first write through the new contract, rolling back means redeploying without the mount; the UI then returns to the scalar path. Any new-path write ends that window: a create with or without Git, a first attach, an add, a default change, a branch save, identity verification or a removal. After one, the scalar fields no longer describe the project (there is no scalar mirror), so roll forward instead.

### Verification at cutover

The browser CI job is disabled. These targeted local fixtures stub the projectRemotes contract and prove client behaviour only; they are not required CI checks:

- e2e/project-settings.spec.ts, its remotes describe block;
- e2e/onboarding-remote-fixtures.spec.ts.

Convert them to the mounted router at cutover and retire e2e/helpers/remote-fixtures.ts with them. Keep their assertions.

Mandatory at cutover, against the mounted router:

- The live lane, on its own instance: `pnpm test:e2e project-remotes-cutover.spec.ts`. It intercepts nothing, uses real Git (UNC_E2E_REAL_GIT=1), and fails setup unless the real surfaces report remotes and removal. Its updateBranch case requires branchEditing. Add a CI step in shard 1 after the onboarding remote fixtures step: `unset PLAYWRIGHT_BASE_URL; pnpm test:e2e project-remotes-cutover.spec.ts`.
- e2e/onboarding-first-run.spec.ts, with its legacy assertions moved to the served contract. Keep the URL sanitization, the no-secret check and the second-tab race.
- The PAT Connection Open case above.

The remaining gates are not covered by any lane: Release blockers, the removal, recovery and branchEditing gates, playbook eligibility, integration signals and scalar retirement.

### Legacy removal points

Remove these after the scalar retirement above:

- components/project-settings-repository.tsx: RepositoryRows, RepoAttachForm with AttachConfirmDialog and localAttachErrors, GitTokenForm and the legacy branch of ProjectSettingsRepository. ProjectConnectionRow, BranchNameTemplateField and WebhookRow stay.
- components/project-create-form.tsx: the scalar normal and onboarding paths (probeRepository, createForAccount, GitTokenRow and PAT sealing in normal mode).
- components/onboarding-git.tsx: the scalar branch of continueWithRepository (project.probeRepository).
- components/repository-fields.tsx: the legacy branch of useRepositoryCoverage.
- contexts/user-ui-events.tsx, app/onboarding/page.tsx and onboarding-git.tsx: project.repositoryCoverage invalidations.
- Once no rollback is possible: hooks/use-remote-surfaces.ts, components/repository-cutover.tsx, the remoteCutover router and every surfaces check.
