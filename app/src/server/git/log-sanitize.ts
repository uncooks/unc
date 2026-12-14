/**
 * Cleans raw CI log text from a git provider's job/trace endpoint so it is
 * usable both as agent prompt input and as the body of an integration delivery
 * rendered through MilkdownEditor, and picks the part of it a CI failure
 * notice shows inline.
 *
 * `sanitizeCiLogText` strips:
 * - ANSI CSI (`\x1b[…m`, `\x1b[K`, etc.) and OSC sequences.
 * - GitLab section markers (`section_start:<ts>:<name>[…]` / `section_end:…`).
 * - GitHub Actions log-line markers (`##[group]`/`##[endgroup]`/`##[error]`/
 *   `##[warning]`/`##[notice]`/`##[debug]`/`##[command]` line-prefixes;
 *   prefix is removed, message kept) and the composite-action
 *   `##[start-action …]` / `##[end-action …]` lines.
 * - GitHub Actions workflow-command lines (`::group::…`, `::error file=…::msg`,
 *   `::set-output…`, `::add-mask…`, …). These are runner directives, not log
 *   output: the whole line goes.
 * - Per-line ISO-8601 streaming timestamp prefixes used by both GitLab's
 *   streamed `/jobs/:id/trace` format (`<iso> <stream-tag> …`, where the
 *   stream tag is a short digit-led code like `00O` that may be glued to a
 *   following ANSI sequence with no separating space; a continuation tag
 *   like `00O+` is glued directly to the line's text) and GitHub Actions'
 *   raw step logs (`<iso> …` — no stream tag).
 * - `\r` overwrite segments — keep only what follows the last `\r` on a line
 *   (terminal carriage-return semantics).
 * - Runs of blank lines collapsed to a single blank line.
 *
 * It also replaces credentials the runner prints (`token=…` on artifact
 * uploads, JWTs, GitHub/GitLab token strings) with `[redacted]`.
 *
 * `splitCiLog` additionally reads the provider's step structure before it is
 * stripped and returns the failed step on its own. `excerptCiLog` picks the
 * part of a log that goes into a notice.
 */

const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const GITLAB_SECTION_RE = /(?:section_start|section_end):\d+:[\w.-]+(?:\[[^\]]*\])?/g;
// GH Actions line-prefix marker, e.g. `##[group]Run echo hi`. Strip prefix, keep message.
const GH_ACTIONS_LINE_PREFIX_RE = /^##\[(?:group|endgroup|error|warning|notice|debug|command)\]/;
// GH Actions composite-action bookkeeping, e.g. `##[end-action id=…;outcome=success]`.
const GH_ACTIONS_ACTION_MARKER_RE = /^##\[(?:start|end)-action[\s\]]/;
// GH Actions workflow-command line, e.g. `::error file=foo,line=1::oops`. Drop whole line.
const GH_ACTIONS_WORKFLOW_CMD_RE =
  /^::(?:group|endgroup|error|warning|notice|debug|set-output|save-state|add-mask|stop-commands|set-env|add-path|echo)(?:\s.*|::.*)?$/;
// Per-line streaming timestamp prefix. Matches:
// - GitLab: `2026-05-29T07:49:41.986716Z 00O ` (ISO + structured stream tag
//   followed by space or ESC; the stream tag may be glued directly to a
//   subsequent ANSI escape, hence the `\x1b` lookahead and zero-or-more `\s*`).
//   A continuation tag ends in `+` and is glued to the text that follows
//   (`00O+Cleaning up project directory`); only the tag is consumed.
// - GH Actions: `2024-01-15T12:34:56.7890123Z ` (ISO + space, no stream tag).
// The stream-tag clause requires ≥2 digits followed by an uppercase letter so
// it can't be confused with digit-led content tokens like `1 passing`,
// `42 tests`, or `200 OK from server` on GH Actions lines.
const STREAM_TS_PREFIX_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z\s+(?:\d{2,}[A-Z]\w*(?:\+|(?=\s|\x1b)\s*))?/;

