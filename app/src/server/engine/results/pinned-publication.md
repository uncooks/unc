# Pinned publication integration gates

This is a server-only path. Neither a saved remote ID, a successful push, nor
an available runtime enables it. Do not mount individual producers separately.

- Deploy matching app replicas and runtimes with pinned push support,
  pinned-publication-v1, pinned-merge-v1 and pinned-lineage-v1. The
  socket owner must execute the pinned policy. Drain legacy work and sockets
  before switching. Never mix scalar and pinned writers on one task.
- After pinned transport commits its succeeded push and repository-stamped
  branch artifact, pass the saved task pair, coordinator generation, cycle,
  exact push ID and SHA to continuePinnedPublication. Use the actual effect
  lease inside withProviderEffectDispatch. SSH requires the original git_push
  effect and its frozen execution witness. A superseded push returns
  skip_goal_owner without retry. A coverage failure must not undo landing or resend Git.
  Rehearse branch replacement and artifact-write failures: if the coordinator
  switches branches or the branch artifact cannot be committed, stop before
  publication. Preserve the landed push, repair its exact evidence and never
  retarget an outstanding operation to the replacement branch.
- Only a ready outcome supplies an observed open request. Result publication
  must recheck the exact frozen attempt, source item, validation release,
  generation, lease, repository, saved base, latest head and shared ledger in
  the designation transaction. Use the existing goal-owner wait/rearm mechanism
  only while the reached owner is pending or leased. After settlement, missing
  request proof fails inspect-only publication; Result cannot inherit CREATE.
  A terminal request is not permission for another CREATE. Repair,
  Accept, review, merge and repository-lineage-probe must use the exact designation
  and shared request ID, including push-originated operations without the
  original coordinator generation. Do not look up only a Result effect key.
  Fetch through current coverage on the original repository.
- Trigger-head Results link only to the retained admitted delivery's request
  number on the verified repository. No delivery means no link, and no link
  grants cleanup authority. Recheck that witness during terminal reconciliation.
  Member merge preserves conversation checkpoints. Only explicit Archive
  requests closure. Rehearse a deleted source and verify the pre-squash head
  from the immutable repository; no squash-commit or newest-attempt fallback.
- The restart producer reconcilePinnedCiDemand is for isolated use only, on
  committed artifacts and designations. Stop **all** scalar writers, claims,
  wakes and deliveries first: the aggregate table is shared. Rehearse replay
  after publication commits but before demand. That replay does not activate
  signed ingress, polling, delivery or acceptance readiness.
  Before enabling GitLab polling, consume and preserve the linked MR witness
  through inventory and settlement, not just numbers from owned artifacts.
  Replay a link-only Result without a PR artifact: a passing branch pipeline
  and failing MR pipeline on the same SHA must **not** release readiness.
- Block rollout until joint CI cutover and a repository-bound mergeability
  recheck handle each current request/head (including checking to conflict or
  ready); never schedule scalar jobs as a substitute.
  Activate pinned CI demand and settlement for account/provider/host/repository
  ID/SHA and mergeability rechecks for the exact request and current head.
  Include push, Result and adopted artifacts. Verify signed fact replay and
  polling on matching and colliding repositories. Do not start scalar jobs.
- CREATE checks the provider branch immediately before POST. The provider
  does not accept a conditional SHA; a concurrent ref move can still create
  a request. Preserve the identity but refuse a mismatched publication.
  Verify the deployed runtime reports create_refused for a staged GitHub
  no-commits validation response. A diagnostic or HTTP 422 alone does not
  release the UUID. Rehearse a later landing with new commits on that branch.
  Ambiguous writes require complete bounded source history, a unique operation
  marker and matching provider identity. Missing, edited or nonunique markers,
  inaccessible history and incomplete scans require reconciliation, never
  another POST. Neither local timestamps nor the client deadline bound ownership.

## Blocking cleanup and expiry rehearsals

Replace the legacy cleanup exclusions only together with the pinned consumer.
Both normal and late arming must inspect eligible unresolved claims from every
cycle of this task. Preserve the original UUID, cycle, project, repository,
branches and SHA. Arm against the current closure stamp and cycle. Check
current closure and lease at every dispatch and durable settlement.

1. Cancel before promotion, reopen and reclose. The old closure cannot act.
   Under task and physical branch locks the current closure may CAS the exact
   still-reserved UUID to known unsent without provider access. Prove removal
   unblocks and the displaced sender cannot promote. A lost CAS to promotion
   requires the second path.
2. Lose the ACK, cancel, reopen before settlement and reclose. Exercise
   pinned request recovery under the new close effect. Only the current closure
   may bind the positive proof to the original possible-send row and apply
   current close rules, once. Include retargeted, moved, merged and closed
   requests. Never adopt a markerless human request. Inconclusive evidence
   retains the original attachment blocker. No terminal path can create.
3. Cancel with CREATE in flight, then deliver a positive ACK. The original
   UUID now carries completed request evidence. The pinned late-arming
   consumer must retain B and the task until the current closure has handled
   that request and cleanup drains. An unresolved-only scan misses this case.
   Rehearse replay without another CREATE or duplicate close.
4. Verify retention and removal protect unresolved or undrained operations
   independently of pending cleanup effects. Mature an abandoned task past expiry
   with a reserved or possible-send UUID and no live retry. Prove task, evidence
   and removal blocker survive; run cleanup after maturity. Incomplete proof
   stays protected. Exact settlement with cleanup drained or certified no-write
   for that UUID must allow otherwise eligible retention and removal.

These rehearsals, integrated transport and Result replay, and real provider
checks for both GitHub and GitLab are release requirements, not implied by
isolated journal or simulated socket tests.
