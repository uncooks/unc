# Remote hook integration and cutover

The repository-scoped services are server-only. Shipping them does not switch a route, worker, project setting, task, or Forge activation. Before cutover, scalar readers and workers remain authoritative. After cutover, use explicit `{accountId, projectId, remoteId}` references and the remote's immutable provider, origin and repository ID. The presence of a remote or a new column is not an activation flag. Outgoing Result webhooks are outside this change.

## Compose the server services

The hook helpers below are from `app/src/server/git/`. Construct the repository-aware Forge consumer at the composition boundary; do not mount it before the joint switch.

```ts
import { createForgeMachine } from "@/server/integrations/forge/machine";

const automation = createRemoteAutomation(db);
const { registration, cleanup } = automation;
const machine = createForgeMachine(db, { upgrade: registration.upgrade });
const receiveInstallation = machine.installation;
```

Use `createRemoteAutomation` from `remote-automation.ts`. Construction does not mount routes, start workers or grant access.

- **Settings:** use the returned router under `projectRemotes`. Require the complete `hooks` and `forge` groups independently. For an account/project/remote triple, `hookStatus` supplies the settings version and manual owner. Send that version to `registerHook`, or send version, owner and generation to `retryHook` or `acknowledgeHook` (also requires operator evidence). Retry schedules original-registrar cleanup, not a new registration. Refresh after mutation, project or integration changes. `forgeAutomation` returns the saved routing project and eligibility separately; null routing scope means unavailable. Use the reviewed epoch and authority version on Connect, Change and routing election; include prior choices on Change. Disconnect needs the epoch even when suspended. Never substitute Git default or scalar calls.
- **Deletion:** Use the same composition and DB for `deletion.procedures.project.deleteForAccount`, `deletion.procedures.account.delete`, `deletion.complete` (live claimed row only) and `jobs.deletion`. Replace the matching scalar procedures and job together, never alongside them. The account request supersedes project requests. Cleanup can complete after restart; neither a claim nor the absence of an owner proves a mutation failed. Keep the final locked checks, including residual scalar custody, linked workspaces and dispatched pushes missing reports. A timeout is not a push receipt, including SSH.
- **Recovery:** An attached direct-hook repository schedules reconciliation when its exact manual block is acknowledged. Refresh status; do not submit a second registration. For an ordinary unconfirmed DELETE, verify the exact outcome before acknowledging the cleanup generation. Retirement never schedules a replacement.
- **Hook proof:** Exact authenticated DELETE acknowledgements can settle their original child after takeover. There is no independent deletion readback. A missing hook, 404, 503 or lease expiry is not proof. For unresolved custody call `deletion.procedures.hooks.deletionHookStatus` with account, project and current request IDs. After leases expire, use the matching remote, child kind/ID and generation. Project admins or owners (account deletion: owner only) may call `retryDeletionHook` for a proven unsent cleanup or GitLab marker read with restored original authority, or `acknowledgeDeletionHook` with evidence of a verified manual resolution. Never retry an uncertain DELETE or repeat CREATE. Refresh after a conflict. An acknowledgement is audited and wakes the current request; it does not reactivate settings.
- **Replies:** A deletion-owned lookup checks the original marker on the recorded repository, target and author. For a projectless identity prompt, both source and destination count. Cancel a certified unsent prompt; for a possible send first recheck the original target’s confidentiality and require the original marker and author. Idle and reconnect must include these reads even without hook demand. Null-due checkpoints are eligible for bounded recheck. Temporary runtime or provider loss can recover when repository-bound reads return with the original grants intact. If a local grant is revoked before account deletion, the account can remain held indefinitely: there is no supported grant edit after acceptance. Only exact evidence such as a late authenticated ACK for the original POST can resolve that uncertainty. Restart, another grant and missing or ambiguous results do not prove delivery. No resend, dismissal or manual reply override; manual recovery applies to hooks only.
- **Joint release gate:** Keep the switch closed until machine, chooser and signed tag owners provide both removal and deletion coverage. Bind accepted facts and receipts to their exact sources, destinations and owed recipients; require terminal handoff or deletion-safe completion proof before compaction or cascade. A parked direct callback retains its own source. A signed withdrawal before processing blocks all proved copies of that original; loss of a source alone cancels only its attempt, not a sibling’s independent App authority. Chooser roots, prompts and tag confirmations need typed no-send and positive receipt handling, including taskless rows. Do not mount any new producer before its deletion and retention guards are wired to the same owner.
- **Startup:** `inspectOriginalHook(db, evidence)` checks stopped-writer provider evidence, not connection verification. It returns proved metadata, absent or held; it does not write or release holds. For manual startup only, after hold checks and any applicable manual backfill adoption, call `seed(accountId)` and repeatedly call each bounded `catchUp.forge()` and `catchUp.slack()`. Continue scanning, respect retry delays, refuse release on holds and require settled on both. Restart from fresh scans after interruption.
- **Scheduler:** replace scalar hook, change cursor, mixed seed and deletion completion jobs with the named entries under `jobs`. Include journal recovery even for idle accounts. Keep one installation reconciler (the returned installation job) and the independent permission refresh pass. Keep App lifecycle ingress. Use `idle` for hosted wake, quiet and mark-idle decisions and call `reconnect(runtimeId)` after durable handshake. No parallel scalar schedulers.

