/**
 * Builds the CI log corpus in `tests/git/fixtures/ci-logs/` from
 * `sources.json`. Each fixture is a real failed job log, trimmed to whole
 * lines and redacted.
 *
 *   node scripts/fetch-ci-log-fixtures.mjs fetch [file...]
 *     Downloads every public log (or the named ones) and the GitLab test
 *     reports. An entry with recorded `keep` ranges gets exactly those lines.
 *     An entry without them gets ranges computed here, written back to
 *     sources.json. GitHub job logs need `GITHUB_TOKEN` (any read-only token).
 *
 *   node scripts/fetch-ci-log-fixtures.mjs trim <file> <raw-log>
 *     Computes ranges for a local raw log (our private logs), records them
 *     and writes the fixture.
 *
 * Trimming keeps these ranges whole and cuts only between them:
 *   - 500 lines before the entry's `firstFailure` match, and 150 after it;
 *   - 20 lines around every line containing one of the entry's `protect`
 *     strings (the strings the corpus test asserts on);
 *   - the last 400 lines;
 *   - runner structure lines: GitLab section markers and command echoes,
 *     GitHub step groups and errors.
 * A stretch between them is cut from its middle and keeps at least 600 lines,
 * so a distant failure never ends up in a plain tail. Cutting stops once the
 * file is under 300 KB. A file whose protected lines alone pass that is kept
 * over the cap and marked `overCap`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../tests/git/fixtures/ci-logs",
);
const MANIFEST = path.join(ROOT, "sources.json");

const TARGET_BYTES = 300 * 1024;
const BEFORE_FIRST_FAILURE = 500;
const AFTER_FIRST_FAILURE = 150;
const AROUND_PROTECTED = 20;
const LAST_LINES = 400;
const MIN_KEPT_PER_STRETCH = 600;

const STRUCTURE_RES = [
  /section_(?:start|end):\d+:/,
  /\x1b\[32;1m\$ /,
  /##\[(?:group\]Run |endgroup\]|error\])/,
  /Post job cleanup\./,
];

const REDACTIONS = [
  [/\b(token=)[^\s&"'`]+/gi, "$1[redacted]"],
  [/\beyJ[\w-]{2,}(?:\.[\w-]*){0,2}/g, "[redacted]"],
  [/\b(?:ghp_|gho_|ghs_|ghu_|github_pat_|glpat-)[\w-]+/g, "[redacted]"],
];

function redact(text) {
  let out = text;
  for (const [re, replacement] of REDACTIONS) out = out.replace(re, replacement);
  return out;
}

function readManifest() {
  return JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
}

function writeManifest(manifest) {
  fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** 1-based inclusive line ranges covering `lines` minus the cut stretches. */
