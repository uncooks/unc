# SQL round-trip budgets: final measurements

S/T/C means driver statements / BEGIN-transactions / pool checkouts; baseline cells use `S / T · C`. Transaction controls, failed attempts, postcommit descendants and trailing work stay charged. Warm rows below use one fresh successful fixture per flow; cold authentication, replay, intentionally conflicting commands and due work are separate. These are empirical observations, not universal latency or complexity guarantees.

## Measurement contracts

The product harness drives due jobs with explicit ticks and settles each job's post-commit descendants before the next job polls. Each job and the runtime-effect sweep sample database time after the preceding producer commits. Queued direct-drain SQL belongs to its requesting phase. The unrelated-owner start fixture orders accepted-spawn reservation, Spawned completion and the assignment-head read, then emits Idle with zero active drain passes. The real response checkpoint defines the response boundary. Cold/warm startup exercises eager runtime signals.

Document-chat `settled` uses transaction-BEGIN ownership at its lower boundary. A transaction whose BEGIN precedes that boundary contributes its post-boundary statements to `settledPriorTail`. Physical frame checkpoints and cumulative/total gates include every statement. The cold settled budget is 29 statements.

On an N100 chat-mean failure, diagnostics print at most 15 lines of normalized SQL-family deltas with new-shape markers and SHA256 identifiers. `runtime-load-chat-families.json` provides the diagnostic reference decomposition of 1,355 statements across 30 chat operations; concurrent gates derive from `runtime-load-calibration.json`. The fake runtime answers ListWorktrees with a schema-validated empty terminal page, and the workload asserts that maintenance requests it. Inventory classification returns without candidate SQL for an empty page.

## Baseline provenance