- Use the machine's built-in signed proof writer for direct admission, atomic App intake and replay. Do not wrap or replace it. Bare `createForgeRemoteIngress()` is for isolated harnesses only; it cannot confirm tags or releases.
- `createRemoteHookCleanup` is in `remote-hook-cleanup.ts`, `remoteHookDispatch` and `resolveRemoteHookCleanupWitness` in `remote-hook-dispatch.ts`, `createRemoteHookRegistration` in `remote-hook-registration.ts`, `remoteHookDelivery` in `remote-hook-delivery.ts`, and `createRemoteGithubAppInstallationReceiver` in `github-app/remote-webhook-fanout.ts`.
- `remoteHookDispatch.prepare(db, ref)` selects hook-administration authority without authorizing a send. `send(db, {operation, fence})` is for the journal-owning services, not routes. It reserves the dispatch lease internally and rechecks the exact repository, operation, callback, attempt or cleanup claim, and credential at the owning socket. A cleanup resolver is a DB-only hint for reach and rearming, not permission to send. Cleanup never substitutes another integration. Renewal must reverify the same registrar and exact repository before changing the generation.

## Settings and execution

Authorize settings reads and mutations before invoking these services. Status and branch-rule values are safe projections; do not expose stored hook secrets, envelopes, or internal dispatch fences.

- **Status and register:** use the authorized settings procedures, not the worker registration API; do not open a caller-owned transaction around registration or provider I/O. Only the reconcile worker supplies the optional restore claim. Show pending/denied/blocked results as such. A GitHub App delivering events is not a request to create a repository hook or enable Forge.
- **Attach and update:** use `probeRemote` / `confirmRemoteProbe` as described in the [coverage handoff](remote-coverage.md). In the successful owner-write transaction, call `armRemoteHookReconcile(tx, ref)` from `remote-hook-jobs.ts` when the exact attached remote needs hook reconciliation. Choosing a new default must not rebind an installed hook, queued cleanup or verified delivery.
- **Removal:** The staged settings router's `remove` composes hook teardown. Keep it unmounted until the joint cutover; a completed preflight does not authorize removal. The settings caller owns default change, non-hook blockers and final retirement. In one transaction hold the account deletion/coverage fence, then project and exact remote locks. Use the same fence as first binding, admission, routing and dispatch. Check tasks, publication, workspace cleanup and Forge disconnection (including suspended Forge), plus unsettled work where the remote is either intake or the frozen selected or continuation destination. Include staged observations and outstanding dispatch or reconciliation pinned to this remote. Scope conservatively only for unresolved historical rows without exact ownership. Call the constructed `cleanup.beginRetirement(tx, ref)`, not a naked attached-state change. It checks pending admissions under the same owner locks, moves the row to retiring when allowed, and transfers installed and attempt evidence to cleanup. Poll `cleanup.retirementStatus(tx, ref)`. When the same locked transaction observes `settled` on a retiring row, finalize with `retireProjectRemote(tx, {...ref, id: ref.remoteId}, "retired")` from `project-remotes.ts`. If status is pending, leave the state and target intact and surface its retry time. If attached because ingress still owns work, do not finalize or clear the source.
- **Manual resolution:** show the block code, owning attempt or cleanup ID, and its generation. For an exact account admin/owner call `registration.acknowledgeManualResolution(db, {...ref, actorUserId, generation, evidence, kind: "registration", attemptId})` or use `{kind: "cleanup", cleanupId}` in place of the registration fields. Require the operator to verify the result on the actual repository; supply bounded evidence without secrets. The acknowledgment settles only that blocker; it does not adopt a same-URL hook or ask the provider to delete it. For restored credentials, use `retryRemoteHookCleanupWithVerifiedRegistrar(tx, ref, {cleanupId, expectedManualGeneration}, resolveRemoteHookCleanupWitness)` from `remote-hook-jobs.ts` for the credential-unavailable blocker. A retargeted callback requires manual resolution, not repeated deletion.
- **Branch policy:** use `remoteConnections(db, refs)` from `remote-connection.ts` for exact default-branch readiness. Settings refresh calls `refreshRemoteSettingsBranchRules(db, ref)` outside a transaction. Writable pinned execution checks the exact branch (including slashes) through `assertSelectedRemoteBranchRules` with its captured provider anchor. An unreadable online result preserves an exact known policy; without that evidence it is advisory. Stale authority is not a successful check. Do not copy scalar branch observations online. The stopped SSH cutover carries only independently verified affirmative rules to their exact repository and branch and checks them again after activation.

