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

- **Settings:** Require both hookStatus and registerHook. Use the reviewed settings version. Keep Forge routing independent of the Git default.
- **Deletion:** Use the same composition and DB for `deletion.procedures.project.deleteForAccount`, `deletion.procedures.account.delete`, `deletion.complete` (live claimed row only) and `jobs.deletion`. Replace the matching scalar procedures and job together, never alongside them. The account request supersedes project requests. Cleanup can complete after restart; neither a claim nor the absence of an owner proves a mutation failed. Keep the final locked checks, including residual scalar custody, linked workspaces and dispatched pushes missing reports. A timeout is not a push receipt, including SSH.
- **Recovery:** A GitHub create without a confirmed ID fails enablement. Never retry this POST or identify the hook by URL. An eligible GitLab attempt can use exact marker readback. A lost DELETE reply does not authorize another send. Only explicit removal or current tenant deletion after all leases may give up with orphan reporting. Never use a replacement credential to finish an old attempt.
- **Replies:** A deletion-owned lookup checks the original marker on the recorded repository, target and author. For a projectless identity prompt, both source and destination count. Cancel a certified unsent prompt; for a possible send first recheck the original target’s confidentiality and require the original marker and author. Idle and reconnect must include these reads even without hook demand. Null-due checkpoints are eligible for bounded recheck. Temporary runtime or provider loss can recover when repository-bound reads return with the original grants intact. If a local grant is revoked before account deletion, the account can remain held indefinitely: there is no supported grant edit after acceptance. Only exact evidence such as a late authenticated ACK for the original POST can resolve that uncertainty. Restart, another grant and missing or ambiguous results do not prove delivery. No resend, dismissal or manual reply override.
- **Joint release gate:** Keep the switch closed until machine, chooser and signed tag owners provide both removal and deletion coverage. Bind accepted facts and receipts to their exact sources, destinations and owed recipients; require terminal handoff or deletion-safe completion proof before compaction or cascade. A parked direct callback retains its own source. A signed withdrawal before processing blocks all proved copies of that original; loss of a source alone cancels only its attempt, not a sibling’s independent App authority. Chooser roots, prompts and tag confirmations need typed no-send and positive receipt handling, including taskless rows. Do not mount any new producer before its deletion and retention guards are wired to the same owner.
- **Scheduler:** replace scalar hook, change cursor, mixed seed and deletion completion jobs with the named entries under `jobs`. Include journal recovery even for idle accounts. Keep one installation reconciler (the returned installation job) and the independent permission refresh pass. Keep App lifecycle ingress. Use `idle` for hosted wake, quiet and mark-idle decisions and call `reconnect(runtimeId)` after durable handshake. No parallel scalar schedulers.

- Use the machine's built-in signed proof writer for direct admission, atomic App intake and bounded retries. Do not wrap or replace it. Bare `createForgeRemoteIngress()` is for isolated harnesses only; it cannot confirm tags or releases.
- `createRemoteHookCleanup` is in `remote-hook-cleanup.ts`, `remoteHookDispatch` and `resolveRemoteHookCleanupWitness` in `remote-hook-dispatch.ts`, `createRemoteHookRegistration` in `remote-hook-registration.ts`, `remoteHookDelivery` in `remote-hook-delivery.ts`, and `createRemoteGithubAppInstallationReceiver` in `github-app/remote-webhook-fanout.ts`.
- `remoteHookDispatch.prepare(db, ref)` selects hook-administration authority without authorizing a send. `send(db, {operation, fence})` is for the journal-owning services, not routes. It reserves the dispatch lease internally and rechecks the exact repository, operation, callback, attempt or cleanup claim, and credential at the owning socket. A cleanup resolver is a DB-only hint for reach and rearming, not permission to send. Cleanup never substitutes another integration. Renewal must reverify the same registrar and exact repository before changing the generation.

## Settings and execution

Authorize settings reads and mutations before invoking these services. Status and branch-rule values are safe projections; do not expose stored hook secrets, envelopes, or internal dispatch fences.

