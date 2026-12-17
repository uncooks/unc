import {
  formatCiFailureNotice,
  type CiFailureNotice,
  type CiFailureNoticeOptions,
  type CiNoticeAnnotation,
  type CiNoticeArtifactGap,
  type CiNoticeCheckOutput,
  type CiNoticeFile,
  type CiNoticeTest,
  type CiNoticeUnlistedArtifacts,
} from "@/server/engine/messages";
import { sanitizeCiLogText } from "@/server/git/log-sanitize";
import type { CheckRunDetails, CommitChecks } from "@/server/git/provider-types";
import { CI_FAILED_CONCLUSIONS } from "./ci-aggregate";

type InventoryRead = Extract<CommitChecks, { status: "ok" }>;
type FailedJob = InventoryRead["failedJobs"][number];

/** Represent each failed pipeline by its failed jobs and bridges, or by
 * the parent itself when GitLab provides no failed children (e.g. invalid YAML). */
export function scopedGitlabFailures(read: InventoryRead) {
  const lanes = new Map<string, Map<string, string>>();
  function lane(id: string) {
    const checks = lanes.get(id) ?? new Map<string, string>();
    lanes.set(id, checks);
    return checks;
  }
  for (const item of read.items) {
    if (
      item.pipelineId &&
      (item.kind === "job" || item.kind === "bridge") &&
      CI_FAILED_CONCLUSIONS.has(item.conclusion ?? "")
    )
      lane(item.pipelineId).set(item.name, item.name);
  }
  for (const s of read.settlements) {
    const id = s.progress?.pipelineId;
    if (s.kind !== "completed" || id === undefined) continue;
    for (const name of s.failed) lane(String(id)).set(name, s.errorByCheck?.[name] ?? name);
  }
  for (const item of read.items) {
    if (
      item.kind === "pipeline" &&
      !lanes.has(item.id) &&
      CI_FAILED_CONCLUSIONS.has(item.conclusion ?? "")
    )
      lane(item.id).set(item.name, item.name);
  }
  return [...lanes.values()]
    .flatMap((checks) => [...checks].map(([name, error]) => ({ name, error })))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** One failed job's provider details and its attached log and artifact zip, when it has them. */
export interface CiJobRead {
  job: FailedJob;
  details: CheckRunDetails | null;
  log: CiNoticeFile | null;
  artifacts?: CiNoticeFile | null;
}
/** What a settlement learned about the failed jobs' artifacts beyond the attached zips. */
export interface CiArtifactFacts {
  gaps: readonly CiNoticeArtifactGap[];
  unlisted: readonly CiNoticeUnlistedArtifacts[];
}

const byName = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

/** Names of every cancelled check, in inventory order. */
export function cancelledCiNames(read: InventoryRead): string[] {
  return read.items.filter((item) => item.conclusion === "cancelled").map((item) => item.name);
}

/** Failed jobs in notice order: cancelled ones dropped (their logs carry no failure detail), one per job id. */
export function failedCiJobs(read: InventoryRead): FailedJob[] {
  const cancelled = new Set(
    read.items
      .filter(
        (item) => (item.kind === "job" || item.kind === "run") && item.conclusion === "cancelled",
      )
      .map((item) => item.id),
  );
  const jobs = new Map<string, FailedJob>();
  for (const job of read.failedJobs)
    if (!cancelled.has(job.jobId) && !jobs.has(job.jobId)) jobs.set(job.jobId, job);
  return [...jobs.values()].sort((a, b) => byName(a.name, b.name) || byName(a.jobId, b.jobId));
}

/** Merge `item` under `key`, adding `job` to the jobs it came from. */
function merge<T extends { jobs: string[] }>(
  into: Map<string, T>,
  key: string,
  job: string,
  create: () => T,
): T {
  const current = into.get(key) ?? create();
  if (!current.jobs.includes(job)) current.jobs.push(job);
  into.set(key, current);
  return current;
}

/**
 * The notice of a failed CI read, from provider data only: jobs with their
 * attached logs, check output, the provider's test report and annotations.
 * Each test and annotation is merged by content and names every job it came
 * from. Its cost is its rendered length in a markdown loop.
 */
export function createCiFailureNotice(
  headSha: string,
  read: InventoryRead,
  jobs: readonly CiJobRead[],
  overflowFiles: CiFailureNoticeOptions["overflowFiles"],
  artifacts: CiArtifactFacts = { gaps: [], unlisted: [] },
): CiFailureNotice {
  const tests = new Map<string, CiNoticeTest & { jobs: string[] }>();
  const annotations = new Map<string, CiNoticeAnnotation & { jobs: string[] }>();
  const truncated: string[] = [];
  for (const { job, details } of jobs) {
    if (!details) continue;
    for (const test of details.failedTests ?? []) {
      const fields = {
        suite: sanitizeCiLogText(test.suite),
        name: sanitizeCiLogText(test.name),
        ...(test.file ? { file: sanitizeCiLogText(test.file) } : {}),
        message: sanitizeCiLogText(test.message),
      };
      const merged = merge(
        tests,
        JSON.stringify([fields.suite, fields.name, fields.file ?? "", fields.message]),
        job.name,
        () => ({ ...fields, jobs: [], shared: false }),
      );
      if (test.suiteJobCount !== undefined) merged.shared = true;
    }
    for (const annotation of details.annotations) {
      const fields = {
        path: sanitizeCiLogText(annotation.path),
        line: annotation.line,
        message: sanitizeCiLogText(annotation.message),
      };
      merge(
        annotations,
        JSON.stringify([fields.path, fields.line, fields.message]),
        job.name,
        () => ({ ...fields, jobs: [] }),
      );
    }
    if (details.annotationsTruncated && !truncated.includes(job.name)) truncated.push(job.name);
  }
  // Current inventory carries check output even when optional job-detail reads have no log.
  const outputs = new Map<string, CiNoticeCheckOutput & { checks: string[] }>();
  const addOutput = (check: string, title?: string, summary?: string) => {
    if (!title && !summary) return;
    const entry = {
      ...(title ? { title: sanitizeCiLogText(title) } : {}),
      ...(summary ? { summary: sanitizeCiLogText(summary) } : {}),
    };
    const key = JSON.stringify([entry.title ?? "", entry.summary ?? ""]);
    const current = outputs.get(key) ?? { ...entry, checks: [] };
    if (!current.checks.includes(check)) current.checks.push(check);
    outputs.set(key, current);
  };
  for (const settlement of read.settlements) {
    if (settlement.kind !== "completed" || !settlement.failed.length) continue;
    const [only] = settlement.failed;
    if (settlement.failed.length === 1 && only !== undefined)
      addOutput(only, settlement.errorByCheck?.[only], settlement.outputSummary);
    else {
      for (const name of settlement.failed) addOutput(name, settlement.errorByCheck?.[name]);
      if (settlement.outputSummary)
        for (const name of settlement.failed) addOutput(name, undefined, settlement.outputSummary);
    }
  }
  const sortJobs = <T extends { jobs: string[] }>(items: Iterable<T>) =>
    [...items].map((item) => ({ ...item, jobs: [...item.jobs].sort(byName) }));
  return formatCiFailureNotice(
    {
      headSha,
      failedNames: read.items.some((i) => i.kind === "pipeline" && i.pipelineId)
        ? scopedGitlabFailures(read).map((f) => f.name)
        : read.items
            .filter((item) => CI_FAILED_CONCLUSIONS.has(item.conclusion ?? ""))
            .map((item) => item.name),
      cancelledNames: cancelledCiNames(read),
      jobs: jobs.map(({ job, log, artifacts: zip }) => ({
        name: job.name,
        log,
        artifacts: zip ?? null,
      })),
      checkOutputs: [...outputs.values()],
      tests: sortJobs(tests.values()),
      annotations: sortJobs(annotations.values()),
      annotationsTruncated: truncated.sort(byName),
      artifactGaps: artifacts.gaps.map((gap) => ({
        ...gap,
        name: sanitizeCiLogText(gap.name),
        jobs: [...gap.jobs].sort(byName),
      })),
      unlistedArtifacts: artifacts.unlisted,
    },
    { overflowFiles },
  );
}

export function formatCiUploadRefs(
  refs: readonly { filename: string; uploadId: string }[],
): string {
  return refs.map((ref) => `[${ref.filename}](upload://${ref.uploadId})`).join("\n");
}