## Receivers, admission and workers

- Mount `machine.receive(request, {kind: "legacy", projectId})` at `/api/webhooks/{projectId}` only after the switch. It authenticates only the migrated original. Mount the same function with `{kind: "remote", projectId, remoteId}` at `/api/webhooks/{projectId}/{remoteId}` for new registrations. Neither path falls back to the default or to a scalar secret. A busy `202` is not a completed admission; the transport owns recovery.
- Call `handleGithubAppWebhook(request, {...deps, receiveInstallation})` from `github-app/app-webhook.ts` for native deliveries. The signed installation ID and delivery ID identify one receipt. In one DB transaction lock current ownership and grants, batch-resolve every matching attachment, freeze routing and write normalized inbox work, complete the receipt and signal reconciliation. Zero matches also commit. The 512-destination refusal limits human routing, not machine selection. No provider I/O or separate target recovery. A precommit failure leaves nothing: GitHub can retry. A lost response after commit cannot add recipients. Workers retry independently under the original source and destination; repository semantic identity still elects only one winner.
- For installation keys compare event and body hash before dispatch, including on changed lifecycle headers. Routed conflicts return 409. A content-free digest in `retry_payload` binds demand to the original installation, delivery, account, integration and credential epoch (or explicit absence). Only an exact replay with matching live authority can refresh demand. Never copy a signed body into this receipt. Reconnect refetches if demand advanced; removal and final account deletion retire the departing binding's demand and claims. Inline and scheduled reads recheck original authority and applicable lease before each send and before writing results. Project deletion does not own installation maintenance.
- The Forge `RemoteHookConsumer` from the composition above works in the supplied transaction for the exact remote. Transport verifies source and current authority; the consumer authorizes repository/remote designations and applies Forge's shared repository occurrence rules across native and direct delivery. It preserves machine facts when Forge is not activated; a winning credential is provenance, not consent to start automation. Settled scalar deliveries neither authorize nor suppress a new signed occurrence. Keep verified task ownership and dedupe against the live repository winner. Signed GitLab message IDs are scoped to one attachment and hook generation for admission and retry, independent of event and body. Do not open a separate transaction, call runtime/provider I/O, or return `admitted` before durable consumer work. A retry or missing consumer must not become a successful receipt.
- Schedule `machine.replay()` for direct retries and fact handoff, and `machine.expireRemoteHookDeliveries(db, {limit})` for direct expiry. Each retry uses the stored verified input, not a provider refetch or a fresh route selection. Keep the installation receipt on ordinary bounded retention; pending lifecycle generations belong to the installation reconciler.

## Downstream Forge gates

### Human commands, delivery and replies

At the joint switch, use these server factories with the shared database. They are **not** registered by the staged implementation:

| Owner          | Explicit worker                                             | Boundary                                                                                            |
| -------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Human intake   | `routing/processor.ts:createStagedForgeDeliveryJob`         | `processStagedForgeDelivery` for one frozen delivery. Only the winning creation requests Start.     |
| Owed input     | `routing/mailbox.ts:createStagedForgeMailboxJob`            | Only the task-wide head can advance. Scalar mail and Slack retain their workers.                    |
| Agent reply    | `outbound/processor.ts:createStagedForgeOutboxDispatchJob`  | Only an explicit agent post to a verified remote task channel.                                      |
| Reply recovery | `outbound/processor.ts:createStagedForgeOutboxReconcileJob` | Original operation and identity only. A missing, ambiguous or wrong-author marker is not a receipt. |

- Keep the ordinary routed-start kick and restart sweep, canonical Start/reopen and runtime input queue. Do not mount another Start or pending-input writer. Browser Start also checks persisted provenance. Enable repository execution only with the pinned execution path ready. Test Match uses local evidence; provider permission and PR target proof are conditional until live intake.
- Preserve delivery, receipt and mailbox evidence through Start, queued input and handoff, including scratch and cross-project work. The original source, accepted destination and any winning edit retain separate attachment dependencies. Do not compact uncertain claims. Reclaim expired pre-frame attempts; a possible frame needs its exact authenticated verdict. An absent process or changed incarnation is not proof of non-send. Drain legacy scalar inputs without attempt evidence under their scalar owner before mixed activation.
- Linked senders resume by authenticated identity recheck. Staged identity polls use the existing hold deadline and do not create an outbound prompt. Unconfirmed parents and interactive selections are held for at most ten minutes, not rematched. Only an authenticated matching root confirmation can wake a parent. Do not enable new remote root production, identity prompts or interactive chooser submission here.
- Before enabling posting, resolve retained channels without proof of both attachments. A verified continuation can bind the original conversation; missing or conflicting evidence cannot be replaced with current defaults. Do not enable automatic notices, status, Result posts or generic remote writes. Drain historical unsupported operations under their original authority before switching workers.
- Stop old Forge scans, targeted jobs and recovery writers before mounting the converted lane. Retain the scalar workers for Slack and other scalar operations; they exclude remote destinations. A reply still in preflight can retry with a fresh lease. After the marker checkpoint, an expired sending lease or lost acknowledgement goes to reconciliation, never automatic repost. Check if sent re-arms the same operation. Even when parked or disconnected, an uncertain reply blocks both attachments and task-group retention. Complete authorized reconciliation before removal.