- **Status and register:** use the authorized settings procedures, not the worker registration API; do not open a caller-owned transaction around registration or provider I/O. Only the reconcile worker supplies the optional restore claim. Show pending/denied/blocked results as such. A GitHub App delivering events is not a request to create a repository hook or enable Forge.
- **Attach and update:** use `probeRemote` / `confirmRemoteProbe` as described in the [coverage handoff](remote-coverage.md). In the successful owner-write transaction, call `armRemoteHookReconcile(tx, ref)` from `remote-hook-jobs.ts` when the exact attached remote needs hook reconciliation. Choosing a new default must not rebind an installed hook, queued cleanup or verified delivery.
- **Removal:** The staged settings router's `remove` composes hook teardown. Keep it unmounted until the joint cutover; a completed preflight does not authorize removal. The settings caller owns default change, non-hook blockers and final retirement. In one transaction hold the account deletion/coverage fence, then project and exact remote locks. Use the same fence as first binding, admission, routing and dispatch. Check tasks, publication, workspace cleanup and Forge disconnection (including suspended Forge), plus unsettled work where the remote is either intake or the frozen selected or continuation destination. Include staged observations and outstanding dispatch or reconciliation pinned to this remote. Scope conservatively only for unresolved historical rows without exact ownership. Call the constructed `cleanup.beginRetirement(tx, ref)`, not a naked attached-state change. It checks pending admissions under the same owner locks, moves the row to retiring when allowed, and transfers installed and attempt evidence to cleanup. Poll the read-only `removalPreflight` (it passes `{ resume: false }` for a retiring remote). After blockers and leases clear, explicitly retry authorized Remove to resume teardown. Never poll a mutating status call. Report possible orphans from the removal response and authorized settings history, including after reload. When the same locked transaction observes `settled` on a retiring row, finalize with `retireProjectRemote(tx, {...ref, id: ref.remoteId}, "retired")` from `project-remotes.ts`. If status is pending, leave the state and target intact and surface its retry time. If attached because ingress still owns work, do not finalize or clear the source.
- **Branch policy:** use `remoteConnections(db, refs)` from `remote-connection.ts` for exact default-branch readiness. Settings refresh calls `refreshRemoteSettingsBranchRules(db, ref)` outside a transaction. Writable pinned execution checks the exact branch (including slashes) through `assertSelectedRemoteBranchRules` with its captured provider anchor. An unreadable online result preserves an exact known policy; without that evidence it is advisory. Stale authority is not a successful check. Do not copy scalar branch observations online. Offline conversion retains exact saved observations, signed and unsigned, without provider preflight. Verify their repository, branch and observation time during rehearsal.

## Receivers, admission and workers

