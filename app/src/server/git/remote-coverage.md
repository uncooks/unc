# Remote coverage handoff

Repository configuration, transport and automation use exact attachments owned by the account and project. See [Repository hooks and custody](remote-hook-cutover.md) for hook wiring, offline evidence and rehearsal cases.

- Follow the [repository migration runbook](../../../scripts/task-repository-cutover.md) for the joint protocol 36 release.
- The registered `remote-app-permission-refresh` job schedules installation reconciliation when GitHub App permission evidence is older than 16 hours, including for quiet installations. No separate operator schedule is needed. The worker uses the stored permission timestamp (`permissionsCheckedAt` or `checkedAt`), not `coverageSyncedAt`; evidence that reaches the 24-hour deadline removes the App from selection.
- Repository setup checks actor admission before provider work and at socket dispatch. On save, confirm the server-held proof with membership locked before project ownership, then confirm again after setup writes to catch expiry during lock waits.
- If setup returns `git_pat_refresh_required`, the GitLab membership deadline is earlier than the account PAT records. Have an account admin refresh the PAT before retrying setup. Do not retry with another credential or publish new coverage from setup.
- `remoteConnections` is keyed by owner and remote. It projects credential readiness and stored default-branch rules independently. Branch rules are keyed by remote and branch. SSH requires a pinned attached repository but does not require automation authority; `sshReady` ignores only missing credentials.
- Prepare a new token push with `prepareRemoteCredential`, which returns the project's App, bot or PAT credential and its exact anchor. Then open a READ COMMITTED transaction, recheck with `lockRemoteCoverage` and `finishRemoteFence`, and keep the transaction open through the synchronous send. Never send from preparation alone. A stored push command whose writer is a linked account keeps its user fence.
- Use `createRemoteProvider` for admitted reads. Keep webhook admin preparation separate. Hook teardown, write dispatch, existing journals and Forge use repository-specific authority. Attaching or selecting a Git default does not connect Forge automation.

## Stopped database access

Follow the [joint release procedure](../../../scripts/task-repository-cutover.md). The migration never supplies a new signing or repository verification result. Enforce signing policy using the pinned remote and saved branch before SSH writes.

### Historical branch links

What the browser does:

- No historical branch URL is built, stored or rendered. The sidebar
  (`components/app-sidebar-right.tsx`) does not derive a `branch-pushed`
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

These tests do not establish live-forge behavior for delayed proofs, path reuse
or cached v35 links. Sidebar, v35 and SSH readers must keep the original
labels and never navigate to a replacement repository. History loads and SSH
pushes issue no probes. One open permits one proof: PAT/bot metadata plus
verification, or App metadata with at most one authorization retry. Each App
attempt can issue two installation-token POSTs including one clock-skew retry
(four total). SSH admission is independent of historical link proof.

Routes with a conflict revision remain blocked. A route without an observation after completed reconciliation is unobserved, not a failed reconciliation; it does not need an automation grant to use a verified pinned SSH checkout.

## Project settings and creation handoff

The served `appRouter.projectRemotes` exposes the repository API. It does not depend on a feature flag or the environment. Project setup inserts the verified attachment before `createOnboardingManagerTasks` so Code seeds take the attachment and base in that transaction. Skipping Git leaves seeds unpinned.