- The staged observation sink writes normalized PR, branch push/PR-refresh, CI and tag facts under `forge_staged_fact:v1` in the inbox, without delivery rows or automation credentials. Forge activation is not a prerequisite for observing facts, and a fact is not permission to route, send or create tasks. Scalar workers and release-tag enrichment must ignore this namespace, including when a staged tag matches a scalar release missing its SHA. Pending observations are not eligible for taskless expiry; terminal rows retain a replay tombstone.
- The temporary converter depends on `app/scripts/gitlab-tag-replay-preflight.sql` and its raw receipt retention exception. For missing or ambiguous evidence, conversion records a `missing tag receipt` hold. The inventory can pass startup checks, but operations covered by the hold remain disabled. This is not live tag proof or an observer or signing check.
- Tag observations use normalized push time when supplied (GitHub repository push time across App and direct hooks). For timestamp-free GitLab tags, the [signed message ID](https://docs.gitlab.com/user/project/integrations/webhooks/#signing-tokens) identifies retries only on that attachment and hook generation. It cannot correlate different hooks. Without a verified revision, identical tag and SHA observations coalesce; delivery and commit times are not push revisions.
- Connect the unmounted `handoffStagedForgeRepositoryFact` transaction only to a repository-aware consumer. Check the actual task pin against the exact fact target before touching task state. PR, push refresh and CI operations must use pinned numeric-repository runtime reads, ownership witnesses and exact rechecks at commit. Do not send staged rows to scalar PR reconciliation, CI demand transfer or tag confirmation. CI head inventory remains shared by account, provider, host, immutable repository and SHA. Switch review readiness to its remote entry point only with that inventory path in place; Git-backed or PR-targeted work without the matching pin cannot pass through scratch grace.
- Gate release and tag-dependent routing until a repository-bound tag read and exact commit ownership can settle the observation. This includes tag pushes received without activation. Do not use any scalar tag proof or fall back to another credential. Remote outbound dispatch, marker reconciliation and identity prompts are not supported. Refuse unsent attempts without scalar fallback; preserve sent or unknown reconciliation evidence and settle it only under its original authority. The explicit reply lane does not authorize writes for these observations.

## Offline evidence and joint switch

### Production pinned CI and replay gate

**Blocked until integrated.** Before switching ingress or exposing multi-remote
controls, record evidence on the matched production build, on restored data,
that the registered producer, worker, readiness and receipt writer replace
scalar ownership together. Pin a task to non-default B, change the default
to A, restart and publish on B. Withhold B's webhook: require polling to
recover exact B repository, PR, head CI and readiness without touching A.
Queue a B receipt, restart, replay it and redeliver the webhook; verify one
settlement on B only. Save build, pins, receipt and outcomes with the release
record. Also require the [pinned CI cutover checks](pinned-ci-cutover.md),
including authorized replay of queued and catch-up receipts in either order.
Staged harnesses and stopped policy checks cannot satisfy this gate.

### Joint operator handoff

**Populated scalar database: do not follow the manual sequence below.**
The normal migration records project holds. On startup the matched build
checks that inventory and keeps ordinary work disabled. It rejects
manual signing activation settings (`UNC_GIT_MAINTENANCE` or
`UNC_SIGNED_POLICY_ACTIVATION_DIR`) before listening. Step 5 is not a
release path for this conversion. Keep ingress closed and the holds intact.
The offline conversion owner must replace the temporary startup checks and
clearance process together with the observer and signing handoff.

#### Manual sequence (not for populated conversion)

For a nonempty signing list require the authenticated completion for the
same run and exact transfer, even with no false receipts. Only a completed
attempt may retain exact true for missing credentials or confirmed App
Administration read refusal. Keep that SSH veto; no new grants. On failure
or expiry keep ingress closed, stop, restart under the original obligations,
rescan and repeat signing and stopped verification. Roll back only with
matching stopped database, runtime volumes and key custody; preserve evidence.
Reconnect fresh for activation, fenced-normal and ordinary startup. Keep
ordinary roles, reseal and replay deferred through both fences. Bind the
actual switch to the checked run and exclusive deadline including clock
uncertainty and switch duration. Verify deferred work and single replay on
the fresh normal session.

The release that mounts these consumers must also finish settings authorization, pinned task execution and store fencing, repository-scoped Forge routing, and the joint writer/job switch. It must not enable multi-remote controls or Forge automation before these consumers are ready.

1. **Rehearse on restored backups.** Follow [observer compatibility and outage boundary](remote-coverage.md#observer-compatibility-and-outage-boundary). Verify each App size before outage (suspended or cached only means unknown, not a verified fit). No preflight counts grant held credit. Use matching control-plane and runtime builds at protocol 36, including verified execution ownership. Bound hook administration requires `repository-bound-hooks-v1`, bound branch rules require `repository-bound-reads-v1`, bound branch existence and creation require `repository-bound-branches-v1`, and bound repository file listing requires `repository-editor-reads-v1`. The protocol number does not replace these per-operation capability checks. Verify selection and relay/socket-owner fencing. Before release, run disposable GitHub numeric-repository hook create, inspect/update and cleanup against a test repository, and verify a mismatched callback or repository fails without mutation. Rehearse GitLab signing and owned-marker recovery too. Do not use a production repository or an unrelated hook for the smoke test.
2. **Pause ingress and drain.** Stop new Git work and pause webhook ingress for the outage (do not acknowledge unprocessed traffic). Let the running workers drain pending registrations, deliveries/recovery, installation changes and admitted inbox work, cleanup and downstream provider work; settle ambiguous outcomes instead of dropping them. Stop app replicas, old sockets and Git-related writers/workers. Take compatible database and runtime-volume backups, retain the original app-secret keyring and account custody needed to read the snapshot. Before applying the generated schema, capture the complete protected affirmative policy baseline (legacy rules with original ID proof plus automatically captured attached true rules) using the stopped signed-policy cutover procedure. The split hook-cleanup unique key changes legacy upsert predicates, so no old writer may run across that migration. Request provider redelivery for events missed during the outage and respect each forge's retry window. Forward the provider's fresh delivery unchanged, including its delivery ID, raw body and new signature headers. Never replay a captured GitLab signature or timestamp that can be stale.
3. **Record evidence.** For each installed legacy hook verify the provider's immutable repo ID, hook ID, exact received callback and original registrar access in the same evidence window. The full manifest is defined in `backfill-evidence.ts`: snapshot ID/time, all projects with account and project IDs, their current repository proof (or null), and historical task evidence. In each installed repository's `current`, put the verified `webhookId` and `verifiedAt`, plus `webhook` (example below). Leave hookless `webhookId` null and omit `webhook`. The callback must name the original project endpoint; do not regenerate it using the current public origin or default remote. No plaintext token or hook secret belongs in the manifest. Missing proof blocks migration; resolve it at the provider before retrying.
4. **Preflight, apply, verify and adopt.** Use the [stopped database access and transfer
   commands](remote-coverage.md#stopped-database-access) with serving writers
   stopped throughout. Choose the native or Compose command group, capture
   the affirmative baseline before migration, then use the appropriate
   legacy-manifest or already-attached path. On the supplied production and
   evaluation Compose stacks the database is private: use the one-shot
   `app` service over the Compose network with host evidence streamed on stdin,
   and the supplied `migrate` service for schema migration. Do not run these
   DB commands from the host against the container-only `db` hostname or
   publish a database port. Keep the saved manifest, its baseline, transfer,
   and outputs in the protected host directory. The linked SQL and release
   checks use the same command group.

   Drain App and GitLab bot eligibility changes before apply. Pending account PAT change events have no legacy consumer: leave them queued and unchanged through verification for the remote consumer after the switch. Those events are part of the baseline. This does not relax credential inventory: a standalone account PAT integration or slot still blocks preflight. Resolve it through the account integration management flow before taking the baseline; the tool moves only proven legacy project slots and verifies their exact migrated destinations.

   The apply acknowledgment is not an activation switch. Keep all legacy writers stopped across checkpoints. To resume an interrupted apply while still fenced, use the same manifest and baseline; the tool validates already committed checkpoints. A baseline mismatch, unverifiable origin/registrar, unresolved work or expired credential is a blocker. Do not clear rows or guess a replacement target. Verification must pass before any activation writes such as seeding reconcile demand or writing remote branch facts.

   Adoption rechecks the verified inventory under the stopped-writer fence. It copies only seed state and the elected historical default from each proven original attachment to its exact scoped keys; it never edits original rows, published revisions, or activation choices. It commits across all projects or rolls back. Retry an interrupted adoption with the same manifest, baseline and acknowledgment. An exact completed copy is a no-op; partial copies, conflicting rows and unrelated inventory changes block. Do not repair them by forcing a new baseline. Ordinary backfill verification and the signed-policy transfer preflight both precede Forge adoption. Finish adoption and any adoption rerun before applying the signed-policy transfer, which changes the policy rows in the backfill baseline.

   An already-attached installation skips the legacy CLI and uses the separate
   stopped attached-inventory preflight. For both entry paths perform and verify
   the exact affirmative policy transfer before starting activation. Use the
   commands in [Enable pinned SSH after the stopped cutover](remote-coverage.md#enable-pinned-ssh-after-the-stopped-cutover).

5. **Switch together (not for populated conversion).** Mount both callback forms, the native adapter and the matching Forge consumer. Switch settings/register/retirement, pinned execution and branch admission, job/change-cursor ownership, hard-delete, retention, recovery and runtime reach as one deployment. Run ordinary branch refreshes outside the transfer worklist before stopping normal writers or defer until after the switch. Capture observers after signing transfer verification. Complete the authenticated held observer scans before the mandatory signing activation. Defer recurring refresh, demand seeding and ordinary workers until the fenced handoff reaches the ingress boundary. Reserve the worklist (including already-attached affirmatives) for the last exact policy refresh using the [signed-policy activation steps](remote-coverage.md#mandatory-post-activation-policy-release-check). On a native Redis-free host, use `kill -s USR2` on the logged host Node PID; with the supplied Compose stack use the temporary writable-mount override and `docker compose … kill -s USR2 app`, never host `kill` on a logged container PID. Existing replica deployments use the protected CLI with the matched replica transport. The linked steps cover receipt copying and removal of the temporary activation configuration before normal startup. Neither path adds a public route. Then drain and freeze writers again and run the mandatory signed-policy release check. A successful observer inventory is not evidence that a branch-rule refresh succeeded: unknown or unproven supersession holds affected SSH. Follow the linked fenced-normal startup and expiry check at the ingress boundary. Only after the joint release and observer gates pass may traffic resume and outage resends be requested. Verify a freshly signed provider resend reaches the original even after a default change; verify two remotes with equal branch, hook or delivery IDs never share authority or suppress each other's events. Keep multi-remote controls disabled until these checks pass. Preserve historical namespaces and only remove obsolete scalar authority after all consumers and retained work are safe.

The PostgreSQL tests compose the real signed direct and native adapters, staged admission and routing with a simulated runtime, including new signed PAT/App deliveries over settled scalar history without revision churn, a default switch, scoped facts without scalar claims, and retirement fenced across transport and taskless settlement. Offline adoption tests exercise rollback and exact rerun against populated legacy evidence. Receiver unit tests with injected consumers cover the transport contract separately. None of these substitutes for a disposable exchange with each live provider, or changes the release gates for runtime execution, job ownership, permissions and cleanup.

### Installed hook evidence examples

Project PAT: include the existing exact `current.pat` proof in the same repository record. Its migrated integration ID is derived from the verified legacy secret generation.

```json
{
  "callback": { "route": "legacy", "url": "https://git-hooks.example/api/webhooks/project-id" },
  "registrar": { "kind": "git_pat" },
  "administersHook": true
}
```

GitLab bot: use the integration recorded on the project, the exact account slot and the full database timestamp. Replace the illustrative identifiers and revisions with verified values.

```json
{
  "callback": { "route": "legacy", "url": "https://git-hooks.example/api/webhooks/project-id" },
  "registrar": {
    "kind": "gitlab_bot",
    "integrationId": "integration-id",
    "lifecycleRevision": 3,
    "accessRevision": 2,
    "slot": {
      "secretId": "secret-slot-id",
      "updatedAt": "2026-01-02T03:04:05.123456Z",
      "kid": "account-key-id"
    }
  },
  "administersHook": true
}
```

### Rollback

A rollback after any checkpoint that moves PATs or changes execution stores is a restore, not a flag flip. Re-fence ingress, app and runtimes; restore the compatible database, volumes and key material as one set; resume only compatible binaries. Do not restart the scalar stack over moved PAT slots, remote-only hook receipts or staged Forge routing and facts. Provider-side changes and lost deliveries do not roll back with the database: inventory affected hook IDs and callbacks against the restored immutable repository, reconcile only proven ownership and request replay where supported before resuming. Keep the frozen callback, registrar and audit evidence for any unresolved orphan.

### Exceptional recovery: unknown GitHub create

This is not a migration step. When GitHub did not return a hook ID there is
no registration marker. Browser acknowledgment is blocked. Send the instance
operator the account, project, attachment, attempt or cleanup ID, generation,
original integration ID, repository host and immutable repository ID only.

The operator and repository admin must check that the stored owner and
generation are still unresolved and all dispatch and claim leases have
ended. Privately correlate the frozen journal target and dispatch window
with provider request/audit evidence for that exact original registrar and
repository. Require positive, unique proof of rejection before creation, or
identify the exact created orphan and confirm its removal. An empty list,
similar callback, or ambiguous evidence is not proof. Leave this operation
blocked if proof is incomplete. Never copy callbacks, credentials or provider
payloads into tickets, browser responses or attestations.

Only after verification, recheck the same generation and have the authorized
admin use the server-only registration.acknowledgeManualResolution described
above with that exact owner and a nonsecret audit reference. During deletion include
the current requestId and wait for both parent and child leases to expire.
A retained token after expiry does not require a scheduler pass before verification.
Account deletion requires the account owner. Resolution wakes that request.
This restriction also covers cleanup placeholders without a real hook ID.
If it refuses, review again; do not transfer proof to a different generation. Refresh status
without registering. The browser does not perform this settlement.
