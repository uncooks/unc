// ---------------------------------------------------------------------------
// Forge notification messages
// ---------------------------------------------------------------------------

import { excerptCiLog } from "@/server/git/log-sanitize";
import { escapeMarkdown as md } from "@/server/integrations/routing/template-language/render";

/**
 * Canonical rebase instruction shared by every event-driven message that
 * tells the coordinator to rebase onto the PR's target branch. Keeping this
 * in one place means the actual command, conflict-resolution steps, and the
 * "push happens automatically" reassurance never drift between call sites.
 */
export function formatRebaseInstruction(targetBranch: string): string {
  return (
    `Run:\n` +
    `  git rebase origin/${targetBranch}\n` +
    `  # if conflicts: resolve, git add ., git rebase --continue\n` +
    `Then commit and call submit_result. Publishing the Result is what pushes the branch, from the head it freezes.`
  );
}

export function formatBrowserGitSyncInstruction(
  mode: "rebase" | "merge",
  baseBranch: string,
  localGoal = false,
): string {
  const ref = localGoal ? `refs/heads/${baseBranch}` : `origin/${baseBranch}`;
  return mode === "merge"
    ? `merge local ${ref} into this branch, resolve conflicts, verify.`
    : `rebase onto local ${ref}, linearize, combine on conflict, verify.`;
}

/** Failed jobs a notice lists with their logs. */
export const CI_NOTICE_MAX_FAILED_JOBS = 10;
/** Distinct failed tests a notice lists. */
export const CI_NOTICE_MAX_FAILED_TESTS = 10;
/** Distinct annotations a notice lists. */
export const CI_NOTICE_MAX_ANNOTATIONS = 10;
/** Lines one failed test takes in a notice, its header and code fence included. */
export const CI_NOTICE_FAILED_TEST_MAX_LINES = 20;
/** Whole-notice size, in characters of the final markdown. */
export const CI_NOTICE_MAX_CHARS = 10_000;

const HEADER_NAMES_MAX = 2000;
const JOB_NAME_MAX = 100;
const ATTRIBUTION_MAX = 500;
const TEST_MESSAGE_MAX_CHARS = 1000;
const ANNOTATION_MAX_LINES = 5;
const ANNOTATION_MAX_CHARS = 500;
const CHECK_OUTPUT_MAX_ENTRIES = 3;
const CHECK_OUTPUT_TITLE_MAX = 200;
const CHECK_OUTPUT_SUMMARY_MAX_LINES = 10;
const CHECK_OUTPUT_SUMMARY_MAX_CHARS = 1000;
const CHECK_OUTPUT_SECTION_MAX = 2048;
const ARTIFACT_GAPS_MAX = 10;
const MIB = 1024 * 1024;

/** An attached file represented as a named Markdown upload link. */
export interface CiNoticeFile {
  filename: string;
  uploadId: string;
}
export interface CiNoticeJob {
  name: string;
  /** Null when the job has no attached log. */
  log: CiNoticeFile | null;
  /** The repacked zip of the job's CI artifacts, shared by every job of its scope. */
  artifacts?: CiNoticeFile | null;
}
export type CiNoticeArtifactGapReason =
  | "expired"
  | "too_large"
  | "download_failed"
  | "partial"
  | "not_inspected";
