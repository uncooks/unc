import type { ArtifactRefData } from "@/server/db/json-types";

/**
 * Derived CI/merge state from a PR artifact's `refData`. Mirrors the
 * `ci_<name>: running|success|failure` (+ `<name>_err`) and
 * `merge_conflict: true|checking` (+ `merge_conflict_err`) vocabulary written
 * by the webhook handlers (`handleCheckStartedInTransaction`/`handleCheckCompletedInTransaction`/
 * `handleMergeConflictEvent`). Single source of truth so the right-sidebar
 * `derivePrStatus` and other PR-state readers in sync.
 */
export interface CiState {
  /** A scoped outcome or a `ci_<name>` key is present — the PR has CI checks reported. */
  hasCiData: boolean;
  /** A failed check or an unresolved merge conflict. */
  hasFailure: boolean;
  /** A check still running, or mergeability still being computed. */
  hasRunning: boolean;
  /** Human-readable error lines for failed checks / conflicts. */
  errorLines: string[];
}

/** Provider job names are normalized into ci_*; only this separate field
 * represents a complete GitLab branch + MR sample. */
export function readGitlabCiScope(refData: ArtifactRefData) {
  const scope = refData.gitlabCiScope;
  if (!isRecord(refData.repository) || refData.repository.provider !== "gitlab" || !isRecord(scope))
    return null;
  const { status, failures } = scope;
  if (status !== "success" && status !== "running" && status !== "failure") return null;
  return {
    status,
    failures:
      status === "failure" && Array.isArray(failures)
        ? failures.flatMap((f) =>
            isRecord(f) && typeof f.name === "string" && typeof f.error === "string"
              ? [{ name: f.name, error: f.error }]
              : [],
          )
        : [],
  };
}

export function deriveCiState(refData: ArtifactRefData): CiState {
  const scope = readGitlabCiScope(refData);
  let hasCiData = scope !== null;
  let hasFailure = scope?.status === "failure";
  let hasRunning = scope?.status === "running";
  const errorLines = scope?.failures.map((f) => f.error) ?? [];

  for (const [key, value] of Object.entries(refData)) {
    if (key.startsWith("ci_") && !key.endsWith("_err")) {
      if (scope) continue;
      hasCiData = true;
      if (value === "failure") {
        hasFailure = true;
        const errVal = refData[`${key}_err`];
        if (typeof errVal === "string" && errVal) errorLines.push(errVal);
      } else if (value === "running") {
        hasRunning = true;
      }
    }
    if (key === "merge_conflict" && value === "true") {
      hasFailure = true;
      const errVal = refData.merge_conflict_err;
      if (typeof errVal === "string" && errVal) errorLines.push(errVal);
    }
    // GitHub computes mergeability asynchronously after a push; the webhook
    // route flips this to "checking" while a delayed PR GET resolves the real
    // state — treat as in-progress.
    if (key === "merge_conflict" && value === "checking") {
      hasRunning = true;
    }
  }

  return { hasCiData, hasFailure, hasRunning, errorLines };
}

/** The `refData` key a check's state is stored under. */
export function ciCheckKey(name: string): string {
  return `ci_${name
    .replace(/[^a-z0-9]/gi, "_")
    .toLowerCase()
    .slice(0, 40)}`;
}

/**
 * Failure identities for reminder dedupe. Scoped names retain their full identity. Merge conflicts are not
 * checks and are left out.
 */
export function failingCiCheckKeys(refData: ArtifactRefData): string[] {
  const scope = readGitlabCiScope(refData);
  if (scope) return scope.failures.map((f) => "gitlab:" + JSON.stringify(f.name));
  return Object.entries(refData)
    .filter(([key, value]) => key.startsWith("ci_") && !key.endsWith("_err") && value === "failure")
    .map(([key]) => key)
    .sort();
}

/**
 * Display names of the failing checks, in `failingCiCheckKeys` order. A gate
 * is named by its newest failed `ciRun` job, then by `fallback` (names a
 * caller recovered elsewhere, keyed by gate key), then by the key without its
 * `ci_` prefix.
 */