function computeKeepRanges(lines, entry) {
  const n = lines.length;
  const bytes = lines.map((line) => Buffer.byteLength(line) + 1);
  const total = bytes.reduce((a, b) => a + b, 0);
  if (total <= TARGET_BYTES) return { keep: [[1, n]], overCap: false, bytes: total };

  const protectedLine = new Uint8Array(n);
  const mark = (from, to) => {
    for (let i = Math.max(0, from); i <= Math.min(n - 1, to); i++) protectedLine[i] = 1;
  };
  const first = entry.firstFailure
    ? lines.findIndex((line) => new RegExp(entry.firstFailure).test(line))
    : -1;
  if (entry.firstFailure && first === -1) throw new Error(`${entry.file}: firstFailure not found`);
  if (first !== -1) mark(first - BEFORE_FIRST_FAILURE, first + AFTER_FIRST_FAILURE);
  lines.forEach((line, i) => {
    if ((entry.protect ?? []).some((needle) => line.includes(needle))) {
      mark(i - AROUND_PROTECTED, i + AROUND_PROTECTED);
    }
    if (STRUCTURE_RES.some((re) => re.test(line))) mark(i, i);
  });
  mark(n - LAST_LINES, n - 1);
  for (const needle of entry.protect ?? []) {
    if (!lines.some((line) => line.includes(needle))) {
      throw new Error(`${entry.file}: protected string not found: ${needle}`);
    }
  }

  // Unprotected stretches, largest first, each cut from its middle.
  const stretches = [];
  for (let i = 0; i < n;) {
    if (protectedLine[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && !protectedLine[j]) j++;
    if (j - i > MIN_KEPT_PER_STRETCH) stretches.push([i, j - 1]);
    i = j;
  }
  stretches.sort((a, b) => b[1] - b[0] - (a[1] - a[0]));
  const cut = new Uint8Array(n);
  let size = total;
  for (const [start, end] of stretches) {
    if (size <= TARGET_BYTES) break;
    const keepHead = MIN_KEPT_PER_STRETCH / 2;
    let lo = start + Math.floor((end - start) / 2);
    let hi = lo - 1;
    // Grow the cut outward from the middle until the file fits or the
    // stretch is down to its minimum.
    while (size > TARGET_BYTES) {
      const canLo = lo - 1 >= start + keepHead;
      const canHi = hi + 1 <= end - keepHead;
      if (!canLo && !canHi) break;
      if (canHi && (hi - lo <= lo - start || !canLo)) {
        hi++;
        cut[hi] = 1;
        size -= bytes[hi];
      } else {
        lo--;
        cut[lo] = 1;
        size -= bytes[lo];
      }
    }
  }
  const keep = [];
  for (let i = 0; i < n;) {
    if (cut[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && !cut[j]) j++;
    keep.push([i + 1, j]);
    i = j;
  }
  return { keep, overCap: size > TARGET_BYTES, bytes: size };
}

function applyRanges(lines, keep) {
  return keep.flatMap(([from, to]) => lines.slice(from - 1, to));
}

function splitLines(raw) {
  const lines = raw.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function writeFixture(entry, raw, { recompute }) {
  const lines = splitLines(raw);
  if (recompute || !entry.keep) {
    const { keep, overCap, bytes } = computeKeepRanges(lines, entry);
    entry.lines = lines.length;
    entry.keep = keep;
    entry.bytes = bytes;
    if (overCap) entry.overCap = true;
    else delete entry.overCap;
  } else if (entry.lines !== lines.length) {
    console.warn(`${entry.file}: source has ${lines.length} lines, manifest says ${entry.lines}`);
  }
  const text = redact(`${applyRanges(lines, entry.keep).join("\n")}\n`);
  fs.writeFileSync(path.join(ROOT, entry.file), text);
  console.log(
    `${entry.file}: ${entry.keep.length} kept range(s), ${text.length} bytes${entry.overCap ? " (over cap)" : ""}`,
  );
}

async function download(url, provider) {
  const headers = {};
  if (provider === "github") {
    const token = process.env.GITHUB_TOKEN;
    if (!token) throw new Error("GITHUB_TOKEN is required for GitHub job logs");
    headers.authorization = `Bearer ${token}`;
  }
  const response = await fetch(url, { headers, redirect: "follow" });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.text();
}

/**
 * A GitLab `test_report`, trimmed to its failed and errored cases plus a few
 * passing ones per suite. Counts stay as reported.
 */
function trimTestReport(report, passingPerSuite) {
  return {
    ...report,
    test_suites: report.test_suites.map((suite) => {
      let passing = 0;
      const cases = suite.test_cases.filter((testCase) => {
        if (testCase.status === "failed" || testCase.status === "error") return true;
        if (testCase.status !== "success") return false;
        passing++;
        return passing <= passingPerSuite;
      });
      return { ...suite, test_cases: cases };
    }),
  };
}

async function fetchAll(only) {
  const manifest = readManifest();
  for (const entry of manifest.logs) {
    if (entry.private || (only.length > 0 && !only.includes(entry.file))) continue;
    writeFixture(entry, await download(entry.source, entry.provider), { recompute: false });
  }
  for (const entry of manifest.reports ?? []) {
    if (only.length > 0 && !only.includes(entry.file)) continue;
    let report = JSON.parse(await download(entry.source, "gitlab"));
    if (entry.passingPerSuite !== undefined) report = trimTestReport(report, entry.passingPerSuite);
    fs.writeFileSync(path.join(ROOT, entry.file), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`${entry.file}: written`);
  }
  writeManifest(manifest);
}

function trimLocal(file, rawPath) {
  const manifest = readManifest();
  const entry = manifest.logs.find((candidate) => candidate.file === file);
  if (!entry) throw new Error(`${file} is not in sources.json`);
  writeFixture(entry, fs.readFileSync(rawPath, "utf8"), { recompute: true });
  writeManifest(manifest);
}

const [command, ...args] = process.argv.slice(2);
if (command === "fetch") await fetchAll(args);
else if (command === "trim" && args.length === 2) trimLocal(args[0], args[1]);
else {
  console.error("usage: fetch-ci-log-fixtures.mjs fetch [file...] | trim <file> <raw-log>");
  process.exit(2);
}