- Read coverage with `projectRemotes.coverage({accountId, repoUrl, projectId?})`. Discovery is not proof. For ordinary project creation and repository settings, use `projectRemotes.probe` with the same arguments; include `projectId` when attaching to an existing project. Show Integrations for uncovered or tied URLs. Pass the entire preview returned by the probe unchanged. Discard it on URL change or conflict. Save repeats verification; never reconstruct server handles.
- `projectRemotes.createForAccount` ({accountId, slug, description?, memoryEnabled?, defaultKinds?, playbookIds?, preview?}) returns {id, slug, accountId}. Omit preview for no Git. On successful create refetch project metadata and settings. Do not retry a completed setup on a lost response: refresh onboarding status/project list.
- Onboarding: Use coverage to populate the existing App/bot selection (kind and integrationId must match); never auto-select a PAT instead. Flush sources, draft.source, integrationId and URL. Use the **revision returned by that flush**, not a captured render revision, in probeOnboarding({accountId, repoUrl, step:"git", revision, gitToken?}). Only the PAT source sends the in-memory sealed token. Skip → Back may still have connectRepository false at Git. After success save connectRepository true and advance to Project against the flushed revision. Probe again with step:"project" and current saved revision, then createOnboarding with the creation fields, that revision, exact Project preview and same sealed gitToken for PAT only. Skip sets connectRepository false and submits neither token nor preview. Refresh stale progress, never retry against a newer draft automatically. Only PRECONDITION_FAILED with repository_runtime_required signals reconnect, not PAT denial/expiry (BAD_REQUEST); keep the user on Git for correction. The token stays in memory only. Re-read bootstrap status after completion.
- Forge Connect, Disconnect and `setForgeRoutingDefault` are separate writes for an exact attachment. Selecting a Git default is not an automation choice and does not activate Forge. Disconnect even when suspended. Catalog reconciliation is scoped to the activated attachment.
- Merge list({accountId}) / get({accountId, projectId}) by projectId with non-Git project metadata. Use defaultRemoteId (null = no Git), attached remotes and their own connection; show non-attached states for recovery only. Send accountId, projectId and returned version on configuration edits. add takes preview and name (required after first). setDefault, updateBranch (+defaultBranch), removalPreflight and remove take remoteId. Preflight blockers are advisory; switch default first if others remain. Refetch both views on successful write, projectChanged or conflict. Never retarget. Do not invalidate pinned work on a default change.
- Show `conflicted` as a repository identity block, even with working credentials. Only offer “Reverify original repository” on an attached row with a non-null `recoveryVersion` (current account admin/owner). Confirm the displayed name, URL and original provider ID. After restoring that repository at its route, explicitly call `projectRemotes.reverify({accountId, projectId, remoteId: row.id, recoveryVersion: row.recoveryVersion})`. Send the reviewed row’s remote ID and recovery version unchanged. No SSH key or client proof. Existing eligible App, bot or account PAT coverage must prove the original ID. No credential fallback on denial. SSH itself needs no new grant.
- `{status: "verified"}` clears only that marker and emits projectChanged; refetch list, get and metadata. Signed policy and other admission checks still apply to a **new** operation. Never retry work or reverify automatically. FORBIDDEN: remove the action and refresh access. CONFLICT: reload and review the current row. PRECONDITION_FAILED: verification unresolved; check the original route, Integrations and runtime. Refetch even on failure or lost response: fresh contradictory evidence can advance the marker. Ordinary probes and inventory refresh cannot clear it.
- A `quarantined` row is one the settings conversion could not confirm. Offer Verify and Remove. `projectRemotes.verify({accountId, projectId, version, remoteId})` is open to every organization member, as `add` is. It proves the repository at the saved URL, then retires the row and attaches a new one with a new ID and the same name in one transaction, so records kept under the converted ID never resolve to the new attachment. It returns `{remoteId, defaultBranch, missingBranch}`. A saved branch that differs from the provider's default is checked before the transaction that replaces the row: an existing one is kept, a deleted one is replaced by the provider's default and returned as `missingBranch`, and a failed check refuses the call with the row unedited. The repository probe comes first and commits what it observed, as for `add`, so another attachment that expects a different ID at that URL can be marked conflicted even when the call is refused. That check needs the same runtime capabilities as branch editing. PRECONDITION_FAILED: open work, a leftover worktree, a running webhook operation, or an unusable saved URL or branch name; the message says which. An unusable name is never sent, so it is not reported as missing.
- Branch editing requires matched replicas and runtimes with both `repository-bound-branches-v1` and `settings-branch-proof-v1` for GitHub and GitLab. An editor-only runtime cannot verify settings. Save checks the exact repository and branch and rejects stale proof or changed authority. A confirmed missing branch returns `BAD_REQUEST`.
- `projectRemotes.refreshBranchRules({accountId, projectId, remoteId})` rereads the signed-commit rules of that remote's default branch, then of its other saved branches. Any member may call it. Its ordinary read needs a runtime with `repository-bound-reads-v1` and `settings-branch-proof-v1`, and on GitHub also `branch-rule-credentials-v1`. Clearing the rule of a GitHub branch without classic protection takes a second read, which needs `github-branch-policy-evidence-v1`, `settings-branch-proof-v1` and `branch-rule-credentials-v1`; without it such a branch stays unread. Offer it only while the remote has one selected connection and no identity conflict. An error with a refusal code means nothing was read or saved. Otherwise it returns `{unread, stopped}`: `unread` names branches that keep their saved rule because the read was undecided, superseded or met a busy lock; `stopped` is null, or says why later branches were not read (`access`, `changed` or `member`). Branches settled before a stop stay saved, so refetch the remote and project reads on every outcome.