/** A CI artifact the notice doesn't attach whole, merged across the jobs that share it. */
export interface CiNoticeArtifactGap {
  name: string;
  jobs: readonly string[];
  reason: CiNoticeArtifactGapReason;
  /** The provider's size, named for `too_large`. */
  sizeBytes?: number;
}
/** Artifacts a run has beyond the provider listing bound. */
export interface CiNoticeUnlistedArtifacts {
  runId: string;
  count: number;
}
/** One distinct failed test, merged across the jobs that reported it. */
export interface CiNoticeTest {
  suite: string;
  name: string;
  file?: string;
  message: string;
  jobs: readonly string[];
  /** The provider can't say which of `jobs` the test failed in. */
  shared: boolean;
}
/** One distinct check annotation, merged across the jobs that reported it. */
export interface CiNoticeAnnotation {
  path: string;
  line: number;
  message: string;
  jobs: readonly string[];
}
/** One distinct check output title/summary, merged across checks. */
export interface CiNoticeCheckOutput {
  checks: readonly string[];
  title?: string;
  summary?: string;
}
export interface CiFailureNoticeFacts {
  headSha: string;
  /** Every failed, timed-out or action-required check name. */
  failedNames: readonly string[];
  /** Every cancelled check name, listed apart from the failures. */
  cancelledNames?: readonly string[];
  /** Non-cancelled failed jobs in listing order; the first `CI_NOTICE_MAX_FAILED_JOBS` are listed. */
  jobs: readonly CiNoticeJob[];
  checkOutputs: readonly CiNoticeCheckOutput[];
  tests: readonly CiNoticeTest[];
  annotations: readonly CiNoticeAnnotation[];
  /** Jobs whose annotations the provider cut short. */
  annotationsTruncated: readonly string[];
  artifactGaps?: readonly CiNoticeArtifactGap[];
  unlistedArtifacts?: readonly CiNoticeUnlistedArtifacts[];
}
export interface CiFailureNoticeOptions {
  /** Where each complete list goes when the notice can't hold it; uploaded only when returned in `overflow`. */
  overflowFiles: Record<"checkOutput" | "tests" | "annotations", CiNoticeFile>;
  maxChars?: number;
}
export interface CiFailureNotice {
  text: string;
  /** Complete lists the notice links but doesn't hold; the caller attaches each one. */
  overflow: Partial<Record<"checkOutput" | "tests" | "annotations", string>>;
}

function fileLink(file: CiNoticeFile): string {
  return `[${md(file.filename)}](upload://${file.uploadId})`;
}

/**
 * `text` escaped as markdown, cut between characters so the escaped result,
 * with `…` when cut, stays within `max`.
 */
function clipEscaped(text: string, max: number): string {
  const escaped = md(text);
  if (escaped.length <= max) return escaped;
  let used = 1;
  let kept = "";
  for (const char of text) {
    const next = md(char);
    if (used + next.length > max) break;
    used += next.length;
    kept += next;
  }
  return `${kept}…`;
}