- **C1a chat:** `db7cba82c:app/tests/concurrency/SQL_BUDGETS.md`, closed-accounting 30-run baseline.
- **C1b product:** `6fac5b268:app/tests/concurrency/SQL_BUDGETS.md`, 35-run acceptance/mutation/MCP baseline.
- **C1c runtime/scheduler/background:** `ff4511332:app/tests/concurrency/SQL_BUDGETS.md`, five-run baseline. The assignment records the C1c N 100 closed reference at **25,647S/6,546C** ([task 1671](unc://unc/task/1671)). Extended retention50 and graph32 fixtures are labelled separately where no original C1c row exists.
- **Measured configuration R1:** exact generation/incarnation-matched reconciliation fact batching; production source `52d624784`, frozen pins `8f144d8ef`. Chat/product/background rows are measured costs, not projections. Configuration R0 has the same other batch-admission checks but no equality requirement between observed/current execution generation and spawn incarnation; R1 requires both exact matches. Complete flow rows and logs are retained with the task artifacts.

## Chat before / after

Warm; frame and settled are cumulative from request entry. Mention frame/recipient delivery can overlap spawn recovery and remain report-only; its exact claim/fence and combined/total limits remain binding.

| flow    | C1a frame                 | final frame S/T/C | C1a settled               | final settled S/T/C | C1a total                 | final total S/T/C |
| ------- | ------------------------- | ----------------- | ------------------------- | ------------------- | ------------------------- | ----------------- |
| plain   | 134 / 11 · 39             | 40/3/10           | 139 / 12 · 42             | 52/5/14             | 167 / 18 · 51             | 80/11/23          |
| doc     | 221–249 / 20–22 · 65–76   | 66/3/10           | 289–305 / 27–28 · 85–91   | 104/8/19            | 317–333 / 33–34 · 94–100  | 132/14/28         |
| assess  | 287 / 24 · 74             | 42/3/10           | 292 / 25 · 77             | 54/5/14             | 329 / 32 · 88             | 79/10/22          |
| mention | 635–654 / 45–48 · 230–238 | 435/35/125        | 867–881 / 73–75 · 303–306 | 479/38/135          | 951–965 / 85–87 · 341–344 | 548/50/158        |

All four final warm flows have zero rollbacks and zero lazy publication groups. The assess chat keeps the Result review, so it carries no resume commit. Mention pre-frame publications remain separately charged; do not infer zero pre-frame publication from plain/doc/assess. Replay is 7/0/7 and emits no duplicate input. Auth is 4/0/0 in the in-process chat trace; HTTP auth is separately exercised.

## Product before / after

Warm successful requests; acceptance admission and accepted are not interchangeable. Full totals include separately measured due/teardown work. Ask/assign command-conflict cases are excluded from the successful-row comparison but retained in the full raw ledger.

| flow            | C1b settled               | final settled S/T/C | C1b total                     | final total S/T/C | final due S/T/C |
| --------------- | ------------------------- | ------------------- | ----------------------------- | ----------------- | --------------- |
| start-task      | 564–572 / 40–42 · 219–221 | 248/20/56           | 645–653 / 53–55 · 252–254     | 323/33/83         | 75/13/27        |
| ask-agent       | 213 / 19 · 76             | 106/8/17            | 242 / 25 · 86                 | 135/14/27         | 29/6/10         |
| assign          | 218 / 19 · 77             | 108/8/18            | 247 / 25 · 87                 | 137/14/28         | 29/6/10         |
| approve-plan    | 237 / 20 · 75             | 108/5/16            | 360 / 40 · 124                | 144/12/28         | 36/7/12         |
| answer-question | 185 / 19 · 71             | 86/7/18             | 214 / 25 · 81                 | 115/13/28         | 29/6/10         |
| accept-merge    | 632 / 48 · 153            | 387/23/75           | 1531–1678 / 152–172 · 473–527 | 1308/126/366      | 598/78/162      |
| accept          | 387 / 16 · 45             | 160/4/11            | 1057 / 97 · 312               | 813/79/242        | 335/50/107      |
| accept-no-round | 250 / 11 · 37             | 108/3/11            | 546 / 52 · 144                | 322/34/82         | 122/23/45       |
| goalie-accept   | 493–501 / 35–37 · 142–147 | 325/24/75           | 740–748 / 66–68 · 224–229     | 690/58/154        | 216/23/51       |

Final acceptance admission: merge 31/3/9, accept 160/4/11, no-round 108/3/11, goalie 314/22/71. Memory application 1/10/200 retains 44/3/4,47/3/4,503/27/28; sixteen and 200 shared-memory edits use the same batched units. Goal MCP wrapper is 20/4/4, with both fresh authority phases retained; the journal INSERT and auth remain separately charged. Exact ask/assign invocation replay is 38/3/10 even with 100,000 journal rows; start replay 8/0/7, approve/answer 6/0/5, goalie 60/6/24.

### Integrated first-start gate and audit

Actual closed warm settled **248/20/56**, below **250 statements /60 checkouts**; cold 255/21/58, replay 8/0/7. Zero and 100 unrelated owners both measure 248/20/56. No above-target exception is requested. Fixed receipt normalization is **275/21/71** and is not the integrated gate. Due work is 75/13/27; due MCP 17/2/7 stays separately charged.

The [44-candidate checklist and per-statement retained-purpose/checkout residual audit](unc://unc/artifact/39005) maps all 10 B / 11 C / 23 D candidates to callers and retained identities; [raw base/final SQL ledger](unc://unc/artifact/39006) counts every eliminated statement once. Thirty-nine candidate statements and 47 additional unique statements account for 334→248; two candidates are already retained on the base and three are retained safety/anchor reads. This is not an irreducibility claim.

| connection/phase        | base S/T/C | final S/T/C | scope                                                          |
| ----------------------- | ---------- | ----------- | -------------------------------------------------------------- |
| pre-tx                  | 107/3/6    | 57/3/6      | DB-only preparation; no retained writer authority              |
| runtime_spawn           | 112/7/22   | 89/7/22     | fresh claim/dispatch/socket fences and I/O boundaries retained |
| postlude                | 16/1/9     | 14/1/9      | lease/claim/wire/recovery reads retain their boundaries        |
| state receipt           | 44/3/8     | 38/3/6      | same-commit lifecycle/transcript plus late retention           |
| spawn receipt           | 40/4/5     | 35/4/4      | fresh scalar owners; final committed card capture              |
| auth                    | 4/0/4      | 4/0/4       | session/user/account/settings reads remain charged             |
| mailbox + purge + other | 11/2/5     | 11/2/5      | all asynchronous descendants charged                           |

Preparation/configuration reuse is exact-Tx and mutation-aware: current locked owner rows and RETURNING values feed downstream helpers; immutable launch material is separate from writer authority. Connection grouping ends before provider/credential/socket I/O. Claim commits before wire, final socket fence, same-commit transcript coverage and durable recovery markers remain intact.

## Runtime signals before / after

Warm real socket on the task #1791 S4 guardrails; ACK is synchronous send time, lane includes cursor/background settlement. ACK overlap with the cursor writer can vary; the cold/warm/replay ceilings remain independently pinned. Telemetry snapshots without protocol ACK report only lane. Follow-up quiescence/effect work remains independently charged and gated, not credited as receipt savings.

| signal                                       | C1c ACK     | final ACK S/T/C | C1c lane    | final lane S/T/C |
| -------------------------------------------- | ----------- | --------------- | ----------- | ---------------- |
| AgentStateChanged working→idle               | 44 / 3 · 9  | 28/2/4          | 44 / 3 · 9  | 33/2/4           |
| AgentStateChanged working→idle pending input | 82 / 7 · 18 | 55/4/7          | 82 / 7 · 18 | 55/4/7           |
| AgentStateChanged idle→working               | 21 / 1 · 3  | 20/1/3          | 35 / 3 · 5  | 33/3/5           |
| AgentExited                                  | 47 / 1 · 2  | 27/1/2          | 58 / 3 · 4  | 34/2/3           |
| AgentStateChanged non-live→working           | 36 / 2 · 4  | 37/2/4          | 50 / 4 · 6  | 50/4/6           |
| AgentStateChanged live→working               | 18 / 1 · 3  | 15/1/3          | 24 / 2 · 3  | 22/2/3           |
| AgentStateChanged live→working local viewer  | 18 / 1 · 3  | 15/1/3          | 27 / 3 · 4  | 25/3/4           |
| ClaudeUsageReport                            | 7 / 1 · 1   | 8/1/1           | 7 / 1 · 1   | 8/1/1            |
| CodexUsageReport                             | 7 / 1 · 1   | 8/1/1           | 7 / 1 · 1   | 8/1/1            |
| ClaudeUsageReport local viewer               | 11 / 2 · 2  | 12/2/2          | 11 / 2 · 2  | 12/2/2           |
| CodexUsageReport local viewer                | 11 / 2 · 2  | 12/2/2          | 11 / 2 · 2  | 12/2/2           |
| ActiveAgents                                 | —           | —               | 67 / 5 · 12 | 37/3/9           |
| ContextLength local viewer                   | —           | —               | 14 / 3 · 3  | 15/3/3           |
| WorktreeChanged                              | 27 / 1 · 2  | 16/1/2          | 32 / 2 · 2  | 22/2/2           |
| InputSent                                    | 9 / 1 · 1   | 10/1/1          | 9 / 1 · 1   | 10/1/1           |
| AgentSpawned                                 | 33 / 2 · 9  | 28/3/3          | 33 / 2 · 9  | 28/3/3           |
| ExternalMcpCall                              | 9 / 1 · 1   | 10/1/1          | 14 / 2 · 2  | 15/2/2           |
| ContextLength                                | —           | —               | 11 / 2 · 2  | 12/2/2           |
| TokenUsage                                   | —           | —               | 6 / 1 · 1   | 7/1/1            |
| AgentResponseDelta                           | —           | —               | 6 / 1 · 1   | 7/1/1            |

live→working restates the working state, turn and incarnation the agent row already holds, so it writes only the status-line event and the per-agent stream high-water: no lifecycle fact, owner mutation or capacity statement.

Fresh ActiveAgents unchanged-owner snapshots have size-independent authoritative installation; changed groups retain per-group lifecycle writes. Exact completed replay remains idempotent. Receipt completion is 11/1/1 with 0 or100 unrelated task owners; bounded history/replay tests include10,000 and 100,000 historical receipts.

### Runtime gate-cap accounting (#1791)

Every gate acquisition adds exactly one transaction-local `set_config` statement.
The socket spec pins both the total statement count and the acquisition/cap count
for each cold/warm/replay path. Warm cap costs are 2 for working→idle,
idle→working, exit, live→working (including a local viewer), spawn and worktree;
4 for pending-input idle and the non-live stale-hint retry; 3 for ActiveAgents;
and 1 for each other signal. Completed receipt replay costs 7/1/1 with one cap.
The unchanged/one-changed/three-changed ActiveAgents witnesses are 37/3/9,
52/4/11 and 71/6/13, each including exactly three caps, independent of owner
population. Changed groups share one due-work lock/update pair and one root-final
card statement. Chat checkpoint ceilings retain their owner-work bounds and add
the exact cap count separately; the trace keeps every statement, and total cap
count must equal the authority gate acquisition count.
Admission separately executes one budget-setting statement per
transaction attempt, plus one cap before each NOWAIT gate attempt; the retry
specs assert failed attempts roll back rather than waiting on the gate.

The N100 load retains its calibrated statement bounds after
subtracting only these individually verified cap statements. Gate SELECTs,
all other SQL, checkouts and transactions remain charged. Raw load reports and
`SCHEDULER_GATE_CAP_COST` retain every statement and each per-pass cap cost;
the same one-cap-per-gate adjustment applies to calibrated statement totals,
buckets and operation means. Their non-cap SQL ceilings and every checkout and
transaction ceiling remain unchanged.
A measured 15-pass window has 132 caps (8.8 per pass); its highest-cost pass
is 666 statements including 32 caps, so its calibrated cost is 634, below 642.
This is statement-count accounting, not a wall-clock timeout increase.

## Scheduler before / after

One real connected-runtime pass: claim→pass→complete→settled. Idle/vetoed population comparisons use the same work and clocks; no size-dependent loop is credited by omitting trailing work.

| fixture       | C1c closed total | final closed total |
| ------------- | ---------------- | ------------------ |
| idleN1        | 200 / 37 · 74    | 32 / 4 · 12        |
| idleN50       | 200 / 37 · 74    | 32 / 4 · 12        |
| vetoedN1      | 246 / 39 · 95    | 41 / 5 · 15        |
| vetoedN50     | 651 / 57 · 266   | 41 / 5 · 15        |
| vetoedWarmN1  | not captured     | 31 / 4 · 12        |
| vetoedWarmN50 | not captured     | 31 / 4 · 12        |

Runnable demand N 1/N 50 is 309/23/71 and N 100 is 310/23/71; ten tasks/capacity3 is 856/60/169. Existing claimed first-start is 272/21/62; its claims stage60/2/6 contains 57 lifecycle statements (exact pin). Mixed49/99 blocked recipients both 59/6/19; approved release143/10/30. Those are demand scenarios, not the N 100 signal workload (which starts no tasks).

## Retention and memory graph before / after

Each job drains one item/batch to quiet, including its final empty poll. Run is the costliest batch; total is the complete drain.

| job                                                               | C1c batch                  | final batch      | C1c total                  | final total      |
| ----------------------------------------------------------------- | -------------------------- | ---------------- | -------------------------- | ---------------- |
| retentionGroup1                                                   | 250 / 12 · 17              | 184 / 12 · 16    | 254 / 13 · 18              | 188 / 13 · 17    |
| retentionGroup10                                                  | 3706 / 84 · 125            | 602 / 75 · 106   | 3710 / 85 · 126            | 606 / 76 · 107   |
| retentionGroup50                                                  | extended fixture: see note | 2442 / 355 · 506 | extended fixture: see note | 2446 / 356 · 507 |
| memoryGraphRefresh                                                | 53 / 6 · 15                | 27 / 4 · 10      | 60 / 7 · 17                | 34 / 5 · 12      |
| memoryGraphRefreshBatch32                                         | extended fixture: see note | 224 / 53 · 60    | extended fixture: see note | 231 / 54 · 62    |
| effectRuntimeAgentExit                                            | 36 / 4 · 19                | 16 / 1 · 3       | 38 / 4 · 21                | 17 / 1 · 4       |
| agent_spawn_request (pending_input: queued input, no live socket) | 71 / 4 · 20                | 30 / 1 · 3       | 73 / 4 · 22                | 31 / 1 · 4       |
| effectGoalResultReview                                            | 128 / 7 · 76               | 82 / 6 · 11      | 130 / 7 · 78               | 83 / 6 · 12      |

The graph32 fixture is 512 memories × 8 chunks in 16 clusters with one memory re-chunked in each of 8 clusters. Its per-statement reference writer measures 1,175/131 batch, 1,182/132 total; the refresh with writer-only dirty rows and a project scan for short chunks measures 224/53/60 batch, 231/54/62 total. Its two fresh-read batches add eight statements. Budget limits retain two statements of lease-renewal headroom. Its 8 dirty memories / 64 dirty chunks / 1,255 short chunks / 1,527 expanded sources / 48 batches are distinct from the one-dirty-memory fixture. The extended retention50 baseline is 66,070 statements; original C1c captures only 1/10 groups. Final retention50 is 2,446/356/507 total with exactly three full inspections; no claim is made that this is an original C1c 50-group row.

## N 100 workload, measurement boundaries and modes

PG18; 100 agents/30 tasks/one runtime; pool 20;10ms driver delay; 600 frames at 20/s,30 chats at 1/s,15 serialized passes every 2s,64-frame window. Measurement begins before Handshake, spans setup/steady/trailing, and appends raw evidence before assertions/cleanup even on setup failure. Setup snapshot timing/counts and delayed setup descendants remain separately identified; closed steady accounting retains their executed work.

Query/client/driver-tx/op identities, checkout request/acquire/release, pool occupancy/waiting, and lane enqueue/start/end are retained. A separately labelled harness-only observer samples waiter/blocker backend identities every 100ms, with attempted/completed/missed coverage and unresolved mapping counts. Checkout duration, lane queueing and sampled DB lock wait are distinct. Raw journals preserve sub-interval limitations and transactionid ambiguity; sample×0.1s is an aggregate occupancy estimate, not exact per-acquisition duration.

Normal/diag share the same layer; UNC_LOAD_DIAG changes metadata only for this selected case. Exact mode-only pending-input SQL differs in exclusion-list length/placeholder numbering; collapsed query families match. Conditional preflights, owner inspections and delayed Handshake descendants retain their original client/tx/op/window; no relabelling or omission reconciles the modes. The [final matched comparison](unc://unc/artifact/39013) and raw journals linked below retain identities and resolutions; configuration R0 matched observations in artifacts38988/38990 are separate from calibration cohort A and frozen-pin proof cohort P. An unexplained mode difference requires controlled additional runs; six observations alone prove no equivalence.

### Named configuration observations (not final proof)

| configuration                                                 | pass statement p95 | pass checkout p95 | interpretation                             |
| ------------------------------------------------------------- | ------------------ | ----------------- | ------------------------------------------ |
| unbatched candidate-page / presence-only observation          | 699                | 160               | separate recorded scheduling configuration |
| batched candidate preparation / combined deadline observation | 696                | 157               | separate recorded scheduling configuration |

## N 100 closed before / after and frozen proof

C1c closed reference: **25,647 statements / 6,546 checkouts**. Direct C11 base and final use identical measurement, workload, pool and delay settings. Every row below passes all closed totals/buckets and ACK/order/chat assertions; final rows also pass the frozen concurrent gates. No signal or trailing work is omitted.

| stage / mode          | independent run S/C pairs          | interpretation                                    |
| --------------------- | ---------------------------------- | ------------------------------------------------- |
| C11 base / normal     | 15623/2617, 15748/2645, 15786/2668 | unchanged production baseline                     |
| C11 base / diag       | 15701/2633, 15749/2648, 15823/2637 | same common measurement layer                     |
| frozen proof / normal | 15594/2551, 15540/2542, 15565/2545 | consecutive 3/3 PASS; cohort P normal stratum     |
| frozen proof / diag   | 15575/2545, 15575/2548, 15592/2552 | consecutive 3/3 PASS; cohort P diagnostic stratum |

Frozen-pin proof cohort P uses pin/source identity **`8f144d8ef`** and configuration R1; all 2,066 measured-input hashes match its manifest. Setup snapshot is **431/3/9** in all base/calibration/proof observations. Cohort P snapshot elapsed is 5590.0–5676.0 ms (base 5649.0–5708.0 ms), against a 30-second setup deadline.

### Concurrent empirical regression envelope

The N100 fixture represents a newly created runtime and explicitly seeds its zero receipt-retention counter, matching production creation. Its measured SQL window excludes fixture initialization but includes every workload statement. Legacy missing-counter initialization and bounded receipt pruning remain covered by the receipt-retention cases in `runtime-signal-receipts.postgres.test.ts`; their timing-dependent sweep ownership is not part of this new-runtime workload. Existing SQL/checkout ceilings remain unchanged and conservative.

Gate = **max + 3 × sample SD**, denominator **N−1**, rounded upward to four-decimal means or integer p95. Fail closed if **3SD > 10% of mean** for mean ≥10; below 10, absolute tolerance is 1 in that metric's units. Each normal and diagnostic stratum must pass independently. Pool only after query/client/tx/op/window reconciliation; unexplained differences require additional controlled runs and a causal resolution. Never silently discard outliers or widen pins. This is an **empirical regression envelope, not statistical assurance**.

**Calibration cohort A** contains **12 observations: normal 6 / diag 6**. Subcohort A1 has normal3/diag3; A2 has normal3; A3 has diag3. [Raw values, N, mean, max, sample SD, guards and ceilings](unc://unc/artifact/39011) are reported separately by mode and pool and reproduced from committed `runtime-load-calibration.json` using `scripts/calibrate-runtime-load.ts`. All mode and pooled guards pass. Every observation is retained. Calibration and passing proof are disjoint cohorts.

**Empty-claim branch witness W:** a heavy30-candidate pass has30 guarded inspections +4 ordinary boundaries, or35 transactions with one empty SKIP LOCKED claim. A2 normal3 and A3 diagnostic1/3 reproduce the35-transaction branch with exact driver identities. [Gate configuration Q34 (pin identity `1fa3ec323`) exceedance evidence](unc://unc/artifact/39012) retains the35 >34 observations. Cohort A derives the frozen ceiling **37** from max35 +3×sample SD0.452267, with upward integer rounding. Other concurrent ceilings are lower than Q34’s; closed caps are equal. Comparison gate configuration Q9.6 has transaction-mean ceiling9.6, exceeded by five A1 samples. The number of existing guarded inspections varies with receipt/advisory progress under fixed arrivals; it is not a new mandatory writer transaction.

**Frozen-pin proof cohort P** comprises independent normal3→diag3 processes on the frozen pins: both strata pass3/3. No cohort A observation is counted as cohort P. The proof contract requires frozen pins and unchanged source/instrumentation/workload; relevant changes invalidate the affected sequence.

| concurrent gate                         | fresh proof range | frozen ceiling |
| --------------------------------------- | ----------------- | -------------- |
| operation.signal:AgentStateChanged.mean | 23.4567–23.4900   | 23.6556        |
| operation.chat.mean                     | 45.1667–45.2000   | 45.2453        |
| operation.pass.mean                     | 162.7333–165.7333 | 171.547        |
| operation.signal:InputSent.mean         | 9.0200–9.0200     | 9.02           |
| operation.signal:ExternalMcpCall.mean   | 9.0000–9.0000     | 9              |
| operation.signal:WorktreeChanged.mean   | 16.7600–17.0100   | 17.2391        |
| scheduler.mean                          | 162.7333–165.7333 | 171.547        |
| scheduler.p95                           | 635.0000–637.0000 | 641            |
| scheduler.transactions                  | 9.7333–10.0667    | 10.4131        |
| scheduler.transactionP95                | 34.0000–34.0000   | 37             |
| scheduler.checkouts                     | 48.2667–48.7333   | 49.763         |
| scheduler.checkoutP95                   | 96.0000–98.0000   | 102            |

Independent hard caps stay **16,049S/2,689C** for N 100 and **18,732S/3,200C** for demand. The following maxima cover every closed accounting bucket, separately from per-operation concurrent means.

| closed bucket            | fresh proof maximum S | unchanged ceiling S |
| ------------------------ | --------------------- | ------------------- |
| chat                     | 1356                  | 2697                |
| pass                     | 2486                  | 8672                |
| runtime/other            | 1214                  | 1585                |
| signal:ActiveAgents      | 0                     | 29                  |
| signal:AgentStateChanged | 7047                  | 7341.69             |
| signal:ExternalMcpCall   | 900                   | 945                 |
| signal:Handshake         | 0                     | 18                  |
| signal:InputSent         | 902                   | 948                 |
| signal:WorktreeChanged   | 1701                  | 1723.06             |
| trailing                 | 0                     | 10                  |

`total + idle + periodic` partitions all observed SQL in the flow harness. Idle polls and periodic safety heartbeats remain separately charged; neither is credited as a saving. N 100 uses its closed buckets plus trailing attribution, not the product fixture's due-work partition.

## Matched contention: baseline → final

N 100 starts no tasks: first-start savings are not credited as contention fixes. The common layer identifies the receipt-retention counter as the dominant blocker. Completion/retention is finalized after owner/card/due-work preparation and before final wakeups, reducing hold time without moving receipt completion out of its commit. Scheduler advisory preparation uses one joined task/state/coordinator snapshot instead of three scopes; all writer locks/currentness checks remain. Runtime publication seeds only the final committed card capture, never an initial pre-image.

| statement owner   | base samples / waiter-seconds | final samples / waiter-seconds | disposition                                                              |
| ----------------- | ----------------------------- | ------------------------------ | ------------------------------------------------------------------------ |
| receipt retention | 6184 / 618.4                  | 117 / 11.7                     | fixed in receipt root finalization owner                                 |
| tasks             | 1284 / 128.4                  | 202 / 20.2                     | upstream blocking reduced; bounded residual deferred by owner decision12 |
| runtimes          | 191 / 19.1                    | 95 / 9.5                       | bounded residual deferred by owner decision12                            |
| task_states       | 38 / 3.8                      | 11 / 1.1                       | bounded residual deferred by owner decision12                            |
| scheduler_wakeups | 9 / 0.9                       | 17 / 1.7                       | bounded residual deferred by owner decision12                            |

100ms sample×0.1s estimates cumulative waiter occupancy, not exact lock duration or distinct acquisitions. SQL identifies the statement owner, not necessarily the physical relation behind a transactionid wait. [Matched per-run measurements, blocker/backend/driver-tx/op witnesses and coverage](unc://unc/artifact/39013) retain these limits. Residuals are measured observations, **not irreducibility claims**; [owner decision 12](unc://unc/task/1671/12) approves deferring further owner/retention/runtime/wakeup tuning. No schema, lock-policy or invariant change is included.

| metric                                   | base six-run range | final six-run range |
| ---------------------------------------- | ------------------ | ------------------- |
| checkout p50 ms                          | 0.097–0.111        | 0.101–0.107         |
| checkout p95 ms                          | 0.608–34.857       | 0.395–0.419         |
| checkout max ms                          | 103.7–219.3        | 16.3–49.7           |
| sampled max pool / waiting               | 20–20 / 3–6        | 14–16 / 0–0         |
| state ACK p95 ms                         | 5327.6–5655.4      | 1283.3–1383.0       |
| input ACK p95 ms                         | 4840.1–5327.7      | 304.1–337.4         |
| MCP ACK p95 ms                           | 1539.1–1750.2      | 538.5–601.8         |
| worktree ACK p95 ms                      | 616.3–712.2        | 584.3–685.0         |
| chat frame p95 ms                        | 2202.1–6027.1      | 786.7–1022.7        |
| pass execution p95 ms                    | 8539.8–10249.5     | 7793.1–8216.5       |
| scheduled pass arrival→completion p95 ms | 16762.0–19427.6    | 16641.4–17093.2     |
| signal lane queue p95 ms                 | 3620.6–3799.1      | 695.4–843.9         |
| steady→quiet ms                          | 38215–39841        | 37984–38519         |
| ACK throughput to final quiet /s         | 15.060–15.701      | 15.577–15.796       |
| statements after retention max / mean    | 7 /2.048333        | 4 /1.340000         |

Worktree latency is mixed; no universal latency-improvement claim is made. Pass execution excludes serialized-chain queueing; scheduled arrival-to-completion includes it (steady-boundary timestamp +2s×(index+1), sub-millisecond boundary-write offset). Receipt completion at 0/100 unrelated owners is 11/1/1 including one gate cap; first-start independently stays 248/20/56. No other closed SQL/checkout cap rises. Six-round real-PG crossed receipt/chat/task/retention stress has zero 40P01, lock timeouts or hidden driver retries. Injected finalization failure commits no receipt/transcript/counter and emits no ACK; savepoint registration restoration and live outer-Tx callbacks are tested.

Final proof has zero mode-only normalized SQL families and two mode-only exact/window/origin tuples: conditional chat preflight (diag 2/client7/chat#5/autocommit after tx291 COMMIT) and pass#6 candidate pages (diag 2/client10, diag 3/client1) differing only in exclusion-list arity/placeholder numbering. The same families and conditional paths occur in both modes across independent calibration/control cohorts. Delayed Handshake/ActiveAgents descendants keep their original op and execution window. All twelve base/final journals have zero query-end driver errors. Waiter mappings have zero unresolved samples; blocker mappings retain **40 base /7 final ambiguous links**, with candidate identities rather than invented unique attribution. Completed/attempted/missed sample counts, interval coverage and gaps are reported per run in the linked evidence.

## Reconciliation configuration R0 / R1 count comparison

Cohorts A and P use configuration R1. [Complete R0→R1 count differences](unc://unc/artifact/39009) include scheduler stage/owner splits; first-start and all chat successful closed rows have equal counts. Independent clock-dependent fixtures do not isolate a causal effect of the batching predicate on every asynchronous count.

| measurement                                   | configuration R0       | configuration R1       |
| --------------------------------------------- | ---------------------- | ---------------------- |
| first-start warm S/T/C                        | 248/20/56              | 248/20/56              |
| goalie accepted S/T/C                         | 285/17/64              | 289/18/67              |
| goalie admission S/T/C                        | 310/21/68              | 314/22/71              |
| goalie settled / full S/T/C                   | 321/23/72 /503/48/126  | 325/24/75 /507/49/129  |
| working→idle ACK cold /warm S/T/C             | 33/2/5 /28/2/4         | 31/2/5 /29/2/4         |
| working→idle complete lane cold /warm         | 33/2/5 /31/2/4         | 33/2/5 /31/2/4         |
| runnable demand N100 S/T/C                    | 309/23/71              | 310/23/71              |
| ten tasks/capacity3 S/T/C                     | 851/60/170             | 856/60/169             |
| N100 independent calibration normal S/C range | 15557–15638 /2543–2557 | 15485–15574 /2532–2547 |
| N100 independent calibration diag S/C range   | 15450–15569 /2533–2544 | 15543–15610 /2541–2555 |

Configuration R0 cohort B is retained in [artifact39004](unc://unc/artifact/39004), excluded from R1 calibration/proof metrics. The R1 calibration rows in this comparison refer to subcohort A1 (normal3/diag3), not aggregate cohort A or proof cohort P.

## Receipt finalization lock inventory

### Global late-lock order

Existing owner-specific prefixes (authority gates/runtime, Canvas/chat, goal-first task, state/agent and due-work owners) and project card counters precede **receipt completion/retention**, which precedes the **ascending scheduler wakeup batch**. Publication recovery marker insertion follows without taking owner/card/chat locks. Runtime/signal keys order multiple receipt finalizers. No finalizer may take an owner/card/chat lock, queue a preparation, or produce due demand.

`dispatch-collection.ts` runs all owner/card precommit preparations, drains task due work and document-sync demand, executes receipt finalizers, then seals and flushes wakeups. Root rollback covers every phase. Savepoint rollback restores finalizer registrations; released savepoints do not execute finalizers. The callback receives the live outer handle, not a released savepoint handle. Completion/retention and transcript stay in the same transaction, and ACK follows successful COMMIT. This is scheduling of existing locks, not a lock-mode/schema/invariant change (owner decision task 1671/11).

### Every receipt-retention writer

| Path                                                    | Retention lock and following work                                                                                                                                                                                                                                                                  | Reverse acquisition?          |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `runtime/signals.ts` ordered accepted or obsolete facts | Root finalizer completes/counts/sweeps after owner/card preparation; only wakeup/recovery marker/COMMIT follows                                                                                                                                                                                    | No                            |
| `runtime/signals.ts` leased unordered durable signals   | Same finalizer; lease-token completion CTE must return a row; otherwise entire transaction fails                                                                                                                                                                                                   | No                            |
| `runtime/signals.ts` AgentArtifact                      | Blob preparation has separate lease admission; owner transaction queues completion finalizer, blob/transcript commit together; cleanup/release after rollback                                                                                                                                      | No                            |
| completed duplicate / canonical collision               | Exact replay returns without retention increment or handler; identity collision refuses                                                                                                                                                                                                            | No retention lock             |
| `trpc/routers/runtime.ts` create                        | Inserts zero counter for newly inserted runtime; onboarding state may follow but runtime is uncommitted and cannot have a competing receipt                                                                                                                                                        | No shared owner cycle         |
| `trpc/routers/bootstrap.ts` replacement                 | Old runtime is never-connected and locked; replacement runtime counter is newly inserted; onboarding update follows                                                                                                                                                                                | No competing admitted receipt |
| `db/dev-seed.ts`                                        | Fixture/bootstrap zero counter insertion, no live receipt owner work                                                                                                                                                                                                                               | No                            |
| runtime/account deletion cascade                        | `runtime.ts` takes exclusive authority gate/runtime before deletion; account hard deletion obtains complete deletion graph and runtime authority before cascade. Task/agent owner work precedes runtime DELETE; no new receipt can pass authority. Bootstrap only replaces never-connected runtime | No reverse receipt cycle      |

`runtime_signal_receipts` has no independent periodic retention writer: the bounded completed-row sweep is owned by the receipt finalizer. Sweeps exclude current receipt and pending/leased rows. A duplicate conflict can wait for a completed receipt but does not then acquire retention or owner locks. Envelope identity admission remains before owner locks; it is not the shared runtime retention counter.

### Every overlapping owner family

| Path                                                                                            | Relevant lock order / disposition                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| receipt handler + card publication (`signals.ts`, `signals/lifecycle.ts`, `entity-mutation.ts`) | Exact authority/owner prefix → lifecycle/transcript/card allocation → fresh final card snapshot/preparation → late finalizer. Mutable final cursor/notification/agent fields are re-read, never taken from initial prefix |
| chat (`task-orchestration.ts`, `engine/delivery.ts`)                                            | Existing Canvas/task/agent/input owners and card capture; due work precedes project card counter; root precommit capture completes before late finalization. No receipt-retention writer                                  |
| task settlement (`task-state/entity-mutation.ts`, terminal/lifecycle seams)                     | Existing goal-first task/state/agent prefix and card counter; no receipt-retention writer outside receipt owner transaction                                                                                               |
| task-data retention (`engine/retention/task-data-retention.ts`, task-retention-gate/group)      | Project SHARE → ordered retention task component → states, provider receipts/merge/outbox as applicable → cleanup. No runtime receipt-retention counter access; active tasks decline after locked inspection              |
| conversation retention (`engine/retention/conversation-retention.ts`)                           | Project SHARE → cancellation owner prefix → task lease → state/episode → guarded terminal command/card capture. No runtime receipt-retention counter access                                                               |
| routing/outbound/memory-stage retention                                                         | Own domain rows/leases; no runtime receipt-retention counter access                                                                                                                                                       |
| scheduler wakeup (`scheduler/wakeups.ts`, `dispatch-collection.ts`)                             | Claim has its independent transaction; final lease check flushes/seals demand after due work and any finalizers. Queuing receipt finalization after sealing throws. No wakeup-then-retention acquisition                  |
| delivery claim (`engine/delivery.ts`, runtime-spawn effect)                                     | Fresh task/state/agent/input/effect owner locks in claim transaction, claim committed before wire; final socket fence remains independent. No receipt-retention access                                                    |

### Receipt owner task lock mode

Receipt owner prefixes lock their task `FOR NO KEY UPDATE` (`TASK_ROW_LOCK`) for every signal class; `FOR KEY SHARE` is never a receipt owner lock. PostgreSQL drops a `KEY SHARE` granted while a concurrent non-key `UPDATE` of the same row has released its buffer for TOAST or a new heap page. A receipt holding only such a lock would hold `task_states`/`agents` without a task lock; task-data retention's `tasks FOR UPDATE` would be granted and wait on `task_states`, and the receipt's `events` FK check would wait on retention (40P01). `NO KEY UPDATE` conflicts with that update and waits for it, so the receipt keeps its task lock. Proof: `runtime-signal-receipts.postgres.test.ts` › "keeps the receipt task lock across a concurrent update's TOAST window against retention".

### Task KEY SHARE holders

Explicit task-lock inventory (production paths under `app/src/server/`; implicit
foreign-key checks and test gates/probes excluded). All eight sites use
`TASK_ROW_LOCK`; creator-agent and other non-task KEY SHARE locks remain valid.
`covered` means production callers already hold a durable task lock in the same
transaction. `invariant` means no deletion cycle is demonstrated, rather than a
claim that the transaction is read-only.

| Site                                                                                     | Subsequent locks/writes and deletion overlap                                                                                                                                                                                                                              | Classification / disposition                                              |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `runtime/signals.ts` — `eventForAgentSignal`, non-admitted branch                        | Agent UPDATE lock, event insert. SessionStarted/DevServerStarted execute inside a receipt transaction already holding task NKU via `lockRuntimeSignalOwners`. ContextLength/TokenUsage/AgentResponseDelta return through separate admission paths.                        | covered; TASK_ROW_LOCK                                                    |
| `artifacts/project-serial.ts` — `allocateProjectArtifactSerial`                          | Artifact counter, artifact/Result writes. `reserveArtifactInsert` or a task/card owner prefix already holds the task; project deletion locks the counter after tasks.                                                                                                     | covered; TASK_ROW_LOCK fallback, reuse recorded durable owner             |
| `engine/serials.ts` — `allocateTaskOwnedProjectSerial` fallback                          | Project serial counter, plan/Result/validation rows. Lifecycle/kernel/entry callers already hold the task; an absent recorded owner does not imply an absent PostgreSQL lock.                                                                                             | covered; TASK_ROW_LOCK fallback, record only in an existing bound context |
| `engine/documents.ts` — `lockDocumentTaskKeyRows`                                        | Human save holds this task lock before its document and revision/changelog writes. A lost KEY SHARE lets retention pass tasks UPDATE; prepareHardDelete then fails its document UPDATE NOWAIT and burns 55P03 retries. TASK_ROW_LOCK keeps retention waiting at the task. | demonstrated bug; TASK_ROW_LOCK, goal-first combined owner prefix         |
| `engine/documents.ts` — `resolveManagerDocumentSourceTask`                               | New document/revision/changelog, project serial, Canvas request. The foreign source-task lock can be the only task lock, but the project insert fence precedes the shared counter.                                                                                        | invariant; TASK_ROW_LOCK                                                  |
| `engine/documents.ts` — `mcpCreateDocument` non-manager source lookup                    | Same creation writes; registered MCP admission can already hold the task. New document rows do not establish an existing-row deletion cycle.                                                                                                                              | invariant; TASK_ROW_LOCK                                                  |
| `engine/documents.ts` — `insertNewDocumentInTransaction`                                 | Human create takes the source-task lock before new document rows. Import already holds host task NKU through `lockImportSource`, before entity/document work.                                                                                                             | invariant; TASK_ROW_LOCK                                                  |
| `integrations/slack/canvas-mutation-service.ts` — `advanceWriterAttachmentInTransaction` | Fresh confirmation transaction: agent KEY SHARE, attachment UPDATE, event, receipt update. Candidate overlap with project deletion; action receipts pin task-data retention, so no task-retention cycle is demonstrated.                                                  | invariant; TASK_ROW_LOCK on task only                                     |

`lockTaskOwner`/`lockTaskOwnerRow` mode `share` means actual `FOR SHARE`, not
KEY SHARE. No raw SQL, join lock, or lease descriptor explicitly locks tasks
KEY SHARE. Other KEY SHARE sites target non-task tables. Non-deletion locks do
not need to block implicit FK KEY SHARE checks.

Proof: `task-retention-due-work.postgres.test.ts` › "keeps the human document task lock across a concurrent update's TOAST window against retention". The
test uses the TOAST REINDEX barrier from `runtime-signal-receipts.postgres.test.ts`.
Non-admitted runtime helper callers hold durable task ownership from the receipt
owner prefix. Under KEY SHARE, the lost lock causes retention's
`prepareHardDelete` / `lockTaskLocalRows` to exhaust document `FOR UPDATE NOWAIT`
retries with `55P03` ("could not obtain lock on row in relation documents"), not
`40P01`. With TASK_ROW_LOCK retention waits on the task without SQL errors or
retries.

Document writers serialize with Result gates' task NKU. The reopen participant
acquires one goal-first union of document task/source-task IDs and the canonical
owner task before its later owner locks. `confirmProviderDocumentObservation`
uses `beforeActorTaskLock` to acquire the actor/document/source-task union before
the actor task's SHARE lock. The action-step claim is checked after task
ownership. Agent, binding, document and receipt locks follow these task prefixes.

The inventory has no reverse acquisition requiring an additional lock-policy decision. Internal owner lock rules remain unchanged; the late-lock boundary does not impose a single linear order among unrelated domains.

## Verification and evidence

Configuration verification: 72 chat/product/background PG tests passed (one skip), 54 receipt/socket PG tests passed (23 skips), 98 owner/lifecycle/idle-wake unit tests passed. All 3 guarded-calibration regression tests pass. Final `pnpm check` and affected-file format results, complete run logs and raw archives are linked with the Result. The verification scope covers affected folders and PostgreSQL concurrency specifications, not the full repository suite. Broad verification scope U (engine/runtime/scheduler/task-state/server): **7,770 passed, 20 skipped, one todo; zero failures** across 391 files (389 passed, two skipped). Dedicated PostgreSQL18.6 scope G: **1,697 passed, three skipped; zero failures**, all **160** concurrency specifications passed. Targeted catalogue/worker and preparation/replanning/validator checks: **69 unit +43 PostgreSQL passed**. All 2,066 frozen measured-input hashes match; these fixture/catalogue/document changes do not change production or the N100 proof configuration.

### Downloadable raw evidence

| Cohort                                        | Part 1                            | Part 2                            |
| --------------------------------------------- | --------------------------------- | --------------------------------- |
| Calibration subcohort A1 (6 observations)     | [39017](unc://unc/artifact/39017) | [39018](unc://unc/artifact/39018) |
| Calibration subcohorts A2/A3 (6 observations) | [39019](unc://unc/artifact/39019) | [39020](unc://unc/artifact/39020) |
| Frozen-pin proof cohort P (normal3/diag3)     | [39015](unc://unc/artifact/39015) | [39016](unc://unc/artifact/39016) |

The two ordered binary parts reconstruct each `.tar.xz` archive. [Byte counts and SHA256s](unc://unc/artifact/39021) verify the downloads. For example:

```sh
cat c11-fresh-frozen-proof.tar.xz.part-00 c11-fresh-frozen-proof.tar.xz.part-01 > c11-fresh-frozen-proof.tar.xz
tar -xJf c11-fresh-frozen-proof.tar.xz
```

[Complete final flow tables](unc://unc/artifact/39014), [flow/regression logs and identity witnesses](unc://unc/artifact/39022), [matched base inventory](unc://unc/artifact/38973) and [six complete raw base runs: part1](unc://unc/artifact/39043), [part2](unc://unc/artifact/39044), [baseline checksums](unc://unc/artifact/39045) and [artifact-storage roundtrip verification](unc://unc/artifact/39046) retain the other comparison inputs. The raw proof archive includes its exact head, complete source manifest, verification output, launch script and all six logs/journals. The control archive contains every A2/A3 observation, Q34 gate measurements, branch witnesses and source checks.

The matched-base download is **6,762,760 bytes**, SHA256 **`d53d575be8cabae821e150836d28125b1c400c68640de4e3df7afe9ddd4b1aaf`**. The manifest records every part and journal checksum. Diagnostic run3 contains **84,221,992 bytes**, ends with `measurement-stop`, and contributes **1,045** of **6,184** receipt-wait samples. Artifact-storage readback verifies identical hashes and complete xz/tar streams.

```sh
cat matched-base-complete.tar.xz.part-00 matched-base-complete.tar.xz.part-01 > matched-base-complete.tar.xz
echo 'd53d575be8cabae821e150836d28125b1c400c68640de4e3df7afe9ddd4b1aaf  matched-base-complete.tar.xz' | sha256sum -c -
xz -t matched-base-complete.tar.xz
tar -xJf matched-base-complete.tar.xz
```

## Concurrent calibration and transaction-origin accounting

Every statement of a transaction stays with its opening operation/window through
COMMIT. Trailing contains only work begun after the resolved boundary and has
a cap of 10. Closed N100 caps are 16,049 statements/2,689 checkouts; demand caps are
18,732/3,200. The straddling-transaction regression checks complete, nonduplicated
statement/checkout accounting.

The host-loopback normal3/diag3 cohort is failed environmental calibration,
excluded from eligible pin evidence. Diagnostic pass means 180.8/144.1333/184.1333
and Worktree means 17.21/17.21/15.21 fail the stability guard. The failed guards and raw observations are retained in
`runtime-load-calibration.host-loopback-failed.json`, excluded from the calibration pins.
[SYN_SENT evidence](unc://unc/artifact/39061) shows loopback connections to
PostgreSQL port 55432 and app port 20387 with six retransmissions before backend
authentication, not production pool exhaustion.

Qualified co-loaded runs use a container-local PostgreSQL connection,
PostgreSQL 18.6, max_connections=400, fsync/synchronous_commit/full_page_writes off,
Node 24.22.2, pnpm 11.8.0 and four-worker postgres-shared co-load. The local image
is node:24-bookworm on a shared physical host; the CI Kubernetes runtime image
is based on node:24-bookworm-slim and connects through its postgres service
hostname. CPU/IO, exact cached toolchain and network topology can differ.

The eligible frozen calibration has six separate strata: baseline normal6/diag6,
isolated CI normal3/diag3 and clean co-loaded CI normal3/diag3. Co-loaded runs
queue all 168 specs with four workers. Each stratum independently passes the
max+3 sample-SD(N−1), fail-closed 10%/absolute-1 rule; pins take the maximum guarded
ceiling. Every observation is retained; the failed cohort is neither pooled into
eligible strata nor silently discarded. Full raw rows for all 30
historical/eligible/excluded calibration observations agree between canonical
TypeScript transaction-origin replay and independent journal reconstruction.
Normalized SQL family reconciliation is recorded in the raw evidence archive.

| Concurrent pin                            | Ceiling  | Winning stratum                                                                          |
| ----------------------------------------- | -------- | ---------------------------------------------------------------------------------------- |
| `operation.signal:AgentStateChanged.mean` | 23.7722  | ci-coloaded-diag                                                                         |
| `operation.chat.mean`                     | 45.4399  | ci-coloaded-diag                                                                         |
| `operation.pass.mean`                     | 184.3987 | ci-diag                                                                                  |
| `operation.signal:InputSent.mean`         | 9.02     | baseline-normal, baseline-diag, ci-normal, ci-diag, ci-coloaded-normal, ci-coloaded-diag |
| `operation.signal:ExternalMcpCall.mean`   | 9        | baseline-normal, baseline-diag, ci-normal, ci-diag, ci-coloaded-normal, ci-coloaded-diag |
| `operation.signal:WorktreeChanged.mean`   | 18.15    | ci-diag                                                                                  |
| `scheduler.mean`                          | 184.3987 | ci-diag                                                                                  |
| `scheduler.p95`                           | 642      | baseline-normal                                                                          |
| `scheduler.transactions`                  | 11.7019  | ci-diag                                                                                  |
| `scheduler.transactionP95`                | 37       | baseline-normal, baseline-diag                                                           |
| `scheduler.checkouts`                     | 51.1782  | ci-diag                                                                                  |
| `scheduler.checkoutP95` (diagnostic)      | 105      | ci-coloaded-normal                                                                       |
| `bucket.signal:WorktreeChanged`           | 1815     | ci-diag                                                                                  |

The WorktreeChanged bucket uses guarded cursor-flush batch calibration. All other
closed buckets, standalone per-signal socket pins, publication and delivery gates
are exact.

Document-notice settled-phase maxima are cold 29/2 and warm 32/2:
preparation/claim/final fences can cross the chat response boundary. Cold
cumulative 132/9, total 160/15, frame 79/4 and delivery 19/2 are exact. Warm
cumulative 121/8, total 149/14, frame 69/3 and delivery 19/2 are exact. Neither the response nor the frame waits for notice settlement.

Evidence: [deterministic SQL ledger](unc://unc/artifact/39080),
[complete SQL identity catalog](unc://unc/artifact/39081),
[verification commands/environment](unc://unc/artifact/39082), and
[raw cohort/proof archives and checksums](unc://unc/artifact/39090).

## Deterministic scheduler-pass witnesses

`scheduler.checkoutP95` is diagnostic. With 15 passes it is the max
checkout count of a single pass, and that count follows how wall-clock arrival
groups stage-2 long-idle-worker-nudge candidates (`runRuntimeSlotReleasePass` →
`maybeFireLongIdleWorkersNudge`). Identical per-pass SQL families have peaked
at 95–99 locally and at 110 under CI co-load. Its reference 105 is
`SCHEDULER_DEMAND_LOAD_BUDGETS.diagnostics.passCheckoutP95`. The calibration
regression reproduces it, and the N100 case logs
`RUNTIME_LOAD_N100_PASS_PEAK_DIAGNOSTIC` with every pass's checkouts when it is
exceeded. The closed totals, buckets, per-op means and the other pass keys
are gated against the copied closed window.

After that closed window, the N100 case gates `SCHEDULER_PASS_WITNESS_BUDGETS`
exactly:

- **Window boundaries.** Each witness window is one `runPass()`
  (requestDispatch, claim, `runRuntimePass`, completeWakeup) plus `quiet()`,
  inside `witness:<name>`. Every statement and checkout must carry that label
  or a nested label under it.
- **Setup outside the window.** A `ws.ping()` settles before the window opens.
  Fixture writes go through the uninstrumented seed pool. They refresh
  `lastUsageProbeAt` and set `worktreeSweepDueAt` to 1h ahead.
- **Settled, no candidate: 66/45.** The seed-pool long-idle candidate scan
  must return nothing first.
- **Negative witnesses.** One `SELECT 1` in `beforeStage(1)` must report
  exactly `statements 67 ≠ 66, checkouts 46 ≠ 45`. One `pool.connect()` plus
  release must report exactly `checkouts 46 ≠ 45`.
- **Known stage-2 wave: 124/53.** Fixture tasks 0 (3 workers), 10 and 20
  (2 workers) set every agent idle. Each agent also gets a runtime idle event at
  DB now, except task 20's coordinator, whose newest runtime state stays
  `working`. The scan must return exactly those three tasks. A spy labels each
  real `maybeFireLongIdleWorkersNudge` call. All three must return `false`, and
  no nudge event may be written. Idle clocks are seconds old against the
  10-minute threshold, so the outcomes do not depend on timing.

| wave part                       | S/C   | composition                                                                   |
| ------------------------------- | ----- | ----------------------------------------------------------------------------- |
| base                            | 68/47 | settled pass + candidate scan + `nextLongIdleWorkersDeadline` (one read each) |
| candidate, 3 idle workers       | 21/2  | advisory read + 20-statement locked transaction                               |
| candidate, 2 idle workers       | 20/2  | advisory read + 19-statement locked transaction                               |
| candidate, coordinator not idle | 15/2  | advisory read + 14-statement transaction ending at the coordinator idle check |

The settled/base windows include two caps each; every candidate includes one.

A full candidate transaction has 17 statements plus one idle read per idle worker:

- BEGIN;
- one lock-timeout cap plus three scheduler-admission fences: authority gate, stream cursor, runtime clock;
- task `FOR UPDATE`;
- lifecycle state;
- pre-rest reminder read and cooldown read;
- coordinator row;
- connected-runtime check;
- coordinator idle-since;
- open questions;
- idle workers;
- busy todos;
- wakeup-lease fence;
- COMMIT.

The early refusal stops after the coordinator idle-since read, then runs the
lease fence and COMMIT. A test assertion requires base plus the three candidate
pins to equal the wave pin.

These counts come from independent local runs: one prototype run, three normal
runs and one run at 20ms latency with transaction attribution enabled (PostgreSQL
18, pool 20). Every window repeated exactly. An added fixed SELECT or connection in the pass fails the settled
witness. An added per-candidate read or connection fails the candidate pins.

## Empty-poll SQL budgets

On an empty PostgreSQL database the explicit chat and background-refresh inventories remain pinned at 176 statements / 39 transactions and 187 / 41. A separate steady scheduled lap uses 92 statements / 11 transactions / 66 checkouts and 100 / 12 / 69 respectively, counting the parked-head and exhausted-delivery sweeps. The short-interval account re-seal lane takes one read in backoff; explicit batches, startup, pokes, refill and the first scheduled attempt after a wake go straight to the locked claim. Jobs whose base interval already reaches the idle cap do not back off.

The first and subsequent explicit CI head settle polls have the same empty shape as the direct account-key re-seal claim: BEGIN, SET LOCAL jit = off, the modifying claim and COMMIT (4 statements, 1 transaction, 1 checkout). Both inventories require zero claimed rows. The parked-head wake sweep is counted separately.

## Task 1813 healthy admission calibration

Paired baseline: pre-1813 `origin/main` **eb484375d** (its app budget specs/pins match 357a5eb63). Integrated production: **683e4ed9a**, including the attributable-history fix 39fcd0185. `S/T/C` counts every driver statement, BEGIN transaction and checkout; raw totals include separately pinned authority caps. Idle/periodic work remains separately accounted, not discarded.

| Flow / checkpoint                                      | Main S/T/C → integrated S/T/C                         | Added reads; reached admissions N                                                 |
| ------------------------------------------------------ | ----------------------------------------------------- | --------------------------------------------------------------------------------- |
| Plain chat frame, cold / warm                          | 52/4/12 →52/4/12;42/3/10 →42/3/10                     | +0; N=0                                                                           |
| Plain chat closed total, cold / warm                   | 90/11/24 →90/11/24;79/10/22 →79/10/22                 | +0; N=0                                                                           |
| Chat-triggered merge                                   | No dedicated chat→merge fixture                       | Product accept-merge proxy +2; real effect counters prove+1 per reached operation |
| Merge admission, cold / warm                           | 38/4/11 →38/4/11;31/3/9 →31/3/9                       | +0                                                                                |
| Merge accepted, cold / warm                            | 593/41/109 →595/41/111;586/40/107 →588/40/109         | +2; N=2                                                                           |
| Merge settled                                          | 355/20/65 →357/20/67                                  | +2; N=2                                                                           |
| Merge toSettled, cold / warm                           | 393/24/77 →395/24/79;386/23/75 →388/23/77             | +2; N=2                                                                           |
| Merge due                                              | 575/68/145 →575/68/145                                | +0; DB-only continuation N=0                                                      |
| Closed merge / socket recycle ACK-first, cold / warm   | 1307/117/357 →1309/117/359;1300/116/355 →1302/116/357 | +2; N=2                                                                           |
| Socket recycle exit-first, cold / warm                 | 1295/117/356 →1297/117/358;1288/116/354 →1290/116/356 | +2; N=2                                                                           |
| Plain acceptance socket recycle, ACK-first cold / warm | 812/73/238 →812/73/238;805/72/236 →805/72/236         | +0; N=0                                                                           |
| Canvas notice enqueue,1 /3 destinations                | 65/1 →65/1;121/1 →121/1 (wire S/T)                    | +0; no provider operation                                                         |
| Canvas notice delivery,1 /3 destinations               | 241/5 →242/5;947/13 →950/13 (wire S/T)                | +1 /+3; N=1 /3                                                                    |
| Canvas notice authority / withdrawal                   | 20/0 and43/1;24/0 and151/3 (unchanged wire S/T)       | +0                                                                                |
| Outgoing webhook enqueue                               | 8/1 →8/1 (wire S/T)                                   | +0                                                                                |
| Outgoing webhook closed claim→POST→sent                | 66/6 →67/6 (wire S/T)                                 | +1; N=1                                                                           |
| Memory apply: one new memory, cold / warm              | 44/3/4 →44/3/4                                        | +0                                                                                |
| Memory apply:10 new memories with links /16 edits      | 47/3/4 →47/3/4                                        | +0                                                                                |
| Memory apply:200 new memories with links /200 edits    | 503/27/28 →503/27/28                                  | +0                                                                                |

N=2 in the merge fixture is the member-merge and receipt-reconciliation getPullRequest boundaries. Provider transport is mocked in this aggregate fixture; production factory→client and changed-credential counters in `git/provider-factory.test.ts` independently prove one read per reached operation. No cross-claim reuse is credited. Every added healthy statement above is a read: zero added gate writes, locks, transaction/savepoint controls, standalone clocks/metadata queries or success-clear SQL.

The closed merge also executes main's local `provider_merge_unresolved` continuation. The negative witness requires no shared cause rows afterwards. Generic domain retry history cannot seed speculative operation keys; that defect is fixed, not pinned. The DB-only terminal continuation performs no admission.

The memory subtotal uses `{spy:true}` plus a beforeAll call-through implementation of the real `runResultMemoryApplication`. It labels exactly `effect:result_document_apply/memory-apply`; nonempty stage UPDATEs and absence of document writes guard its scope, and statement/transaction/checkout counts match exact pins. The same fixed instrumentation measures main. Other document-application SQL stays outside this subtotal and inside accepted/closed totals.

### Pin provenance

Chat uses two completed final invocations plus retained observed phase witnesses; product uses three completed invocations, the last memory-instrumented. Pins contain no percentage slack. Goalie's309–314 admission /285–290 accepted /320–325 toSettled spread is one 5-statement transaction crossing the cut; identical cold/warm work shares its observed maximum. Explicit recycle ACK/exit orders retain their 12-statement/one-checkout difference. All raw statements remain counted.

Every pin raised by the earlier 1813 CI changes is listed below (`S/T/C` where checkouts are pinned, otherwise `S/T`):

| Pin                                                              | Main → intermediate → final                                                       |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Merge accepted cold / warm                                       | 598/41/109 →732/46/127 →595/41/111;591/40/107 →725/45/125 →588/40/109             |
| Merge settled                                                    | 360/20 →473/24 →357/20                                                            |
| Merge toSettled cold / warm                                      | 399/24 →511/28 →395/24;392/23 →504/27 →388/23                                     |
| Merge due                                                        | 625/80 →630/80 →569/68                                                            |
| Merge closed total cold / warm, excluding separately pinned caps | 1365/129 →1469/129 →1292/117;1358/129 →1462/129 →1285/116                         |
| 16-update accepted                                               | 594/40/107 →728/45/125 →591/40/109                                                |
| 200-update accepted                                              | 1050/64/131 →1184/69/149 →1047/64/133                                             |
| Socket ACK-first closed cold / warm, raw                         | 1307/117/357 →1486/124/381 →1309/117/359;1300/116/355 →1479/123/379 →1302/116/357 |
| Socket due, raw                                                  | 575/68 →636/71 →575/68                                                            |
| Canvas enqueue logger,1 /3 destinations                          | 63/119 →70/140 →63/119                                                            |
| Canvas delivery logger,1 /3 destinations                         | 231/921 →251/981 →232/924                                                         |
| Empty idle sweep / background-refresh sweep                      | 173/41 and184/43 →175/41 and186/43 →175/41 and186/43                              |

The last row is the measured new global pending-unblock maintenance poll (clock+link SELECT), not an operation gate or a chat/delivery delta. It remains separately gated as idle overhead. Memory 44/47/503 pins are unchanged numerically, now exact and non-vacuous. Unexercised scheduler/load budget families are untouched.

## Caller → count-test coverage

Paths: production relative to `app/src/server/`, tests relative to `app/tests/`. Shared-wrapper witnesses are explicitly identified; they are not separate end-to-end measurements of every leaf.

| Production callers (Context inventory)                                                                                                                                                                                     | Count case / inheritance                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `external-failure/cause.ts`, `attempt.ts`, `attempt-cache.ts`, folded observation decoder                                                                                                                                  | `server/external-failure.test.ts` primitive absent/reset/SQL-projection/cache/invalidation/owner cases; `helpers/tx-concurrency-guard.test.ts` counter controls/no-op-DML/CTEs; PG `concurrency/external-failure-causes.postgres.test.ts` raw observer + races                                                                                                                                                   |
| `task-state/effects/external.ts`, `claim.ts`, dispatcher; `git/provider.ts`; `engine/git-push-requests.ts`; `results/publication.ts`                                                                                       | `git/provider-factory.test.ts:3809` effect healthy budgets, all four provider-backed families, exact lease/fingerprint assertion→factory→client reuse, changed credential, healthy claim3; actual held-PAT fallback and per-send rebind cases. Whole-flow `concurrency/product-sql-budget.postgres.test.ts` merge/closed recycle                                                                                 |
| `engine/mergeability-probe.ts`, `results/repository-lineage-probe.ts`, `effects/commit-artifact-reconcile.ts`                                                                                                              | Same provider-factory effect budget describe: folded raw owner observation, existing SELECT unchanged; no extra gate statement                                                                                                                                                                                                                                                                                   |
| `git/forge-retry.ts`; scheduler generic claim/demand/completion; `engine/pr-reconcile.ts`, `mergeability-recheck.ts`, `results/provider-merge-binding-repair.ts`                                                           | `scheduler/due-work-jobs.test.ts:1591` per-source absent/reset reached-operation/nested-wrapper cases, credential variants, DB-only run; :2293 generic healthy claim. `git/provider-factory.test.ts:2856` real due factory→send reuse. Producer INSERT/UPDATE RETURNING cases in shared due-work file. Mergeability real-run counts in `engine/mergeability-due-work.test.ts`; whole product/closed-recycle flow |
| `integrations/forge/ci-settle.ts`, `ci-demand.ts`, `tag-confirmation.ts` (including optional diagnostic key)                                                                                                               | Same per-source due counters (CI inventory, diagnostic, tag); shared producer counters. Behaviour: `git/ci-settlement.test.ts`, `engine/ci-due-work.test.ts`, PG `concurrency/integration-inbox.postgres.test.ts`                                                                                                                                                                                                |
| `git/pr-hooks.ts` reviewer send/deduplicated adoption                                                                                                                                                                      | `git/provider-factory.test.ts:2918` cold/reset reviewer send1, duplicate adoption0                                                                                                                                                                                                                                                                                                                               |
| `git/github-app/installation-sync.ts`, `installation-lifecycle.ts`, `reconcile-pending.ts`                                                                                                                                 | `api/github-app-webhook.test.ts:2795` installation recovery admission budgets: full sync3 for getInstallation/getApp/listRepositories, demand3 baseline statements and no added gate; `git/github-app-installations.test.ts:365` nested installation reuse                                                                                                                                                       |
| `git/github-app/hook-redelivery.ts`, `webhook-delivery-recovery.ts`                                                                                                                                                        | Same API recovery budget describe: page+redelivery cases1+1→2,1+3→4,3+3→6; folded recovery claim. Generic due wrapper witnesses also apply                                                                                                                                                                                                                                                                       |
| `git/hook-cleanup.ts`, `github-app/project-cutover.ts`, `github-app/project-hook-demand.ts`, `gitlab-bot/webhook-reconcile.ts`, `project-webhook-reconcile.ts`, `webhook-setup.ts` (including direct upgrade clear/record) | `trpc/project-repo-change-webhook.test.ts:490` webhook-family budgets: healthy producer4/3/4 baseline, real upgrade40 (+1), inline delete47 (+1), assertion→factory→client replacement register/delete2; shared due custom-claim protocol. Existing cutover/cleanup behaviour + PG `concurrency/github-app-webhook.postgres.test.ts`                                                                             |
| `git/probe-repository.ts`; cause URL canonicalization/reset/promotion                                                                                                                                                      | `git/provider-factory.test.ts:804` healthy repair cold/reset1 added read with original business tx; `server/external-failure.test.ts` folded/canonical observation; PG external-failure-causes repair races                                                                                                                                                                                                      |
| `integrations/outbound/enqueue.ts`, `external-failure.ts`, `processor.ts`                                                                                                                                                  | `integrations/outbox.test.ts:2817` folded enqueue INSERT1; :2849 insert/idempotency replay0 added; :4997 eight absent/reset × clock × owner variants: factory/client/confirmation1 total, no success clear; changed fingerprint/pending suppression nearby                                                                                                                                                       |
| `integrations/forge/outbox-handlers.ts`, `slack/outbox-handlers.ts`, `slack/routing-provider.ts`                                                                                                                           | Same real provider/client-wrapper outbox counter cases; Canvas notice closed claim/send cases in `integrations/slack-canvas-mirror.test.ts:5892`; inherited processor admission/cache; distinct methods remain distinct operations                                                                                                                                                                               |
| `integrations/outgoing-webhook/provider.ts` POST                                                                                                                                                                           | `integrations/outbox.test.ts:2875` real processor→provider POST once, one read and zero ledger writes                                                                                                                                                                                                                                                                                                            |
| `integrations/slack/external-work.ts`; roster housekeeping `roster.ts`, teardown `teardown.ts`; mirror/import/round-trip wrappers                                                                                          | `integrations/slack-roster.test.ts:623` eight absent/reset × owner × clock cases, wrapper1; `slack-client-outbound.test.ts:65` nested real transport reuse; mirror:1836 create1, `slack-canvas-import.test.ts:440` files.info1, `slack-canvas-pull-demand.test.ts:338` readDocument1. Teardown inherits the same counted wrapper                                                                                 |
| `slack/canvas-mirror.ts` released-block check; `integrations/provider-sync-storage.ts` release projection                                                                                                                  | `integrations/provider-sync-storage.test.ts:269` five release/clear/delete/failure/superseded baseline-DML cases; mirror create wrapper and PG release/block-during-I/O witness in `concurrency/slack-canvas-round-trip.postgres.test.ts`                                                                                                                                                                        |
| `slack/directory-cache.ts`, `channel-names.ts`, import producer/pull precheck; `author-presentation.ts`, `canvas-publication-labels.ts`                                                                                    | `slack-entity-names.test.ts` absent/stale suppression claim/Retry; import/pull producer counters; loaded-installation metadata branch in `slack-routing.test.ts:4405` (same inbound wrapper used by author leaves). Folded existing SQL, not a new per-leaf admission                                                                                                                                            |
| `integrations/routing/external-failure.ts` inbound client and preflight; `routing/admission.ts`, `routing/processor.ts`                                                                                                    | `integrations/slack-routing.test.ts:4405` cold/reset, ordinary/decision-owner, nested wrappers, success, generation and pending tests; `api/inbound-webhook.test.ts:876` folded INSERT/processor observation and :912 real lazy Forge PR/tag/permission clients; `slack-file-sources.test.ts:745` files.info/download1 each. PG inbox lease/decision-generation witnesses                                        |
| Inherited inbound leaves: Forge `enrich.ts`, `sender.ts`; Slack `enrich.ts`, `sender.ts`, `routing-attachments.ts`                                                                                                         | Above inbound wrapper and real Forge/file/Slack client count witnesses; no independent uncounted ledger wrapper                                                                                                                                                                                                                                                                                                  |
| `email/outbox.ts`, `email/failure-policy.ts`                                                                                                                                                                               | `server/email.test.ts:344` cold/reset and injected/DB-clock enqueue/claim/send/completion wire counts                                                                                                                                                                                                                                                                                                            |
| `notifications/push-sender.ts`                                                                                                                                                                                             | `notifications/push-sender.test.ts:64` healthy absent/reset final-row folded admission, whole delivery13 baseline statements; claim5                                                                                                                                                                                                                                                                             |
| `engine/mcp-refresh-failure.ts`, `mcp-oauth-refresh.ts`, exhausted-only `mcp-oauth-refresh-retry.ts`                                                                                                                       | `runtime/mcp-live-config.test.ts:844` OAuth refresh26 vs baseline25, early observation not cached, credential/pending cases; PG `concurrency/provider-mcp-oauth.postgres.test.ts` retains exhausted retry/fences                                                                                                                                                                                                 |
| `storage/failure-policy.ts`, `maintenance.ts`                                                                                                                                                                              | `storage/blob-maintenance.postgres.test.ts:985` local/S3 absent/reset per-delete folded fence2; :1832–1903 full/mixed/empty/legacy batches, including mixed72 baseline                                                                                                                                                                                                                                           |

No Linear production admission caller exists. Credential/config/repository change writers and explicit Retry resets are excluded from the healthy-operation bound, not omitted count failures. Every Context-inventory gated caller has a direct counter witness or the identified migrated shared-wrapper witness; no uncovered independent admission/clear wrapper found. This coverage statement does not convert shared-boundary counts into unmeasured whole-leaf totals.

## Manager-as-task redundant-read folds

Task 1934 comparison against the manager-as-task re-baseline (task 1929).
Counts below include authority guardrail statements; `S/T/C` means driver
statements / BEGINs / checkouts. Domain ceilings in `sql-budgets.ts` separately
charge those guardrails. All transaction ceilings, N100 chat accounting and
planner-memory caps remain unchanged.

| Flow / checkpoint                       | Before S/T/C | Folded S/T/C |
| --------------------------------------- | ------------ | ------------ |
| First-start cold toSettled              | 267/21/59    | 265/21/59    |
| First-start warm toSettled              | 260/20/57    | 258/20/57    |
| Review accept cold admission            | 162/5/13     | 161/5/12     |
| Review accept warm admission            | 155/4/11     | 154/4/10     |
| Merge cold admission                    | 39/4/12      | 38/4/11      |
| Merge warm admission                    | 32/3/10      | 31/3/9       |
| Merge settlement                        | 359/19/64    | 357/19/64    |
| Merge cold accepted                     | 602/41/110   | 599/41/109   |
| Merge warm accepted                     | 595/40/108   | 592/40/107   |
| Merge cold toSettled                    | 398/23/77    | 395/23/76    |
| Merge warm toSettled                    | 391/22/75    | 388/22/74    |
| Review replay (merge, accept, no-round) | 6/0/6        | 5/0/5        |

First-start shares each prepare/send transaction's locked effect with lease
validation: two duplicate effect SELECTs per spawn are eliminated. Each fence
retains its fresh payload/rollover projection and separate post-lock
`clock_timestamp()` read. The final send retains independent revalidation.

Only reviewResult uses the folded browser entry. The replay-owner/access read
loads task privacy before replay; generic readers and other commands retain
their ingress fence. Regular/owner-manager replay remains available, including
retained replay after membership revocation; other-manager and PAT-host tasks
return NOT_FOUND. Fresh operations independently authorize project membership.

Provider terminal claims forward the full locked task through `heldTask` on
merged and closed branches. This removes the entry SELECT **and** the final
return SELECT in the terminal helper: two statements per successful settlement,
rather than the single entry read identified in the task brief. Lifecycle reads,
initial lock scope and terminal checks are unchanged. Merge acceptance therefore
saves three statements in aggregate, including the browser privacy fold.

Verification: pgvector PostgreSQL 18, max_connections=400, supported two-worker
lane; 171 files passed, 2,141 tests passed and four skipped. Targeted unit runs
cover browser command replay/privacy, runtime effect dispatch, Result review
ingress, provider acceptance and provider merge reconciliation (five files,
398 tests). `pnpm check`, `pnpm format:check` and `pnpm test:affected` complete;
no full unit suite is required for these folds.

## N100 chat contention recovery accounting

The normal chat-mean pin is **46.4399** calibrated, plus one fixed statement per chat
for the delivered-framing `SystemInput` insert (chat frames carry the same +1).
`chatContentionCost` in
`runtime-signal-receipts.postgres.test.ts` separately charges driver-proven
pre-socket lock recovery, not ordinary routing reads or wall-clock background
windows. Transaction ownership follows BEGIN, including statements whose labels
change or whose transaction finishes after the resolution cut.

Eligibility requires one driver error with SQLSTATE `40P01` or `55P03`, an
actual completed root ROLLBACK (not a savepoint rollback), the authority cap,
and the delivery admission/final-fence locked-task SELECT shape. Unrecognized
errors/transactions receive no allowance. The driver records `errorCode` in
both promise and callback observations; localized error messages are not used
for classification.

Admission retries charge only their actual rolled-back transaction, at most
ten cap-less statements each and three retries per chat. Final-fence recovery
is limited to one per chat and nine cap-less failed-transaction statements.
It also requires two committed input claims, exactly one committed claim-clear
transaction, and two out-of-transaction drain preflights, in recovery order.
Only the duplicate claim (at most ten cap-less statements), clear (at most six)
and repeated preflight (one) join the failed fence's cost. The successful final
fence and normal admission/publication remain in the normal mean. The maximum
final-fence recovery charge is therefore 26, and the task-lock timeout case is
22; neither is an unconditional allowance.

The controlled real-PostgreSQL probe reproduces the CI sample's seven-BEGIN,
six-COMMIT, two-claim shape by holding the task owner after claim commit:

| Extra recovery work      | Raw statements | Cap-less statements |
| ------------------------ | -------------- | ------------------- |
| Failed final-fence tx    | 6              | 5                   |
| Duplicate claim tx       | 11             | 10                  |
| Exact claim-clear tx     | 6              | 6                   |
| Repeated drain preflight | 1              | 1                   |
| Total                    | 24             | 22                  |

`RUNTIME_CHAT_CONTENTION_COST` reports every charged operation and actual cost.
`RUNTIME_GATE_CAP_COST` retains the unadjusted cap-less chat mean. Only the
chat-mean comparison subtracts proven contention cost / 30. All SQL and
checkouts remain in the unchanged closed-load totals and buckets, and the
one-SendInput-per-chat assertion remains mandatory. Scheduler pins, timeout
values, production retry policy and calibration data are unchanged.

To exercise recovery deterministically, set `UNC_LOAD_CHAT_CONTENTION_PROBE=1`
for the focused N100 test. The diagnostic control connection holds the first
chat's task for 2400ms after its initial claim commits; the production 2000ms
lock timeout forces a retry. The probe must report a nonzero recovery charge
and still pass all delivery and closed-accounting assertions. It changes no
production timeout and is off by default. CPU-constrained proof uses
`taskset -c 0`; full-lane co-load uses the normal PostgreSQL runner.

Verification (PostgreSQL 18 + pgvector, four-worker full-lane co-load): seven
focused runs passed. The final five frozen-source observations are:

| Run | Mode                        | Raw cap-less chat mean | Recovery SQL | Compared mean |
| --- | --------------------------- | ---------------------- | ------------ | ------------- |
| 3   | Forced task-lock contention | 46.9000                | 22           | 46.1667       |
| 4   | Contention, one CPU         | 46.9000                | 22           | 46.1667       |
| 5   | Contention, one CPU         | 46.9000                | 22           | 46.1667       |
| 6   | Normal                      | 46.1667                | 0            | 46.1667       |
| 7   | Normal, one CPU             | 46.1667                | 0            | 46.1667       |

Every observation passes the unchanged 46.4399 normal pin and all independent
closed-load, bucket, checkout and scheduler bounds. The full PostgreSQL lane
passes: 171 files, 2,142 tests passed, four skipped. `pnpm test:affected` selects
the runtime receipt spec; that complete spec passes in the lane, including the
driver callback/promise and fail-closed accounting regressions. `pnpm check`
and `pnpm format:check` pass. No calibration samples or ceilings are modified.

### Joinable-role warm settled cursor boundary

Committed-prefix cursor flushes run independently under session authority.
A flush begun after the routed SendInput frame belongs to settled. Its complete
transaction is BEGIN, effective-min lock-timeout configuration, authority-gate
FOR SHARE read, runtime/session read, epoch-fenced GREATEST cursor update and COMMIT.
All six statements remain in settled, cumulative and closed-total accounting.

Warm mention settled has an ordinary pin of **48 statements / 4 transactions**.
At most **one additional transaction** is allowed when the slice proves the
complete ordered SQL shape, a single client/transaction identity, successful
completion and one updated cursor row. Every statement must share attribution
from a real prefix invocation identifying runtime, connection, connection
generation, stream epoch and prefix sequence.

Natural cold/warm/replay measurements retain the routed-frame/response boundary.
The separate forced-cursor witness defers Idle's real prefix writer at its
invocation, drains receipt, MCP-config, publication and routing cleanup to
quiescence, then opens the settled window and executes that writer with its
original identity. This window contains exactly the six cursor statements.
Frame/response-to-quiescence work is reported as `settledPrelude` and remains in
the unchanged cumulative and closed-total gates, together with the cursor SQL.
Unrelated fifth transactions and incomplete or mismatched cursor evidence fail
the ordinary budget. Statement ceilings, per-acquisition authority-cap
accounting and zero-rollbacks gates remain unchanged.