- Mount `machine.receive(request, {kind: "legacy", projectId})` at `/api/webhooks/{projectId}` only after the switch. It authenticates only the migrated original. Mount the same function with `{kind: "remote", projectId, remoteId}` at `/api/webhooks/{projectId}/{remoteId}` for new registrations. Neither path falls back to the default or to a scalar secret. A busy `202` is not a completed admission; the transport owns recovery.
- Call `handleGithubAppWebhook(request, {...deps, receiveInstallation})` from `github-app/app-webhook.ts` for native deliveries. The signed installation ID and delivery ID identify one receipt. In one DB transaction lock current ownership and grants, batch-resolve every matching attachment, freeze routing and write normalized inbox work, complete the receipt and signal reconciliation. Zero matches also commit. No provider I/O or separate target recovery. A precommit failure leaves nothing: GitHub can retry. A lost response after commit cannot add recipients. Workers retry independently under the original source and destination; repository semantic identity still elects only one winner.
- For installation keys compare event and body hash before dispatch, including on changed lifecycle headers. Routed conflicts return 409. A content-free digest in `retry_payload` binds demand to the original installation, delivery, account, integration and credential epoch (or explicit absence). Only an exact replay with matching live authority can refresh demand. Never copy a signed body into this receipt. Reconnect refetches if demand advanced; removal and final account deletion retire the departing binding's demand and claims. Inline and scheduled reads recheck original authority and applicable lease before each send and before writing results. Project deletion does not own installation maintenance.
- The Forge `RemoteHookConsumer` from the composition above works in the supplied transaction for the exact remote. Transport verifies source and current authority; the consumer authorizes repository/remote designations and applies Forge's shared repository occurrence rules across native and direct delivery. It preserves machine facts when Forge is not activated; a winning credential is provenance, not consent to start automation. Settled scalar deliveries neither authorize nor suppress a new signed occurrence. Keep verified task ownership and dedupe against the live repository winner. Signed GitLab message IDs are scoped to one attachment and hook generation for admission and retry, independent of event and body. Do not open a separate transaction, call runtime/provider I/O, or return `admitted` before durable consumer work. A retry or missing consumer must not become a successful receipt.
- Keep the machine unmounted until the [exclusive scheduler prerequisites](pinned-ci-cutover.md#exclusive-scheduler) hold. At the joint switch use `createForgeMachineJobs(db, machine).jobs` for bounded direct retries, fact and tag handoff, CI and request work, delivery and direct retention. Never schedule broad recovery enumerations. Commit exact push, PR adoption, publication and reopen demand in the producer transaction; postcommit hints are optional accelerators only. Each retry uses the stored verified input, not a provider refetch or a fresh route selection. Keep the installation receipt on ordinary bounded retention; pending lifecycle generations belong to the installation reconciler.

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

Follow the [stopped release procedure](../../../scripts/task-repository-cutover.md). Legacy callback authentication is independent of administration. Keep authenticated App redelivery reachable during the original worker drain, then close ingress, stop writers and recheck. After any migration change, returning to the original build requires a full matched restore. Settled scalar deliveries remain history. A signed delivery to the converted route is admitted under its own remote key; its identical resend deduplicates there. Keep native installation deduplication intact.

Before opening ingress, replace scalar App fan-out with exactly one atomic route. Exercise 50 matching projects, fail the last write and check the whole receipt and inbox transaction rolls back before acknowledgement. Retry once, switch defaults and redeliver. Destinations must not change; downstream retries and grant loss must remain local.

- Before enabling the new routes, retire project-level repository, default branch, provider ID, PAT metadata, hook and automation writers in setup, onboarding, project settings, App and bot lifecycle, webhook setup and Forge activation. Switch the remaining reads in metadata, credentials, signing, task and linked checkouts, publications, runtime tools, Forge and CI, delivery, cleanup and deletion. Check fixtures too. Keep the original callback path as a signed entry to its original owner only, never as administration proof.
- Inventory unbound branch rules, hook queues and journals, incomplete project configuration, project secrets, disconnected task pins and historical checkout evidence before retiring scalar columns. Repair from the exact original evidence, not the current default or a replacement token. Preserve original deletion ownership and lease deadlines. A failed hook with an unknown provider result is not permission to send another create or to delete an unproved target.

## Hosted permission boundary — joint release gate

Do not deploy an intermediate routing configuration. Stop the old writers and confirm
there are no running tasks or unprocessed receipts. Reject the switch if any live
per-entry path can reach installation-wide project discovery, grant enumeration,
or exclusive coverage recovery. In particular, retire the scalar App selector
(`project-fanout`), project webhook ingest and scalar Forge ingress, project replay,
scalar authority and state-fact batches, and scalar routing-provider normalization
(`prepareForgeNormalizationContext` / `eligibleForgeProjects`). The legacy
missing-ID fallback cannot provide bounded discovery. It is not a fallback for
the repository-aware receiver, including on original callback URLs.

### Live lock and call map

- **Intake.** Verify the App signature and retain the same signing authority at
  receipt admission. Use `receiveInstallation` inside the single receipt
  transaction. Discover attached remotes by account, provider, origin and immutable
  repository ID. Resolve winners before taking project gates: a PAT-only
  attachment of the same repository is not an App recipient. Lock the selected
  grants and owners and recheck those exact winners before writing. For an
  explicit designation, check the case-folded slug across the whole account
  first. Refuse ambiguous matches even if only one is eligible. A unique match
  must be an eligible repository participant. Keep the final reconcile
  generation write atomic: concurrent receipts can serialize on that installation
  row, not on all its project grants. Original and remote callback URLs both go to
  `machine.receive` with the exact legacy or remote target. Direct receipt repair
  uses the retained owner and routing snapshot, not rediscovery by account slug.
- **Recovery.** Installation lease expiry, recovery claims, redelivery admission
  and response settlement use the receipt's live binding and epoch, claim and
  deadline. Skip busy bindings during claim; account SHARE and integration KEY
  SHARE protect receipt work. Keep unbound installation serialization. Failed
  atomic native intake rolls back; it does not enqueue scalar project replay.
- **Human work.** Delivery, mutation, held decisions, dead letters, FIFO and owed
  inputs take the original source key before canonical routing locks. Extend the
  proof for actual selected destinations, task/receipt owners and retained edits.
  Recheck successful frozen grants after owner waits and before settlement;
  refusal and exhaustion do not confer permission to create or deliver.
- **Start and transport.** Base signing reservation, provider read and settlement
  use the checkout pin. Credential issue and renewal fence installation token
  requests. Ordinary App mints share the binding-scoped cache and fence each
  cache-miss POST, including clock-skew retries. Per-reader and settings proofs
  cannot share mints. Local pre-send contention is not a provider failure.
  Both coordinator dispatch mark and send require the main and linked
  checkouts plus the original route, retained edits and exact destination.
  Assignment and mail recheck after task, state and input locks. Provider/reply
  sends check source and destination after lease checks. Never retain a database
  transaction while awaiting a provider response.
- **Machine work.** Fact recovery, tag reservation/restart, proof and settlement
  use the signed source and actual birth/owner pins. CI head claim, reader,
  diagnostics, settlement, expiry and review readiness use repository/head
  participants. Pinned poll and terminal receipt share exact request, destination,
  lease and repository checks. Pinned mergeability uses scoped fetch, repository
  runtime dispatch and settlement. Machine receipt enqueue and input send require
  the current winner and activation epoch; temporary suspension is retryable.
  Do not impose human frozen-revision equality on machine recipient grants.

The shared prefix takes account deletion SHARE, applicable session gates, shared
candidate-creation authority, ordered Git definition KEY SHARE and credential
locks. Each project needs its own shared access key, including for absent grants,
and exact Selected primary-key probes. A directory Selected edit takes the
exclusive project key before NO KEY UPDATE on the integration and compares the
revision. Different projects can progress; a sibling edit can invalidate a human
anchor, so a lock proof is not a cached revision. Busy discovery retries or
refuses, never substitutes a broader credential.

### Exclusive owners outside the entry path

- Candidate creation takes the exclusive account candidate key. Definition,
  binding, installation sync, disable/remove, reconnect, credential rotation,
  complete access replacement and All-mode complement changes retain their
  definition or storage fences. They are not single-project Selected edits.
- Full coverage remains for remote setup and historical probes, default-branch
  administration, hook registration, dispatch and cleanup, activation and loop
  metadata publication, and removal/deletion custody (including deletion replies
  and staged fact cleanup). Keep these separate from live inbox retries.
- Non-routed execution, push and linked-user credentials, base provisioning,
  pinned Result publication, lineage and manual/member archive retain their own
  broader handoffs. Do not route a pinned poll through manual archive or a routed
  first launch through non-routed credential admission.

Measure reached statements, including normalization and nested winner reads, on
the matched build. Exercise held unrelated owners and grants, missing-grant
insertion and same-target revocation in both orders. A broad scan or lock on a
surviving path blocks release; do not compensate with a project cap, new storage,
or an extra provider lookup.
