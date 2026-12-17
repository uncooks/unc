# Pinned Forge handoff (unmounted)

The machine shares the inbox, receipts, head leases and external causes with other Git work. Do not mount these adapters independently or run scalar and pinned producers, polling, review, delivery, wake or expiry together. The handoff assumes zero unprocessed receipts. It neither reconstructs old deliveries nor derives a live winner from scalar tag or release success.

## Admission

Construct `createForgeMachine(db, { upgrade: registration.upgrade })`. **Omit stageVerified**. The built-in writer stages signed tags and releases at first bind. Injected writers are for tests only; even a forwarding wrapper fails the writer identity check. Keep the same consumer, including its firstBind, for direct admission and recovery. Rejecting transport does not authorize refresh.

Machine restart and replay scan direct receipts only. Legacy installation parents belong to standalone recovery, not the signed restart queue. App admission is a separate integration handoff: the App owner must atomically admit authenticated work into the existing inbox with its original installation, repository and destination evidence. Do not enable a parallel per-target transport. Hook administration, human delivery and integration cursor jobs remain separate dependencies.

## Live proof

Bind the original remote and the first copy's owner interval and route ceiling. Verify the signed event, shared birth and supporting observation digests before provider reads and again under lock through confirmation and delivery. A tag must still resolve to the commit on the pinned repository. Only independent tag proof can confirm ownership. A release must match its supplied commit or, without a usable commit, exactly one commit from prior signed same-repository/tag observations no later than publication. A branch or GitHub target_commitish cannot prove that commit. Check immediately, including on replay. A missing, conflicting or damaged proof grants nothing.

Keep evidence through pending delivery and queued input. Recheck the live credential and the original follow-up subscription and revision. Losing the last frozen follow-up ends release wake and hold, not independent tag proof. Live signed copies share one semantic winner committed with the accepted input.

## Recovery and deletion

- With pinned execution selected, call committed(taskId) after push, artifact adoption and publication commits. Call restart once, refresh periodically, reconnect and accessChanged on their signals. Replay and drain interrupted work. Respect leases, retry floors and runtime session authority. Never hold DB locks over provider I/O.
- Use ci.claim/run/complete for individual jobs, demand for placement, probe for mergeability and notify for review deadlines. Preserve exact request base, task pin and publication evidence. GitLab inventory needs gitlab-ci-proof-v2 and gitlab-ci-proof-v6. Never treat missing pipeline detail as tag evidence or release an unresolved terminal hint on empty inventory.
- Deletion clocks end ordinary authority before cascade. Run guardTagBirthsBeforeProjectCascade under the live hard-deletion claim in the project deletion transaction, before removing competing task evidence. Keep delivery cancellation and remote cleanup under their owner fences.
- Registered pinned expiry protects exact live SHA witnesses independently of credentials and Retry links. Retry can rearm a head but cannot authorize a provider read. Recheck the selected reader and participating pins at send and settlement. Publish changes to all live cards reading the head, not just credential holders.
