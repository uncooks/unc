/**
 * Size bound of one stored CI log. Separate from `UPLOADS_MAX_FILE_BYTES`,
 * which limits human uploads. A longer log keeps its last bytes, where the
 * failures and the summary are.
 */
export const CI_LOG_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
/** Room for the truncation line in front of a cut log. */
const TRUNCATION_LINE_RESERVE = 200;

/** One artifact scope's repacked zip: a GitHub run's or a GitLab job's. */
export const CI_ARTIFACTS_SCOPE_MAX_BYTES = 100 * 1024 * 1024;
/** Every artifact zip one notice attaches. */
export const CI_ARTIFACTS_NOTICE_MAX_BYTES = 200 * 1024 * 1024;

const safeComponent = (value: string) =>
  value
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|-+$/g, "")
    .slice(0, 80);

/** `ci-<check>-<jobId>.log`, reduced to characters valid in one path component. */
export function ciLogFilename(checkName: string, jobId: string): string {
  return `ci-${safeComponent(checkName) || "check"}-${safeComponent(jobId) || "job"}.log`;
}

/** `ci-artifacts-run-<runId>.zip` for a run scope, else `ci-artifacts-<check>-<jobId>.zip`. */
export function ciArtifactsFilename(scope: string, checkName: string, jobId: string): string {
  const run = /^run:(\d+)$/.exec(scope)?.[1];
  if (run) return `ci-artifacts-run-${run}.zip`;
  return `ci-artifacts-${safeComponent(checkName) || "check"}-${safeComponent(jobId) || "job"}.zip`;
}

/** The log as UTF-8, cut to its last `maxBytes` at a line boundary when longer. */
export function boundCiLog(logText: string, maxBytes = CI_LOG_UPLOAD_MAX_BYTES): Buffer {
  const bytes = Buffer.from(logText, "utf8");
  if (bytes.length <= maxBytes) return bytes;
  let kept = bytes.subarray(bytes.length - (maxBytes - TRUNCATION_LINE_RESERVE));
  const firstNewline = kept.indexOf(0x0a);
  if (firstNewline !== -1) kept = kept.subarray(firstNewline + 1);
  const header = Buffer.from(
    `… ${String(bytes.length - kept.length)} bytes truncated from the start of this log …\n`,
    "utf8",
  );
  return Buffer.concat([header, kept]);
}
