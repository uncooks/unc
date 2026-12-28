# Repository hooks and custody

The served routes, registered workers and runtime reach share the database-owned composition in `trpc/repository-root.ts`. Repository authority uses the exact `{ accountId, projectId, remoteId }` and immutable provider, origin and repository ID. The project default is not an authorization or routing key.

## Settings and hook recovery

- Status and branch rules are safe projections. Do not expose hook secrets, envelopes, or dispatch fences. Only authorized settings mutations configure a hook. A GitHub App delivering events is neither a registration request nor consent to enable Forge routing.
- An attach or update verifies the exact repository and arms its reconciliation in the owner-write transaction. Choosing a new default must not rebind an installed hook, queued cleanup or verified delivery.
- `remoteHookDispatch.prepare` selects hook administration authority without authorizing the POST or DELETE. The journal-owning sender reserves a lease and rechecks the exact repository, operation, callback, attempt or cleanup claim, and credential at the owning socket.
- A GitHub create without a confirmed ID cannot be repeated or identified by URL. An eligible GitLab attempt can use exact marker readback. A lost DELETE reply does not authorize another send. Only explicit removal or current tenant deletion after all leases may give up with orphan reporting. Never substitute another credential to finish an old attempt.
- Branch policy retains an exact known policy when a provider read is unavailable; stale authority is not a successful check. Pinned writes check their original branch, including slash-containing names.

## Ingress, retry and delivery

- The direct route `/api/webhooks/{projectId}/{remoteId}` authenticates only that attachment. The original `/api/webhooks/{projectId}` authenticates only its migrated owner. Neither falls back to the default. Authentication on the original route does not establish hook administration authority. A busy `202` is not a completed admission; the transport owns recovery.
- Native App fanout and its receipt commit atomically. Project outcomes settle independently through their frozen remote recipients. Compare event and body digest before dispatch for existing receipt keys. Conflicting authenticated replays are rejected. Only exact redelivery with matching live installation authority can refresh recovery demand. The receipt does not contain a signed body. Idle installations still need independent permission refresh; receipt recovery does not refresh quiet installations.
- The Forge consumer uses the intake transaction. It can observe repository facts without an active routing loop, but a valid observation does not grant permission to route, send or create tasks. Pending observations are not eligible for taskless expiry; terminal rows retain replay evidence. GitLab signed message IDs identify retries only on their exact attachment and hook generation. Delivery and commit times are not push revisions.
- Retry uses the stored verified input, not a provider refetch or a fresh route selection. Preserve original source, accepted destination and winning edits through ordinary Start, queued input and handoff. Reclaim expired pre-frame attempts; a possible frame requires an authenticated verdict for that exact attempt. An absent process or changed incarnation is not proof of non-send.
- Outbound reply reconciliation checks the original marker on the recorded repository, target and author. For a projectless identity prompt, both source and destination count. Missing or ambiguous results do not prove delivery. Re-arm the original read, never automatically repost. Keep unresolved custody after disconnection or restart.

## Removal and tenant deletion

Removal and tenant deletion share the same owner locks as admission and dispatch. Check all attachments (including non-default) and both source and frozen destination custody before irreversible work. Preserve direct signed deliveries, observations, linked workspaces, possible sends and dispatched pushes missing reports. A timeout is not a push receipt. An account deletion supersedes project deletion but still owns the original cleanup evidence.

Removal preflight is advisory, read-only and safe to poll. An authorized Remove request begins retirement under the account, project and exact remote fences. It transfers installed and attempt evidence to cleanup; provider work does not run inside the owner-write transaction. After leases and blockers clear, an authorized retry can finalize the locked settled row. Keep evidence and retry time while pending. Report possible provider orphans in the response and authorized settings history.

## Hook rehearsal cases

In an isolated rehearsal, exercise signed delivery on both route forms, atomic installation fanout with a failure at the last write, exact replay after changing the default, scoped retries and revocation, guarded tenant deletion, and registered cleanup expiry.

These cases are not deployment gates. The [clean-stop migration runbook](../../../scripts/task-repository-cutover.md) is the sole deployment sequence.

## Live lock and call map

- **Intake.** Verify the App signature and retain the same signing authority at
  receipt admission. Use `receiveInstallation` inside the single receipt
  transaction. Discover attached remotes by account, provider, origin and immutable
  repository ID. Resolve winners before taking project gates: a PAT-only
  attachment of the same repository is not an App recipient. Lock the selected
  grants and owners and recheck those exact winners before writing. Admission
  retries a busy row only before it resolves winners, and only under the binding it
  first observed. After that a busy row fails the delivery with nothing recorded, so
  winners and routing are decided once and a redelivery decides again. For an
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
  atomic native intake rolls back and requires authenticated redelivery.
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

## Exclusive owners outside the entry path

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
insertion and same-target revocation in both orders. An unbounded scan or exclusive coverage lock is not acceptable on a
per-entry path; do not compensate with a project cap, new storage,
or an extra provider lookup.
