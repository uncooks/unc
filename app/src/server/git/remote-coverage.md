# Remote coverage handoff

The opt-in API is server only. No project, task, hook or Forge route switches implicitly. See [Remote hook integration and cutover](remote-hook-cutover.md) for hook wiring, offline evidence and deployment.

- Release app and runtime together at protocol 36. Quiesce v35 jobs, sockets, app replicas and in-flight App and bot refreshes before any v36 writes. Resume only matched v36 peers. Do not roll back old readers over new bot or App capability JSON. Refresh existing bots for direct membership deadlines and generation-bound write evidence. Refresh App installations for installation permissions.
- Before enabling remote callers, schedule recurring installation refreshes through syncInstallation, including idle installations. Refresh well before the 24-hour permission deadline to allow retries. Reconciliation settles pending generations; it does not refresh quiet installations periodically. Check the stored permission timestamp (permissionsCheckedAt or checkedAt), not coverageSyncedAt: contention can defer the permission update. Stale evidence removes the App from selection.
- For setup use only the staged router described below. It checks actor admission before provider work and at socket dispatch. On save, confirm the server-held proof with membership locked before project ownership, then confirm again after setup writes to catch expiry during lock waits.
- If setup returns git_pat_refresh_required, the GitLab membership deadline is earlier than the account PAT records. Have an account admin refresh the PAT before retrying setup. Do not retry with another credential or publish new coverage from setup.
- Replace scalar connectionReadySql and resolveProjectConnections projections with remoteConnections, keyed by owner and remote. It projects credential readiness and stored default-branch rules independently. See the remote branch-rule APIs in the cutover guide. Key project_branch_rules by remote and branch. SSH needs a pinned attached repository but no extra automation read; sshReady ignores only missing credentials.
- Replace resolveGitCredential and readProjectPat fallbacks in fetch, spawn, push and renewal with prepareRemoteCredential, retaining its original anchor. Retain the linked user fence and permission grant. The caller opens a READ COMMITTED transaction, calls assertRemoteCredential first and keeps that transaction open through the synchronous send. For runtime integration split lockRemoteCoverage and finishRemoteFence around runtime admission as in the remote provider fence, retaining key and user checks. Never send from preparation alone. Only renew the same App operation. Do not enable transport until immutable path, redirect and store guards cover retry and cleanup.
- Replace createGitProviderForProject only for admitted reads via createRemoteProvider. Keep webhook admin preparation separate. Hook teardown, write dispatch, existing journals and Forge need repository-specific authority before cutover. No automatic Connect. Remove project PATs, scalar grants and repository checks only after all consumers and retained work migrate.

## Stopped database access

Follow the [joint release procedure](../../../scripts/task-repository-cutover.md). The migration never supplies a new signing or repository verification result. Enforce signing policy using the pinned remote and saved branch before SSH writes.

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

Establish reachable bases from frozen evidence for the pinned repository (PR target or goal source where applicable), never later defaults. Keep unverifiable history blocked. Verify seeded task pins. Require remote-aware execution, policy, task setup, hook reconciliation and Forge consumers. All claim writers (including linked execution/resume, cleanup and provider queues) must lock project before remote/task and recheck attachment; do not enable removal until then. Under the account coverage fence, block removal for the exact intake or frozen selected/continuation attachment across pending transport and taskless routing, undrained mail (original and winning edit sources plus the actual destination), staged observations, and unresolved dispatch or reconciliation. Disconnect stops new authority; it does not cancel those obligations or block unrelated siblings. Use the staged hook teardown contract: commit the retiring state with frozen cleanup evidence, let the dedicated worker settle it, and finalize only after a locked settled read. Settings must not perform background or provider teardown themselves. Gate **both project and organization hard deletion** before irreversible work until hook teardown and runtime cleanup use every remote (including non-default) and retained cleanup authority. Do not cascade away unresolved ownership.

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