### Removal and deletion invariants

Establish reachable bases from frozen evidence for the pinned repository (PR target or goal source where applicable), never later defaults. Keep unverifiable history blocked. Verify seeded task pins. Require remote-aware execution, policy, task setup, hook reconciliation and Forge consumers. All claim writers (including linked execution/resume, cleanup and provider queues) must lock project before remote/task and recheck attachment. Under the account coverage fence, block removal for the exact intake or frozen selected/continuation attachment across pending transport and taskless routing, undrained mail (original and winning edit sources plus the actual destination), staged observations, and unresolved dispatch or reconciliation. Disconnect stops new authority; it does not cancel those obligations or block unrelated siblings. Hook teardown runs in stages: commit the retiring state with frozen cleanup evidence, let the dedicated worker settle it, and finalize only after a locked settled read. Settings must not perform background or provider teardown themselves. Project and organization hard deletion check hook teardown and runtime cleanup across every remote (including non-default) and retained cleanup authority before irreversible work. Do not cascade away unresolved ownership.

A quarantined row retires through the same stages, for account admins and owners. It has no repository ID, so its blockers match open tasks, recorded checkouts and migrated `history-*` rows by repository address. An address only finds blockers; it never proves identity. Saved automation does not block it, because a row that was never attached has no authority to disconnect. Successfully closed tasks do not block recovering it, but they still block removing or re-adding an attached repository. An old provider hook is reported as an orphan, to every member.

## Browser behavior and verification

- **Form ownership.** Before a probe result or confirmed write is applied, verify that its form, draft and route are still current. Do not send a write after navigation or a draft change. The server independently rechecks membership, repository identity and authority. Non-Git project settings remain on `project.update`; its input does not accept repository fields.
- **Account PATs.** Ordinary forms never ask for a token. A PAT reaches a project through account PAT management with an explicit grant. The Connection Open action focuses the account integration named by the remote. Onboarding sends the sealed token only for the PAT source.
- **Integration signals.** Coverage refetches on mount, focus and after a denial. PAT, GitHub App and GitLab bot grant removal and local unbind publish `projectChanged` to readers of each project that lost access, including when All Projects is narrowed to Selected.
- **Removal.** Preflight is advisory. A stale answer starts one refresh per dialog session: a fresh `get`, then at most one preflight at the returned version. Check again repeats that recovery on request.
- **Playbooks.** Listing and installation use attached remote metadata. Credential readiness does not decide eligibility. Verify listing and installation after first attach, access loss, last removal and reattachment.
- **Recovery.** Verify recheck with admin and member accounts. Refresh project and connection views without replaying work.
- **Hooks and Forge.** The settings row owns the selected remote's connection, webhook and Forge activation. A sibling change cannot retarget an action or an existing task.
- **Rollback.** Restore the matched database, keys, configuration, uploads, volumes and builds together. Do not start scalar readers on converted data.

### Browser verification

Exercise the served router, including the project remote journey on desktop and mobile, onboarding URL sanitization and second-tab races, and the PAT connection link to account Integrations. In the repository journey, verify real branch saves, changing the project default while a task stays pinned, and removal and recovery against the exact selected remote.