export function failingCiCheckNames(
  refData: ArtifactRefData,
  fallback: ReadonlyMap<string, string> = new Map(),
): string[] {
  const scope = readGitlabCiScope(refData);
  if (scope) return scope.failures.map((f) => f.name);
  const newest = new Map<string, CiJobProgress>();
  for (const job of Object.values(readCiRun(refData)?.jobs ?? {})) {
    if (job.status !== "failure") continue;
    const key = ciCheckKey(job.name);
    const current = newest.get(key);
    if (!current || (job.id ?? -1) > (current.id ?? -1)) newest.set(key, job);
  }
  return failingCiCheckKeys(refData).map(
    (key) => newest.get(key)?.name ?? fallback.get(key) ?? key.slice("ci_".length),
  );
}

/**
 * True when the PR's checks are all green and nothing is still in flight —
 * i.e. releasing a parked coordinator is safe. `false` when there is no CI data
 * at all (that case is handled separately, with a dwell guard, since the first
 * check webhook may simply not have arrived yet).
 */
export function isCiAllGreen(state: CiState): boolean {
  return state.hasCiData && !state.hasFailure && !state.hasRunning;
}

/**
 * Per-job CI progress, stored at `refData.ciRun` next to the `ci_<key>` gate
 * keys. The scoped outcome or scalar gates drive the dot mark and
 * review gates, reconciliation and failure notices. `ciRun` feeds the
 * sidebar's status line and job table, and the failing check names CI
 * reminders show.
 *
 * On GitLab the record belongs to one pipeline (`pipelineId`). On GitHub it
 * covers every check run on the head commit and has no `pipelineId`.
 */
export const CI_RUN_KEY = "ciRun";

export type CiJobStatus = "queued" | "running" | "success" | "failure";

export interface CiJobProgress {
  /** Provider job id (GitLab build id, GitHub check run id). Orders retries. */
  id?: number;
  name: string;
  status: CiJobStatus;
  startedAt?: string;
  finishedAt?: string;
}

export interface CiRun {
  pipelineId?: number;
  /** Keyed by job key: the full job name, scoped per provider (see `gitHubJobKey`). */
  jobs: Record<string, CiJobProgress>;
}

/** One job as a webhook or reconcile read reports it. `cleared` removes the job. */
export interface CiJobUpdate {
  key: string;
  id?: number;
  name: string;
  status: CiJobStatus | "cleared";
  /**
   * On a `cleared` job: this attempt can never resume under the same id
   * (canceled, ignored failure, any GitHub clear), so a later queued/running
   * report for that id is a stale delivery. GitLab skipped/manual jobs resume
   * under the same id and carry no marker.
   */
  final?: true;
  startedAt?: string;
  finishedAt?: string;
}

export interface CiRunUpdate {
  pipelineId?: number;
  jobs: readonly CiJobUpdate[];
}

/**
 * `update` with its jobs ordered by key, then id, for identity hashes. A
 * GitLab Pipeline Hook lists builds in its own order and the runtime's
 * provider read lists them by job id, so the same pipeline must hash alike.
 */
export function canonicalCiRunUpdate(update: CiRunUpdate): CiRunUpdate {
  const jobs = [...update.jobs].sort(
    (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) || (a.id ?? -1) - (b.id ?? -1),
  );
  return { ...update, jobs };
}

/** Keys that belong to a head's CI state: reset on a new head, moved on publication. */
export function isCiRefDataKey(key: string): boolean {
  return (
    key === "gitlabCiScope" ||
    key === "gitlabCiProof" ||
    key.startsWith("ci_") ||
    key === CI_RUN_KEY ||
    key === "ciClearedJobs" ||
    key === "ciFinalJobs"
  );
}

const CI_JOB_STATUSES: readonly string[] = ["queued", "running", "success", "failure"];

type RefDataValue = ArtifactRefData[string];