function clipLength(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** At most `maxLines` lines and `maxChars` characters of `text`, and whether it was cut. */
function clipBlock(text: string, maxLines: number, maxChars: number) {
  const lines = text.split("\n");
  let kept = lines.slice(0, maxLines).join("\n");
  let clipped = lines.length > maxLines;
  if (kept.length > maxChars) {
    kept = kept.slice(0, maxChars);
    clipped = true;
  }
  return { lines: clipped ? [...kept.split("\n"), "…"] : kept.split("\n"), clipped };
}

/**
 * A failed test's message: whole when it fits, else its failure lines and tail
 * via `excerptCiLog`, and whether it was cut. Its lines leave room for the
 * entry line and the two fence lines around them.
 */
function clipTestMessage(message: string): { lines: string[]; clipped: boolean } {
  if (message === "") return { lines: [], clipped: false };
  const budget = {
    maxLines: CI_NOTICE_FAILED_TEST_MAX_LINES - 3,
    maxChars: TEST_MESSAGE_MAX_CHARS,
  };
  const lines = message.split("\n");
  if (lines.length <= budget.maxLines && message.length <= budget.maxChars)
    return { lines, clipped: false };
  const excerpt = excerptCiLog(message, budget);
  return { lines: excerpt === "" ? [] : excerpt.split("\n"), clipped: true };
}

function jobList(jobs: readonly string[]): string {
  return clipLength(jobs.join(", "), ATTRIBUTION_MAX);
}

/** Whether `jobList` cuts some of `jobs`' names. */
function jobListClipped(jobs: readonly string[]): boolean {
  return jobs.join(", ").length > ATTRIBUTION_MAX;
}

function attribution(jobs: readonly string[], shared: boolean): string {
  return shared ? `may have failed in any of ${jobList(jobs)}` : jobList(jobs);
}

/** Whether every item has the same complete job set (and sharing), which the section heading then names. */
function sameJobs(items: readonly { jobs: readonly string[]; shared?: boolean }[]): boolean {
  const key = (item: { jobs: readonly string[]; shared?: boolean }) =>
    JSON.stringify([item.shared ?? false, item.jobs]);
  const first = items[0];
  return first !== undefined && items.every((item) => key(item) === key(first));
}

/**
 * Verbatim lines as a fenced code block nested in a list item. The fence is
 * longer than any backtick run in the lines, so none of them can close it.
 */
function fencedLines(lines: readonly string[]): string[] {
  if (!lines.length) return [];
  const longest = Math.max(
    0,
    ...lines.map((line) => Math.max(0, ...[...line.matchAll(/`+/g)].map((run) => run[0].length))),
  );
  const fence = "`".repeat(Math.max(3, longest + 1));
  // Blank lines keep their indent, so no line inside an entry reads as a section break.
  return [`    ${fence}`, ...lines.map((line) => `    ${line}`), `    ${fence}`];
}

function testHeader(test: CiNoticeTest): string {
  return `${test.suite} › ${test.name}${test.file ? ` (${test.file})` : ""}`;
}

function annotationHeader(annotation: CiNoticeAnnotation): string {
  return `${annotation.path}:${String(annotation.line)}`;
}

function checkOutputHeader(output: CiNoticeCheckOutput): string {
  return `${output.checks.join(", ")}:${output.title ? ` ${output.title}` : ""}`;
}

/**
 * The full lists behind a notice's overflow links. Plain text, untruncated:
 * the notice keeps only what fits its budget.
 */
function fullTestList(tests: readonly CiNoticeTest[]): string {
  return tests
    .map((test) =>
      [
        testHeader(test),
        test.shared
          ? `May have failed in any of: ${test.jobs.join(", ")}`
          : `Jobs: ${test.jobs.join(", ")}`,
        ...(test.message ? [test.message] : []),
      ].join("\n"),
    )
    .join("\n\n")
    .concat("\n");
}

function fullAnnotationList(
  annotations: readonly CiNoticeAnnotation[],
  truncated: readonly string[],
): string {
  return [
    ...annotations.map((annotation) =>
      [
        `${annotationHeader(annotation)}: ${annotation.message}`,
        `Jobs: ${annotation.jobs.join(", ")}`,
      ].join("\n"),
    ),
    ...(truncated.length
      ? [`Some annotations were not returned by the provider for: ${truncated.join(", ")}`]
      : []),
  ]
    .join("\n\n")
    .concat("\n");
}

function fullCheckOutput(outputs: readonly CiNoticeCheckOutput[]): string {
  return outputs
    .map((output) =>
      [checkOutputHeader(output), ...(output.summary ? [output.summary] : [])].join("\n"),
    )
    .join("\n\n")
    .concat("\n");
}

interface OptionalSection {
  /** Absent when the section has no complete list to attach. */
  key?: keyof CiFailureNotice["overflow"];
  heading: string;
  /**
   * The heading without the job attribution its entries rely on. When `heading`
   * can't fit beside the overflow line, this one stands alone over that line.
   */
  bareHeading?: string;
  blocks: string[][];
  limit: number;
  maxRoom?: number;
  /** An entry was cut, so the complete list is attached whatever fits. */
  clipped: boolean;
  /** A line after the entries, kept when it fits; the complete list carries it otherwise. */
  trailer: string[];
  /** The overflow line for `count` entries left out. */
  more: (count: number) => string;
  full?: () => string;
}

const ARTIFACT_GAP_TEXT: Record<CiNoticeArtifactGapReason, (gap: CiNoticeArtifactGap) => string> = {
  expired: () => "expired",
  too_large: (gap) =>
    gap.sizeBytes === undefined
      ? "too large"
      : `too large (${String(Math.ceil(gap.sizeBytes / MIB))} MiB)`,
  download_failed: () => "download failed",
  partial: () => "partially omitted (see _unc-omitted.txt)",
  not_inspected: () => "compressed or encrypted content not inspected",
};

function artifactGapLine(gap: CiNoticeArtifactGap): string {
  return `- ${md(`${clipLength(gap.name, JOB_NAME_MAX)} (${jobList(gap.jobs)}): ${ARTIFACT_GAP_TEXT[gap.reason](gap)}`)}`;
}

/**
 * The CI failure notice. Only the header line is always present, followed by
 * a `Cancelled:` line when cancelled checks accompany the failures; each other
 * section appears when it has entries:
 *
 * - `Jobs:` the first `CI_NOTICE_MAX_FAILED_JOBS` failed jobs, each with a
 *   link to its own attached log or `no log`, then a link to the zip of its
 *   CI artifacts when one is attached;
 * - `Check output:` each distinct check output title/summary once, naming
 *   its checks;
 * - `Failed tests:` each distinct failed test once, naming every job it came
 *   from, or every job it may have failed in when the provider can't say,
 *   with its message verbatim in a fenced code block;
 * - `Annotations:` each distinct check annotation once, naming its jobs;
 * - `Artifacts not attached:` each CI artifact left out of the zips or cut
 *   short, naming its jobs and why, then the artifacts beyond a run's
 *   provider listing bound. It has no complete list: what doesn't fit ends
 *   with a count.
 *
 * The text is final markdown: every provider string outside a code block is
 * escaped here, so a template inserts it without escaping it again. Every
 * line's cost is its length, and the whole notice stays within `maxChars`.
 * Header and jobs come first, then each optional section in the
 * order above. Room for each section's overflow line, under its heading
 * without job attribution, is held back until that section's turn. A section
 * that doesn't fit ends with a link to its complete list, which is returned in
 * `overflow` for the caller to attach; when the attributed heading itself
 * doesn't fit, the bare heading carries only that link.
 */
export function formatCiFailureNotice(
  facts: CiFailureNoticeFacts,
  options: CiFailureNoticeOptions,
): CiFailureNotice {
  const cost = (lines: readonly string[]) => lines.reduce((sum, line) => sum + line.length + 1, 0);
  const sections: string[][] = [];
  const overflow: CiFailureNotice["overflow"] = {};
  const header = formatCiFailureHeader(facts);
  if (facts.jobs.length) {
    const listed = facts.jobs.slice(0, CI_NOTICE_MAX_FAILED_JOBS);
    const more = facts.jobs.length - listed.length;
    sections.push([
      "Jobs:",
      ...listed.map(
        (job) =>
          `- ${md(clipLength(job.name, JOB_NAME_MAX))} — ${job.log ? fileLink(job.log) : "no log"}${job.artifacts ? ` · artifacts: ${fileLink(job.artifacts)}` : ""}`,
      ),
      ...(more > 0 ? [`… ${String(more)} more failed jobs (logs not attached)`] : []),
    ]);
  }
  const moreLine = (file: CiNoticeFile) => (count: number) =>
    `… ${count > 0 ? `${String(count)} more — ` : ""}full list: ${fileLink(file)}`;
  const optional: OptionalSection[] = [];
  if (facts.checkOutputs.length) {
    let clipped = false;
    const blocks = facts.checkOutputs.map((output) => {
      const title = output.title ? clipLength(output.title, CHECK_OUTPUT_TITLE_MAX) : undefined;
      const summary = output.summary
        ? clipBlock(output.summary, CHECK_OUTPUT_SUMMARY_MAX_LINES, CHECK_OUTPUT_SUMMARY_MAX_CHARS)
        : null;
      if (title !== output.title || summary?.clipped) clipped = true;
      return [
        `- ${md(checkOutputHeader({ checks: output.checks, ...(title ? { title } : {}) }))}`,
        ...(summary?.lines.map((line) => `    ${md(line)}`) ?? []),
      ];
    });
    optional.push({
      key: "checkOutput",
      heading: "Check output:",
      blocks,
      limit: CHECK_OUTPUT_MAX_ENTRIES,
      maxRoom: CHECK_OUTPUT_SECTION_MAX,
      clipped,
      trailer: [],
      more: (count) =>
        `… ${count > 0 ? `${String(count)} more — ` : ""}full check output: ${fileLink(options.overflowFiles.checkOutput)}`,
      full: () => fullCheckOutput(facts.checkOutputs),
    });
  }
  if (facts.tests.length) {
    const [first] = facts.tests;
    const hoisted = first && sameJobs(facts.tests) ? attribution(first.jobs, first.shared) : null;
    let clipped = false;
    const blocks = facts.tests.map((test) => {
      const message = clipTestMessage(test.message);
      if (message.clipped || jobListClipped(test.jobs)) clipped = true;
      return [
        `- ${md(testHeader(test))}${hoisted ? "" : ` — ${md(attribution(test.jobs, test.shared))}`}`,
        ...fencedLines(message.lines),
      ];
    });
    optional.push({
      key: "tests",
      heading: `Failed tests${hoisted ? ` (${md(hoisted)})` : ""}:`,
      ...(hoisted ? { bareHeading: "Failed tests:" } : {}),
      blocks,
      limit: CI_NOTICE_MAX_FAILED_TESTS,
      clipped,
      trailer: [],
      more: moreLine(options.overflowFiles.tests),
      full: () => fullTestList(facts.tests),
    });
  }
  if (facts.annotations.length || facts.annotationsTruncated.length) {
    const [first] = facts.annotations;
    const hoisted = first && sameJobs(facts.annotations) ? jobList(first.jobs) : null;
    let clipped = jobListClipped(facts.annotationsTruncated);
    const blocks = facts.annotations.map((annotation) => {
      const message = clipBlock(annotation.message, ANNOTATION_MAX_LINES, ANNOTATION_MAX_CHARS);
      if (message.clipped || jobListClipped(annotation.jobs)) clipped = true;
      const [line = "", ...rest] = message.lines;
      return [
        `- ${md(annotationHeader(annotation))}: ${md(line)}${hoisted ? "" : ` — ${md(jobList(annotation.jobs))}`}`,
        ...rest.map((text) => `    ${md(text)}`),
      ];
    });
    optional.push({
      key: "annotations",
      heading: `Annotations${hoisted ? ` (${md(hoisted)})` : ""}:`,
      ...(hoisted ? { bareHeading: "Annotations:" } : {}),
      blocks,
      limit: CI_NOTICE_MAX_ANNOTATIONS,
      clipped,
      trailer: facts.annotationsTruncated.length
        ? [
            `Some annotations were not returned by the provider for: ${md(jobList(facts.annotationsTruncated))}`,
          ]
        : [],
      more: moreLine(options.overflowFiles.annotations),
      full: () => fullAnnotationList(facts.annotations, facts.annotationsTruncated),
    });
  }
  const artifactBlocks = [
    ...(facts.artifactGaps ?? []).map((gap) => [artifactGapLine(gap)]),
    ...(facts.unlistedArtifacts ?? []).map((run) => [
      `- ${String(run.count)} more artifacts of run ${md(run.runId)} not listed (provider listing bound)`,
    ]),
  ];
  if (artifactBlocks.length)
    optional.push({
      heading: "Artifacts not attached:",
      blocks: artifactBlocks,
      limit: ARTIFACT_GAPS_MAX,
      clipped: false,
      trailer: [],
      more: (count) => `… ${String(count)} more`,
    });
  // A heading costs one newline more than its line: sections are joined by a blank line.
  const headingCost = (heading: string) => heading.length + 2;
  const reservedHeadingCost = (section: OptionalSection) =>
    headingCost(section.bareHeading ?? section.heading);
  const overflowCost = (section: OptionalSection) => cost([section.more(section.blocks.length)]);
  // Each optional section's shortest heading and overflow line are held back until its turn.
  let remaining =
    (options.maxChars ?? CI_NOTICE_MAX_CHARS) -
    header.length -
    sections.reduce((sum, lines) => sum + cost(lines) + 1, 0) -
    optional.reduce(
      (sum, section) => sum + reservedHeadingCost(section) + overflowCost(section),
      0,
    );
  for (const section of optional) {
    const more = overflowCost(section);
    remaining += reservedHeadingCost(section) + more;
    const heading =
      section.bareHeading !== undefined && headingCost(section.heading) + more > remaining
        ? section.bareHeading
        : section.heading;
    const headCost = headingCost(heading);
    // Only header and jobs past the whole budget leave no room for what was held back.
    if (headCost + more > remaining) continue;
    if (heading !== section.heading) {
      // Entries under the bare heading would lose their attribution: only the link follows it.
      sections.push([heading, section.more(section.blocks.length)]);
      if (section.key && section.full) overflow[section.key] = section.full();
      remaining -= headCost + more;
      continue;
    }
    let room = Math.min(section.maxRoom ?? remaining, remaining) - headCost;
    // A clipped entry always needs the overflow line; otherwise only while entries remain.
    if (section.clipped) room -= more;
    const kept: string[][] = [];
    let used = 0;
    const trailer = cost(section.trailer);
    // After the last entry comes the trailer, or the overflow line when the trailer doesn't fit.
    const afterLast = trailer ? Math.min(trailer, more) : 0;
    for (const [index, block] of section.blocks.entries()) {
      if (index >= section.limit) break;
      const next = cost(block);
      const after = section.clipped ? 0 : index === section.blocks.length - 1 ? afterLast : more;
      if (used + next + after > room) break;
      kept.push(block);
      used += next;
    }
    const omitted = section.blocks.length - kept.length;
    const lines = [section.heading, ...kept.flat()];
    let overflows = omitted > 0 || section.clipped;
    if (trailer && used + trailer + (overflows && !section.clipped ? more : 0) <= room) {
      lines.push(...section.trailer);
      used += trailer;
    } else if (trailer) overflows = true;
    if (overflows) {
      lines.push(section.more(omitted));
      used += more;
      if (section.key && section.full) overflow[section.key] = section.full();
    }
    if (lines.length === 1) continue;
    sections.push(lines);
    remaining -= headCost + used;
  }

  return {
    text: [header, ...sections.map((lines) => lines.join("\n"))].join("\n\n"),
    overflow,
  };
}

/** Bounded provider evidence, including when a receipt has no private uploads. */
export function formatCiFailureHeader(
  facts: Pick<CiFailureNoticeFacts, "headSha" | "failedNames" | "cancelledNames">,
) {
  const nameList = (names: readonly string[]) =>
    clipEscaped([...new Set(names)].join(", "), HEADER_NAMES_MAX);
  return [
    `CI failed on ${facts.headSha}: ${nameList(facts.failedNames)}`,
    ...(facts.cancelledNames?.length ? [`Cancelled: ${nameList(facts.cancelledNames)}`] : []),
  ].join("\n");
}

/** Summary of a CI run that only cancellations kept from passing; it carries no failure detail. */
export function formatCiCancelledSummary(
  headSha: string,
  cancelledNames: readonly string[],
): string {
  const names = clipLength([...new Set(cancelledNames)].join(", "), HEADER_NAMES_MAX);
  return `CI cancelled on ${headSha}: ${names}`;
}

/**
 * Change request for a Result whose publication push the runtime refused:
 * the frozen head conflicts with the base branch. `refusal` is the runtime's
 * error, which names the conflicting paths.
 */
export function formatPublicationConflictMessage(
  headBranch: string,
  targetBranch: string,
  refusal: string,
  opts?: { goal?: boolean },
): string {
  return (
    `The Result branch \`${headBranch}\` can't be merged into \`${targetBranch}\`, so publication did not push it and no CI ran.\n` +
    `${refusal}\n` +
    `The latest \`origin/${targetBranch}\` has already been fetched into your worktree.\n` +
    (opts?.goal ? formatGoalMergeInstruction(targetBranch) : formatRebaseInstruction(targetBranch))
  );
}

function formatGoalMergeInstruction(targetBranch: string): string {
  return (
    `If the goal is at 100%, call \`set_task_progress\` with a value below 100 to reopen it.\n` +
    `Create a new goal child with \`create_child\` to merge \`origin/${targetBranch}\` into its branch, resolve conflicts and verify.\n` +
    `Review the child's Result, merge the child into the goal branch, and accept it. Preserve the merge commits.\n` +
    `Then call \`set_task_progress(100)\` and \`submit_result\` to publish the updated goal Result.`
  );
}

export function formatMergeConflictMessage(
  ref: string,
  targetBranch: string,
  opts?: { goal?: boolean },
): string {
  if (opts?.goal) {
    return (
      `${ref} can't be merged into \`${targetBranch}\`: there are conflicts.\n` +
      `The latest \`origin/${targetBranch}\` has already been fetched into your worktree.\n` +
      formatGoalMergeInstruction(targetBranch)
    );
  }
  return (
    `${ref} can't be merged into \`${targetBranch}\` — there are conflicts.\n` +
    `The latest \`origin/${targetBranch}\` has already been fetched into your worktree.\n` +
    `Fix if relevant to your work, surface to user otherwise. This doesn't require planning.\n` +
    formatRebaseInstruction(targetBranch)
  );
}