// Credentials a runner prints into the job log.
const TOKEN_PARAM_RE = /\b(token=)[^\s&"'`]+/gi;
const JWT_RE = /\beyJ[\w-]{2,}(?:\.[\w-]*){0,2}/g;
// Keep the token prefixes aligned with runtime/src/provider/logs.rs.
const PROVIDER_TOKEN_RE =
  /\b(?:whsec_[A-Za-z0-9+/_-]+=*|_gitlab_session=[^\s;"'\x60]+|(?:ghp_|gho_|ghs_|ghu_|ghr_|github_pat_|glpat-|gloas-|glsoat-|gldt-|glrt-|glrtr-|glcbt-|glptt-|glft-|glimt-|glagent-|glwt-|glffct-)[\w-]+)/g;
const BASIC_AUTH_ARG_RE =
  /(^|[ \t])(--user(?:[ \t]+|=)|-u[ \t]+)(?:"[^":\r\n]+:[^"\r\n]+"|'[^':\r\n]+:[^'\r\n]+'|[^\s:"'\x60]+:[^\s"'\x60]+)/gm;

export function redactProviderTokens(value: string): string {
  return value
    .replace(BASIC_AUTH_ARG_RE, "$1$2[redacted]")
    .replace(PROVIDER_TOKEN_RE, "[redacted]");
}

function redact(line: string): string {
  return redactProviderTokens(
    line.replace(TOKEN_PARAM_RE, "$1[redacted]").replace(JWT_RE, "[redacted]"),
  );
}

/** One raw log line: `source` keeps markers and ANSI, `text` is the cleaned line or null when it is dropped. */
interface LogLine {
  source: string;
  text: string | null;
}

function readLogLines(raw: string): LogLine[] {
  const out: LogLine[] = [];
  for (const rawLine of raw.split("\n")) {
    // CRLF line endings (common in GitLab traces and GitHub Actions logs) are
    // not a terminal overwrite.
    const noCrlf = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    // Markers are read before the `\r` overwrite: GitLab writes
    // `section_start:<ts>:<name>\r\x1b[0K<header>` on one line.
    const source = noCrlf.replace(STREAM_TS_PREFIX_RE, "");

    // Carriage-return overwrite: keep only what follows the LAST `\r`.
    const lastCr = noCrlf.lastIndexOf("\r");
    let line = lastCr >= 0 ? noCrlf.slice(lastCr + 1) : noCrlf;
    // A line with content before stripping that ends up empty was only a
    // marker / ANSI / timestamp and is dropped rather than kept as a blank.
    const startedNonEmpty = line.trim() !== "";
    // The timestamp goes before ANSI: the stream tag may be glued to an escape.
    line = line.replace(STREAM_TS_PREFIX_RE, "");
    line = line.replace(ANSI_CSI_RE, "").replace(ANSI_OSC_RE, "");
    line = line.replace(GITLAB_SECTION_RE, "");
    if (GH_ACTIONS_WORKFLOW_CMD_RE.test(line) || GH_ACTIONS_ACTION_MARKER_RE.test(line)) {
      out.push({ source, text: null });
      continue;
    }
    line = redact(line.replace(GH_ACTIONS_LINE_PREFIX_RE, "").trimEnd());
    out.push({ source, text: line === "" && startedNonEmpty ? null : line });
  }
  return out;
}

/** Joins kept lines, collapsing blank runs and trimming leading/trailing blank lines. */
function joinLogLines(lines: readonly LogLine[]): string {
  const collapsed: string[] = [];
  let lastBlank = false;
  for (const { text } of lines) {
    if (text === null) continue;
    const isBlank = text === "";
    if (isBlank && lastBlank) continue;
    collapsed.push(text);
    lastBlank = isBlank;
  }
  return collapsed.join("\n").replace(/^\n+|\n+$/g, "");
}

/** The whole cleaned log, or "" if it is empty. */
export function sanitizeCiLogText(raw: string): string {
  if (raw === "") return "";
  return joinLogLines(readLogLines(raw));
}

/** The step of a CI job that failed, cut out of the job log. */
export interface CiFailedStep {
  /** The command that failed, when the log names exactly one. */
  command: string | null;
  /** Sanitized log of the failed step (several steps when attribution is uncertain). */
  logText: string;
}

export interface SplitCiLog {
  /** The whole sanitized log. */
  logText: string;
  /** The failed step, or null when the log has no recognizable step structure. */
  failedStep: CiFailedStep | null;
}

const GITLAB_SCRIPT_SECTION_RE =
  /^(?:\x1b\[0K)*section_(start|end):\d+:(step_script|build_script)\b/;
// Runner sections that follow the script. One of them ends a script section
// that never closed (a runner killed mid-script).
const GITLAB_RUNNER_AFTER_SECTION_RE =
  /^(?:\x1b\[0K)*section_start:\d+:(?:after_script|upload_artifacts_on_(?:success|failure)|archive_cache(?:_on_failure)?|cleanup_file_variables)\b/;
// The runner echoes each script command in bold green; tools that print their
// own `$ …` lines (pnpm does) are not colored this way.
const GITLAB_COMMAND_ECHO_RE = /^(?:\x1b\[0K)*\x1b\[32;1m\$ /;
const GH_STEP_HEADER_RE = /^##\[group\]Run (.*)$/;
const GH_ERROR_PREFIX = "##[error]";
const GH_EXIT_CODE_RE = /^##\[error\]Process completed with exit code \d+\.?$/;
const GH_ENDGROUP_PREFIX = "##[endgroup]";
const GH_SHELL_LINE_PREFIX = "shell: ";
// Lines that end a step block: the runner preparing the next action, a
// composite action boundary, or the job epilogue.
const GH_STEP_END_RE = /^(?:Post job cleanup\.|Prepare all required actions)$/;

function plain(source: string): string {
  return source.replace(ANSI_CSI_RE, "").replace(ANSI_OSC_RE, "").trim();
}

function gitLabFailedStep(lines: readonly LogLine[]): CiFailedStep | null {
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const source = lines[i]?.source ?? "";
    if (start !== -1 && end === lines.length && GITLAB_RUNNER_AFTER_SECTION_RE.test(source)) {
      end = i;
      continue;
    }
    const match = GITLAB_SCRIPT_SECTION_RE.exec(source);
    if (!match) continue;
    if (match[1] === "start") {
      start = i;
      end = lines.length;
    } else if (start !== -1) {
      end = i;
    }
  }
  if (start === -1) return null;
  const commands: { index: number; text: string }[] = [];
  for (let i = start + 1; i < end; i++) {
    const source = lines[i]?.source ?? "";
    if (GITLAB_COMMAND_ECHO_RE.test(source)) {
      commands.push({ index: i, text: redact(plain(source)).replace(/^\$ /, "") });
    }
  }
  const failing = commands.at(-1);
  if (!failing) {
    return { command: null, logText: joinLogLines(lines.slice(start + 1, end)) };
  }
  // A script's earlier `cd` sets the directory the failing command ran in.
  const cds = commands
    .slice(0, -1)
    .filter((c) => /^cd(?:\s|$)/.test(c.text))
    .map((c) => c.text);
  return {
    command: [...cds, failing.text].join(" && "),
    logText: joinLogLines(lines.slice(failing.index, end)),
  };
}

interface GitHubStep {
  title: string;
  /** `run:` script lines, or null for an action step. */
  script: string[] | null;
  lines: LogLine[];
  failed: boolean;
}

function gitHubFailedStep(lines: readonly LogLine[]): CiFailedStep | null {
  const steps: GitHubStep[] = [];
  let current: GitHubStep | null = null;
  for (const line of lines) {
    const header = GH_STEP_HEADER_RE.exec(line.source);
    if (header) {
      current = { title: redact(plain(header[1] ?? "")), script: null, lines: [], failed: false };
      steps.push(current);
      continue;
    }
    if (!current) continue;
    if (
      GH_ACTIONS_ACTION_MARKER_RE.test(line.source) ||
      (line.text !== null && GH_STEP_END_RE.test(line.text))
    ) {
      current = null;
      continue;
    }
    if (line.source.startsWith(GH_ERROR_PREFIX)) current.failed = true;
    // The runner's own exit-code line says nothing the notice doesn't.
    if (!GH_EXIT_CODE_RE.test(line.source)) current.lines.push(line);
  }
  const failed = steps.filter((step) => step.failed);
  if (failed.length === 0) return null;
  for (const step of failed) step.script = gitHubStepScript(step);
  const only = failed.length === 1 ? failed[0] : undefined;
  if (only) {
    return {
      command: only.script ? only.script.join("\n") : null,
      logText: joinLogLines(only.lines),
    };
  }
  // A continue-on-error step and the step that failed the job both carry an
  // error, and the log alone can't tell them apart: keep every one.
  return {
    command: null,
    logText: failed.map((step) => `▶ ${step.title}\n${joinLogLines(step.lines)}`).join("\n\n"),
  };
}

/**
 * The script a `run:` step's group echoes: every line up to `shell:`. An
 * action step's group lists `with:` inputs and has no `shell:` line.
 */
function gitHubStepScript(step: GitHubStep): string[] | null {
  const script: string[] = [];
  for (const line of step.lines) {
    if (line.source.startsWith(GH_ENDGROUP_PREFIX)) return null;
    const text = line.text ?? "";
    if (text.startsWith(GH_SHELL_LINE_PREFIX)) return script.length > 0 ? script : null;
    script.push(text);
  }
  return null;
}

/**
 * The whole sanitized log plus the failed step. GitLab: from the runner's echo
 * of the last command in the `step_script` section to that section's end.
 * GitHub: every `Run …` step block that holds an `##[error]` line. Runner
 * prologue and epilogue sit outside both.
 */
export function splitCiLog(raw: string): SplitCiLog {
  if (raw === "") return { logText: "", failedStep: null };
  const lines = readLogLines(raw);
  const logText = joinLogLines(lines);
  const failedStep = gitLabFailedStep(lines) ?? gitHubFailedStep(lines);
  return {
    logText,
    failedStep: failedStep && failedStep.logText !== "" ? failedStep : null,
  };
}

// ---------------------------------------------------------------------------
// Excerpt
// ---------------------------------------------------------------------------

/** Bounds of the log excerpt a CI failure notice carries inline. */
export const CI_LOG_EXCERPT_MAX_LINES = 300;
export const CI_LOG_EXCERPT_MAX_CHARS = 16 * 1024;
const CI_LOG_EXCERPT_LINE_MAX_CHARS = 1000;
/** Room kept for the omission line between the head and tail halves. */
const OMISSION_LINE_RESERVE = 100;
/** Consecutive lines with one template collapse from this many on. */
const COLLAPSE_MIN_RUN = 3;
/** Most non-signal lines between two signal lines of one cluster. */
const CLUSTER_MAX_GAP = 15;
/** Lines kept around each cluster. */
const CLUSTER_CONTEXT = 3;
/** Gaps this short between kept ranges are shown instead of omitted. */
const OMISSION_MIN_GAP = 3;
/** Trailing lines every excerpt keeps. */
const TAIL_KEEP = 10;
/** A line family needs this many lines, and this share of all lines, to count as chatter. */
const CHATTER_MIN_LINES = 20;
const CHATTER_MIN_SHARE = 0.2;
/** …and a failure-line density below this fraction of the other lines' density. */
const CHATTER_MAX_DENSITY_RATIO = 0.1;

function omissionLine(count: number): string {
  return `… ${String(count)} lines omitted, see the full log …`;
}

function clipLine(line: string): string {
  return line.length > CI_LOG_EXCERPT_LINE_MAX_CHARS
    ? `${line.slice(0, CI_LOG_EXCERPT_LINE_MAX_CHARS - 1)}…`
    : line;
}

// --- Artifact hints -------------------------------------------------------

// A path into a runner's artifact output or temp dir. The agent can't open it.
const RUNNER_LOCAL_PATH_RE =
  /^(?:\S*\/)?(?:test-results|playwright-report|blob-report)\/\S*$|^\/tmp\/\S+$/;
// `Label: <path>` or a bare `<path>`.
const PATH_ONLY_LINE_RE = /^\s*(?:[^:]{1,60}:\s+)?(\S+)\s*$/;
const USAGE_LINE_RE = /^\s*Usage:\s*$/;
const SHOW_ARTIFACT_RE = /\bplaywright\s+show-(?:trace|report)\s+\S/;
const ATTACHMENT_HEADER_RE = /^\s*attachment #\d+: .*─/;
const RULE_LINE_RE = /^\s*─{3,}\s*$/;
const JUNIT_ATTACHMENT_RE = /^\s*\[\[ATTACHMENT\|[^\]]*\]\]\s*$/;
// A reporter naming the file it wrote, e.g. Vitest's `JUNIT report written to <path>`.
const REPORT_WRITTEN_RE = /^\s*\w+ report written to \S+\s*$/i;

function isArtifactHint(line: string): boolean {
  if (
    USAGE_LINE_RE.test(line) ||
    SHOW_ARTIFACT_RE.test(line) ||
    JUNIT_ATTACHMENT_RE.test(line) ||
    REPORT_WRITTEN_RE.test(line)
  ) {
    return true;
  }
  const path = PATH_ONLY_LINE_RE.exec(line)?.[1];
  return path !== undefined && RUNNER_LOCAL_PATH_RE.test(path);
}

/**
 * Drops lines that only point at runner-local artifacts: path-only lines under
 * `test-results/`, `playwright-report/`, `blob-report/` or `/tmp/`, artifact
 * viewer commands, JUnit attachment tags, reporter `report written to` lines,
 * and Playwright attachment blocks
 * left empty by that. A text attachment with a body keeps it. Source
 * references (`file.ts:12:5`) stay.
 */
export function stripArtifactHints(lines: readonly string[]): string[] {
  const out: string[] = [];
  let blockStart = -1;
  for (const line of lines) {
    if (blockStart === -1 && ATTACHMENT_HEADER_RE.test(line)) {
      blockStart = out.length;
      out.push(line);
      continue;
    }
    if (blockStart !== -1 && RULE_LINE_RE.test(line)) {
      const body = out.slice(blockStart + 1).filter((l) => l.trim() !== "");
      if (body.length === 0) out.length = blockStart;
      else out.push(line);
      blockStart = -1;
      continue;
    }
    if (isArtifactHint(line)) continue;
    out.push(line);
  }
  return out;
}

/**
 * A failed test's message from a CI test report: sanitized like a log, with
 * artifact hints dropped. Over `maxChars` it keeps its head (the assertion of
 * a JS runner) and its tail (the raised error closing a traceback).
 */
export function sanitizeTestMessage(text: string, maxChars: number): string {
  const cleaned = stripArtifactHints(sanitizeCiLogText(text).split("\n")).join("\n").trim();
  if (cleaned.length <= maxChars) return cleaned;
  const half = Math.floor((maxChars - 3) / 2);
  return `${cleaned.slice(0, half)}\n…\n${cleaned.slice(cleaned.length - half)}`;
}

// --- Signal ---------------------------------------------------------------

// A failure keyword standing on its own. Left: not glued to an identifier,
// package or path (`request-error`, `@x/error`, `on_failure`). Right: not
// continuing into one (`error.ts`, `errorhandling`, `error-code`).
const FAILURE_KEYWORD_RE =
  /(?<![\w@./-])(errors?|fail(?:s|ed|ure|ures|ing)?|panic(?:ked)?|exceptions?|traceback|assert(?:ion)?|fatal|timeout|timed out|not ok)(?![\w/-]|\.\w)/gi;
// A keyword with a zero count is a passing summary: `0 failed`, `no errors`.
const ZERO_COUNT_RE = /(?:\b0|\bno)\s+$/i;
// A raised error class: `TypeError: …`, `AssertionError: …`, `[cause]: Error: …`,
// `NullPointerException (…)`. A test named `TestShouldIgnoreDockerError/nil`
// is not one.
const ERROR_CLASS_RE = /(?<![\w/.-])[A-Z]\w*(?:Error|Exception)(?=:\s|\s*\(|\s*$)/;
// pytest assertion lines and failure glyphs at line start.
const STRONG_LINE_RE = /^(?:E\s{2,}\S|\s*[✘✗✖×❌]\s)/;
// Stack frames, code frames, file references, expectation diffs.
const WEAK_LINE_RES = [
  /^\s*at\s+\S/,
  /\bFile "[^"]+", line \d+/,
  /[\w./-]+\.[A-Za-z]\w{0,5}:\d+(?::\d+)?\b/,
  /^\s*(?:Expected|Received|expected|got)\b/,
  /^\s*>?\s*\d+\s*\|/,
  /^\s*[+-]\s/,
];

function hasFailureKeyword(line: string): boolean {
  for (const match of line.matchAll(FAILURE_KEYWORD_RE)) {
    if (!ZERO_COUNT_RE.test(line.slice(0, match.index))) return true;
  }
  return false;
}

// A passing or skipped test line: `✓ classifies errors`, pytest `SKIPPED [1] x.py:48: …`, `PASS src/x.test.ts`, go's `ok  pkg`,
// splitic's `pass 0.01s pkg TestShouldIgnoreDockerError`, libtest's `test x ... ok`.
const PASS_LINE_RE =
  /^\s*(?:[✓✔√↓]\s|(?:pass(?:ed)?|ok|skip(?:ped)?|xfail|xpass)\s)|\s\.\.\.\s(?:ok|ignored)\s*$/i;
// A structured log line whose level is below error: its keywords are a
// message about something handled, not the failure.
const NON_ERROR_LEVEL_RE = /(?:^|[\s\]|:])(?:TRACE|DEBUG|INFO|NOTICE|WARN|WARNING)(?=[\s:\]|])/;

/** 2: a failure line. 1: failure context (stack frame, diff, file ref). 0: neither. */
function signalScore(line: string): number {
  if (PASS_LINE_RE.test(line)) return 0;
  const failure = STRONG_LINE_RE.test(line) || hasFailureKeyword(line) || ERROR_CLASS_RE.test(line);
  if (failure && !NON_ERROR_LEVEL_RE.test(line)) return 2;
  return WEAK_LINE_RES.some((re) => re.test(line)) ? 1 : 0;
}

// --- Templates and chatter ------------------------------------------------

const TEMPLATE_RULES: [RegExp, string][] = [
  [/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?Z?/g, "<ts>"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>"],
  [/\b0x[0-9a-f]+\b|\b(?=[0-9a-f]*\d)[0-9a-f]{7,}\b/gi, "<hex>"],
  [/\d+/g, "#"],
  [/[^\w\s]{3,}/g, "~"],
  [/\s+/g, " "],
];

/** A line with variable parts (times, ids, numbers, punctuation runs) replaced. */
function lineTemplate(line: string): string {
  let out = line;
  for (const [re, placeholder] of TEMPLATE_RULES) out = out.replace(re, placeholder);
  return out.trim();
}

const FAMILY_RE = /^\s*\[([^\]\n]{1,60})\]/;
const LEADING_TAGS_RE = /^\s*(?:\[[^\]\n]{1,60}\]\s*)+/;

/**
 * A line that carries no letters or digits past its leading tags: progress
 * bars, key-generation dots, rule lines. Short ones (a code frame's `|  ^`)
 * stay.
 */
function isPunctuationOnly(line: string): boolean {
  const body = line.replace(LEADING_TAGS_RE, "").replace(/\s+/g, "");
  return body.length >= 4 && !/[\p{L}\p{N}]/u.test(body);
}

/** A line's family is its leading bracket tag, numbers normalized: `[WebServer]`, `[+#ms]`. */
function lineFamily(line: string): string | null {
  const tag = FAMILY_RE.exec(line)?.[1];
  return tag === undefined ? null : tag.replace(/\d+/g, "#");
}

interface Item {
  text: string;
  score: number;
}

/**
 * Drops chatter: a family of lines that is a large share of the log but far
 * sparser in failure lines than the rest (`[WebServer]` request spans around a
 * Playwright failure). A prefix that every line carries leaves no other lines
 * to compare with, so it is never chatter. Failure lines of a chatter family
 * stay.
 */
function dropChatter(items: readonly Item[]): Item[] {
  const sizes = new Map<string, { lines: number; strong: number }>();
  let strongTotal = 0;
  for (const item of items) {
    if (item.score === 2) strongTotal++;
    const family = lineFamily(item.text);
    if (family === null) continue;
    const entry = sizes.get(family) ?? { lines: 0, strong: 0 };
    entry.lines++;
    if (item.score === 2) entry.strong++;
    sizes.set(family, entry);
  }
  const chatter = new Set<string>();
  for (const [family, { lines, strong }] of sizes) {
    const otherLines = items.length - lines;
    const otherStrong = strongTotal - strong;
    if (lines < CHATTER_MIN_LINES || lines < items.length * CHATTER_MIN_SHARE) continue;
    if (otherLines === 0 || otherStrong === 0) continue;
    if (strong / lines < (otherStrong / otherLines) * CHATTER_MAX_DENSITY_RATIO)
      chatter.add(family);
  }
  if (chatter.size === 0) return [...items];
  return items.filter((item) => {
    const family = lineFamily(item.text);
    return item.score === 2 || family === null || !chatter.has(family);
  });
}

/** Runs of lines with one template become the first line plus a count line. */
function collapseRepeats(items: readonly Item[]): Item[] {
  const out: Item[] = [];
  let i = 0;
  while (i < items.length) {
    const first = items[i];
    if (!first) break;
    const template = lineTemplate(first.text);
    let j = i + 1;
    while (j < items.length && lineTemplate(items[j]?.text ?? "") === template) j++;
    const run = j - i;
    if (run >= COLLAPSE_MIN_RUN && template !== "") {
      out.push(first, { text: `… ${String(run - 1)}× similar lines`, score: 0 });
    } else {
      for (let k = i; k < j; k++) {
        const item = items[k];
        if (item) out.push(item);
      }
    }
    i = j;
  }
  return out;
}

// --- Budget ---------------------------------------------------------------

/** Line and character bounds of one inline excerpt. */
export interface CiLogExcerptBudget {
  maxLines: number;
  maxChars: number;
}

/** Leading lines of `lines` within both bounds (newlines count toward chars). */
function headWithin(lines: readonly string[], maxLines: number, maxChars: number): string[] {
  const out: string[] = [];
  let chars = 0;
  for (const line of lines) {
    const cost = line.length + (out.length > 0 ? 1 : 0);
    if (out.length >= maxLines || chars + cost > maxChars) break;
    out.push(line);
    chars += cost;
  }
  return out;
}

/** Trailing lines of `lines` within both bounds (newlines count toward chars). */
function tailWithin(lines: readonly string[], maxLines: number, maxChars: number): string[] {
  return headWithin([...lines].reverse(), maxLines, maxChars).reverse();
}

function fits(lines: readonly string[], { maxLines, maxChars }: CiLogExcerptBudget): boolean {
  if (lines.length > maxLines) return false;
  let chars = Math.max(0, lines.length - 1);
  for (const line of lines) chars += line.length;
  return chars <= maxChars;
}

/** Head and tail halves of `lines` around an omission line. */
function headAndTail(lines: readonly string[], budget: CiLogExcerptBudget): string[] {
  const halfLines = Math.floor((budget.maxLines - 1) / 2);
  const halfChars = Math.floor((budget.maxChars - OMISSION_LINE_RESERVE) / 2);
  const head = headWithin(lines, halfLines, halfChars);
  const tail = tailWithin(lines.slice(head.length), halfLines, halfChars);
  const omitted = lines.length - head.length - tail.length;
  return [...head, omissionLine(omitted), ...tail];
}

type Range = [number, number];

/** Kept index ranges rendered in order, with an omission line for every gap between them. */
function render(items: readonly Item[], ranges: readonly Range[]): string[] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: Range[] = [];
  for (const [start, end] of sorted) {
    const last = merged.at(-1);
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  const out: string[] = [];
  merged.forEach(([start, end], index) => {
    const previous = merged[index - 1];
    if (previous) {
      const gap = start - previous[1] - 1;
      if (gap > OMISSION_MIN_GAP) out.push(omissionLine(gap));
      else for (let i = previous[1] + 1; i < start; i++) out.push(items[i]?.text ?? "");
    }
    for (let i = start; i <= end; i++) out.push(items[i]?.text ?? "");
  });
  return out;
}

/**
 * Index ranges of failure clusters. Failure lines no more than
 * `CLUSTER_MAX_GAP` apart form a cluster's core. The core then grows over
 * context lines (stack frames, diffs) that follow each other with gaps of at
 * most `CLUSTER_CONTEXT` lines, so a context line alone never starts or joins
 * a cluster.
 */
function failureClusters(items: readonly Item[]): Range[] {
  const cores: Range[] = [];
  items.forEach((item, index) => {
    if (item.score !== 2) return;
    const current = cores.at(-1);
    if (current && index - current[1] - 1 <= CLUSTER_MAX_GAP) current[1] = index;
    else cores.push([index, index]);
  });
  const isContext = (index: number) => (items[index]?.score ?? 0) > 0;
  return cores.map(([start, end]) => {
    let from = start;
    let to = end;
    for (let i = from - 1; i >= 0 && from - i - 1 <= CLUSTER_CONTEXT; i--) {
      if (isContext(i)) from = i;
    }
    for (let i = to + 1; i < items.length && i - to - 1 <= CLUSTER_CONTEXT; i++) {
      if (isContext(i)) to = i;
    }
    return [from, to];
  });
}

// A workspace runner's per-line tag: `@scope/pkg test:unit: `,
// `packages/web test: `, `web:test: `. The package part holds `/`, `@` or `:`,
// so `Error: ` is never a tag.
const LINE_TAG_RE = /^(\S*[/@:]\S*(?: \S+)?: )/;
/** Share of lines that must carry one tag for it to be stripped. */
const SHARED_PREFIX_MIN_SHARE = 0.5;

/**
 * Strips a tag that most lines carry (pnpm, bun and turbo prefix each line of
 * a workspace script with the package and script name). Failure lines are
 * scored on the text after it, and the excerpt is shorter.
 */
function stripSharedPrefix(lines: readonly string[]): { prefix: string | null; lines: string[] } {
  const counts = new Map<string, number>();
  for (const line of lines) {
    const tag = LINE_TAG_RE.exec(line)?.[1];
    if (tag !== undefined) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  let prefix: string | null = null;
  for (const [tag, count] of counts) {
    if (count >= CHATTER_MIN_LINES && count >= lines.length * SHARED_PREFIX_MIN_SHARE) prefix = tag;
  }
  if (prefix === null) return { prefix, lines: [...lines] };
  const bare = prefix.trimEnd();
  const tag = prefix;
  return {
    prefix,
    lines: lines.map((line) =>
      line.startsWith(tag) ? line.slice(tag.length) : line === bare ? "" : line,
    ),
  };
}

function sharedPrefixNote(prefix: string): string {
  return `(lines starting with "${prefix.trimEnd()}" are shown without it)`;
}

/**
 * The part of a sanitized CI log that a failure notice shows inline. It works
 * for any test runner or tool:
 *
 * 1. Artifact hints the agent can't open are dropped (`stripArtifactHints`).
 * 2. Punctuation-only lines and chatter families are dropped, and runs of lines that differ only in
 *    numbers, ids and times collapse into one line with a count.
 * 3. Lines are scored: failure keywords standing on their own, error class
 *    names, pytest `E` lines and failure glyphs are failure lines; stack
 *    frames, code frames, file references and expectation diffs are context.
 * 4. Failure clusters are taken from the last one backwards, with context,
 *    while they fit the budget. The last lines of the log always stay. Gaps
 *    become omission lines. A last cluster over budget keeps its head and
 *    tail halves. A log without failure lines keeps its bounded tail.
 */
export function excerptCiLog(
  log: string,
  budget: CiLogExcerptBudget = {
    maxLines: CI_LOG_EXCERPT_MAX_LINES,
    maxChars: CI_LOG_EXCERPT_MAX_CHARS,
  },
): string {
  if (log === "") return "";
  const { prefix, lines } = stripSharedPrefix(log.split("\n"));
  const scored = stripArtifactHints(lines.map(clipLine))
    .filter((text) => !isPunctuationOnly(text))
    .map((text) => ({ text, score: signalScore(text) }));
  const items = collapseRepeats(dropChatter(scored));
  if (prefix === null) return pickLines(items, budget).join("\n");
  const note = sharedPrefixNote(prefix);
  const rest = { maxLines: budget.maxLines - 1, maxChars: budget.maxChars - note.length - 1 };
  return [note, ...pickLines(items, rest)].join("\n");
}

/** Failure clusters from the last one backwards, plus the tail, within `budget`. */
function pickLines(items: readonly Item[], budget: CiLogExcerptBudget): string[] {
  const texts = items.map((item) => item.text);
  const clusters = failureClusters(items);
  const last = clusters.at(-1);
  if (!last) return tailWithin(texts, budget.maxLines, budget.maxChars);

  const n = items.length;
  const withContext = ([start, end]: Range): Range => [
    Math.max(0, start - CLUSTER_CONTEXT),
    Math.min(n - 1, end + CLUSTER_CONTEXT),
  ];
  const tail: Range = [Math.max(0, n - TAIL_KEEP), n - 1];
  let ranges: Range[] = [withContext(last), tail];
  const first = render(items, ranges);
  if (!fits(first, budget)) return headAndTail(first, budget);

  // Failure lines already shown, by template: an earlier cluster that only
  // repeats them adds nothing.
  const shown = new Set<string>();
  const remember = ([start, end]: Range) => {
    for (let i = start; i <= end; i++) {
      const item = items[i];
      if (item?.score === 2) shown.add(lineTemplate(item.text));
    }
  };
  ranges.forEach(remember);
  for (let i = clusters.length - 2; i >= 0; i--) {
    const cluster = clusters[i];
    if (!cluster) break;
    const range = withContext(cluster);
    const strong = items.slice(range[0], range[1] + 1).filter((item) => item.score === 2);
    if (strong.every((item) => shown.has(lineTemplate(item.text)))) continue;
    const next = [range, ...ranges];
    if (fits(render(items, next), budget)) {
      ranges = next;
      remember(range);
      continue;
    }
    // The first cluster that doesn't fit gets the largest head and tail that do.
    const partial = largestFittingEnds(items, range, ranges, budget);
    if (partial) ranges = [...partial, ...ranges];
    break;
  }
  return render(items, ranges);
}

/** `range` cut to its first and last `k` lines for the largest `k` that keeps the excerpt within `budget`. */
function largestFittingEnds(
  items: readonly Item[],
  [start, end]: Range,
  ranges: readonly Range[],
  budget: CiLogExcerptBudget,
): Range[] | null {
  const ends = (k: number): Range[] => [
    [start, start + k - 1],
    [end - k + 1, end],
  ];
  let lo = 0;
  let hi = Math.floor((end - start + 1) / 2);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(render(items, [...ends(mid), ...ranges]), budget)) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? ends(lo) : null;
}