function isRecord(value: RefDataValue | undefined): value is Record<string, RefDataValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJob(value: RefDataValue): CiJobProgress | null {
  if (!isRecord(value)) return null;
  const { id, name, status, startedAt, finishedAt } = value;
  if (typeof name !== "string" || typeof status !== "string") return null;
  if (!CI_JOB_STATUSES.includes(status)) return null;
  return {
    ...(typeof id === "number" ? { id } : {}),
    name,
    status: status as CiJobStatus,
    ...(typeof startedAt === "string" ? { startedAt } : {}),
    ...(typeof finishedAt === "string" ? { finishedAt } : {}),
  };
}

export function readCiRun(refData: ArtifactRefData): CiRun | null {
  const raw = refData[CI_RUN_KEY];
  if (!isRecord(raw)) return null;
  const jobs: Record<string, CiJobProgress> = {};
  if (isRecord(raw.jobs)) {
    for (const [key, value] of Object.entries(raw.jobs)) {
      const job = readJob(value);
      if (job) jobs[key] = job;
    }
  }
  return {
    ...(typeof raw.pipelineId === "number" ? { pipelineId: raw.pipelineId } : {}),
    jobs,
  };
}

const STATUS_RANK: Readonly<Record<CiJobUpdate["status"], number>> = {
  queued: 0,
  running: 1,
  success: 2,
  failure: 2,
  cleared: 2,
};

/** Retry IDs take precedence over status ordering within one attempt. */
export function ciJobTransition(prev: CiJobProgress, update: CiJobUpdate) {
  if (update.id !== undefined && prev.id !== undefined && update.id !== prev.id)
    return update.id < prev.id ? "stale" : "retry";
  return STATUS_RANK[update.status] < STATUS_RANK[prev.status] ? "stale" : "current";
}

function applyJobUpdate(jobs: Map<string, CiJobProgress>, update: CiJobUpdate): void {
  const prev = jobs.get(update.key);
  const transition = prev && ciJobTransition(prev, update);
  if (transition === "stale") return;
  const base = transition === "retry" ? undefined : prev;
  if (update.status === "cleared") {
    jobs.delete(update.key);
    return;
  }
  const id = update.id ?? base?.id;
  const startedAt = update.startedAt ?? base?.startedAt;
  const finishedAt = update.finishedAt ?? base?.finishedAt;
  jobs.set(update.key, {
    ...(id !== undefined ? { id } : {}),
    name: update.name,
    status: update.status,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(finishedAt !== undefined ? { finishedAt } : {}),
  });
}

/**
 * Applies one report to the stored record. A GitLab report for a newer
 * pipeline replaces the record; one for an older pipeline leaves it as is.
 * Within a record, a higher job id replaces the job (a retry), a lower one is
 * ignored, and the same job keeps its furthest status. Returns `current`
 * itself when nothing applies.
 */
export function mergeCiRun(current: CiRun | null, update: CiRunUpdate): CiRun | null {
  let base: CiRun;
  if (update.pipelineId !== undefined) {
    const stored = current?.pipelineId;
    if (current && stored !== undefined && update.pipelineId < stored) return current;
    base =
      current && stored === update.pipelineId
        ? current
        : { pipelineId: update.pipelineId, jobs: {} };
  } else {
    base = current ?? { jobs: {} };
  }
  if (base === current && update.jobs.length === 0) return current;
  const jobs = new Map(Object.entries(base.jobs));
  for (const job of update.jobs) applyJobUpdate(jobs, job);
  return {
    ...(base.pipelineId !== undefined ? { pipelineId: base.pipelineId } : {}),
    jobs: Object.fromEntries(jobs),
  };
}

function writeCiRun(refData: ArtifactRefData, run: CiRun): ArtifactRefData {
  // Round-trip through JSON so optional members that are absent stay absent.
  return { ...refData, [CI_RUN_KEY]: JSON.parse(JSON.stringify(run)) as RefDataValue };
}

/** `refData` with `update` applied to its `ciRun`. */
export function withCiRunUpdate(
  refData: ArtifactRefData,
  update: CiRunUpdate | undefined,
): ArtifactRefData {
  if (!update) return refData;
  const current = readCiRun(refData);
  const next = mergeCiRun(current, update);
  if (next === current || next === null) return refData;
  return writeCiRun(refData, next);
}

/**
 * A provider timestamp as ISO UTC truncated to whole seconds. GitLab hooks
 * write `YYYY-MM-DD HH:MM:SS UTC`, the API writes ISO with milliseconds; both
 * come out identical, so a webhook and a reconcile read of the same job store
 * the same refData.
 */
export function normalizeCiTimestamp(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const hook = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (UTC|[+-]\d{4})$/.exec(value);
  const parsed = hook
    ? new Date(`${hook[1]}T${hook[2]}${hook[3] === "UTC" ? "Z" : hook[3]}`)
    : new Date(value);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return `${parsed.toISOString().slice(0, 19)}Z`;
}

/**
 * The progress key of a GitHub check run or Actions job. An Actions job is
 * scoped to its workflow run, so two workflows with a same-named job stay
 * apart and a re-run attempt of that run shares the key. Other check apps are
 * scoped to their check suite.
 */
export function gitHubJobKey(
  name: string,
  scope: { runId?: number | null; detailsUrl?: string | null; checkSuiteId?: number | null },
): string {
  const runId =
    scope.runId ?? /\/actions\/runs\/(\d+)\/job\/\d+/.exec(scope.detailsUrl ?? "")?.[1] ?? null;
  if (runId != null) return `${String(runId)}/${name}`;
  if (scope.checkSuiteId != null) return `suite:${String(scope.checkSuiteId)}/${name}`;
  return name;
}

export interface CiProgressJob extends CiJobProgress {
  key: string;
}

export interface CiProgress {
  pipelineId?: number;
  counts: Record<CiJobStatus, number>;
  total: number;
  /** Sorted passed, failed, running, queued, then by name. */
  jobs: CiProgressJob[];
  /** Earliest job start. */
  startedAt?: string;
  /** Latest job finish. */
  finishedAt?: string;
  /** A job is still queued or running. */
  active: boolean;
}

const DISPLAY_ORDER: Readonly<Record<CiJobStatus, number>> = {
  success: 0,
  failure: 1,
  running: 2,
  queued: 3,
};

/** The sidebar's view of `ciRun`; `null` when there is no job to show. */
export function deriveCiProgress(refData: ArtifactRefData): CiProgress | null {
  const run = readCiRun(refData);
  if (!run) return null;
  const jobs = Object.entries(run.jobs)
    .map(([key, job]) => ({ ...job, key }))
    .sort(
      (a, b) =>
        DISPLAY_ORDER[a.status] - DISPLAY_ORDER[b.status] ||
        a.name.localeCompare(b.name) ||
        a.key.localeCompare(b.key),
    );
  if (jobs.length === 0) return null;
  const counts: Record<CiJobStatus, number> = { queued: 0, running: 0, success: 0, failure: 0 };
  let startedAt: string | undefined;
  let finishedAt: string | undefined;
  for (const job of jobs) {
    counts[job.status] += 1;
    if (job.startedAt && (!startedAt || job.startedAt < startedAt)) startedAt = job.startedAt;
    if (job.finishedAt && (!finishedAt || job.finishedAt > finishedAt)) {
      finishedAt = job.finishedAt;
    }
  }
  return {
    ...(run.pipelineId !== undefined ? { pipelineId: run.pipelineId } : {}),
    counts,
    total: jobs.length,
    jobs,
    ...(startedAt ? { startedAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    active: counts.queued + counts.running > 0,
  };
}

/** A delayed status effect must still name the revision currently projected for its context. */
export function isCurrentCiStatusRevision(
  refData: ArtifactRefData,
  revision: number | undefined,
  keys: readonly string[] | undefined,
): boolean {
  if (revision === undefined) return true;
  if (!keys?.length) return false;
  const run = readCiRun(refData);
  return keys.every((key) => key.startsWith("status:") && run?.jobs[key]?.id === revision);
}
