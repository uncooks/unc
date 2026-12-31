#!/usr/bin/env node
/**
 * The test map (app/test-map.json): per-file timings that split the CI test
 * lanes across shards, and a coverage map from source functions to the test
 * files that called them. CI refreshes both on a schedule; agents query the
 * coverage map with `pnpm test:affected`.
 *
 *   pnpm test:affected [<rev>... | --uncommitted] [--base-branch <branch>] [--lane <lane>] [--paths | --run [--full]] [--verbose] [--help]
 *       Every test file that called the functions a changeset touches, with
 *       the lane that runs each: vitest (`pnpm test`), postgres
 *       (`pnpm test:postgres-concurrency`) or e2e (`pnpm test:e2e`). Nothing
 *       is ranked or cut: changed test files come first, the rest shortest
 *       first by the lane's weights, and stderr gives each lane's selection as
 *       a share of its runtime. Over FULL_SUITE_SHARE, or when a touched
 *       function is one the map kept only a count for, the lane needs its
 *       full suite and --run refuses unless --full asks for it.
 *       Revisions read as git reads them: `abc` is that commit's own change,
 *       `A..B` and `A...B` are ranges, and several are merged. With none, the
 *       changeset is everything since the branch left --base-branch (default:
 *       the branch's upstream, which the runtime sets to the branch an agent's
 *       worktree was cut from; without one, the remote's default branch,
 *       origin/HEAD), uncommitted work included; --uncommitted narrows it to
 *       the working tree against HEAD. --lane keeps one lane; --run runs that
 *       lane's selection, and an empty selection runs nothing (a runner given
 *       no files would run its whole suite). --paths prints bare paths of one
 *       lane (vitest unless --lane says otherwise) for scripts, which must
 *       check for an empty list themselves. --help prints the usage.
 *       Comment-only lines touch nothing. A function the map has no record of
 *       (new, or never called by a test) reaches the tests of its file's
 *       recorded functions, or, in a file with none, those of its importers'
 *       recorded functions. A
 *       change to a module-level declaration (a schema, an enum) selects the
 *       callers of the same file's functions that read it, plus the test files
 *       that name it or an exported declaration of the same file built from it.
 *
 *   node scripts/test-map.mjs pick --lane <lane> --shard <i>/<n> --forks <k> [--vitest-list <json>]
 *       The files shard i of n runs, one per line. Candidates come on stdin, one
 *       per line, or from the JSON `vitest list --filesOnly --json=<file>` writes.
 *
 *   node scripts/test-map.mjs weights --lane <lane> --shards <n> --forks <k> [--include <regex>] <junit.xml>...
 *       Folds one pipeline's per-shard JUnit reports (one per shard) into the
 *       lane's weights; rewrites them only when that splits the lane at least
 *       --min-gain (default 10%) shorter.
 *
 *   node scripts/test-map.mjs coverage <lane>-coverage[-<shard>].json...
 *       Rebuilds the coverage map from the per-shard files that
 *       scripts/test-map-coverage.mjs (vitest lanes) and
 *       scripts/test-map-server-coverage.mjs (the behavior lane) write.
 *       Together they must cover every lane: a test file absent from all of
 *       them leaves the map. A test file recorded by two lanes keeps the union.
 *
 *   node scripts/test-map.mjs restrict --paths <file>
 *       Drops every test and source path not listed in <file> (app-relative,
 *       one per line). Keeps the map aligned with the files in the target tree.
 *
 * Weights are per-file seconds in the lane's own units; only their ratios
 * matter. Each shard's measurements are first scaled onto the stored weights
 * (the shard's measured total over the stored total of the same files), which
 * cancels the runner: a slow node reports every file slower by one factor.
 * Assignment is longest-first greedy over shards × forks bins, because a vitest
 * shard runs its files on k forks and finishes with its busiest one. Bin b
 * belongs to shard b mod n, so the n heaviest files land on n shards.
 *
 * Coverage is keyed by source file and the function keys of
 * scripts/test-map-scopes.mjs. Test files get append-only ids, so adding one rewrites only the lines
 * of the functions it calls. A function called by more than BROAD_SHARE of all
 * test files keeps only its count: selecting most of the suite says no more
 * than "run everything".
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { posix, relative } from "node:path";
import { parseArgs } from "node:util";
import {
  bindingReaders,
  codeLines,
  functionScopes,
  importSpecifiers,
  lineOffsets,
  moduleBindings,
  scopeChain,
} from "./test-map-scopes.mjs";

const MAP_PATH = new URL("../test-map.json", import.meta.url);
// Share of a new timing in the stored weight. One pipeline is one sample per
// file, and a single noisy run must not reshuffle the lane on its own.
const SMOOTHING = 0.3;
const BROAD_SHARE = 0.25;
// Where each lane's file names are rooted, relative to app/.
const LANE_ROOTS = { "test-app": "", "test-behavior": "e2e/", "test-app-e2e": "e2e/" };
// Coverage key of a file recorded whole (scripts/test-map-coverage.mjs).
const WHOLE_FILE = "*";
const CODE = /\.[cm]?[jt]sx?$/;
// What the coverage run records; must match CI's --coverage.include.
const COVERED_ROOT = "src/";
// Where the vitest and Playwright test files live, relative to app/.
const TESTS_ROOT = "tests/";
const E2E_ROOT = "e2e/";
// A test file a changeset can touch directly.
const TEST_FILE = /^(tests\/.*\.test\.tsx?|e2e\/.*\.spec\.ts)$/;
// The command that runs each lane's test files; `affected --lane` names them.
const RUN_LANES = {
  vitest: ["pnpm", "test"],
  postgres: ["pnpm", "test:postgres-concurrency"],
  e2e: ["pnpm", "test:e2e"],
};
const laneCommand = (lane) => RUN_LANES[lane].join(" ");

const AFFECTED_USAGE = `Usage: pnpm test:affected [<rev>... | --uncommitted] [options]

Lists every test file that exercises what a changeset touches, from the
coverage map in app/test-map.json: the changed test files, the callers of the
changed functions, the tests naming changed declarations, and for code the map
never recorded, the tests of the code around it. Nothing is ranked or cut.

Changeset:
  (none)                 everything since the branch left --base-branch, plus
                         uncommitted work
  <rev>                  that commit's own change; A..B and A...B are ranges;
                         several revisions are merged
  --uncommitted          only the working tree against HEAD
  --base-branch <ref>    where the default changeset starts (default: the
                         branch's upstream, @{upstream}; without one,
                         origin/HEAD)

Output:
  (default)              <lane> <test file>, one per line: changed test files
                         first, then shortest first
  --lane <lane>          only that lane: vitest, postgres or e2e
  --run                  run the selection of one lane (vitest unless --lane
                         says otherwise) with that lane's command. An empty
                         selection runs nothing. A selection that needs the
                         full suite (see below) is refused. Use this to run
                         tests
  --paths                bare paths of one lane (vitest unless --lane says
                         otherwise), for scripts. Not for pnpm test $(...): an
                         empty selection there runs the whole suite
  --full                 with --run: run the lane's whole suite
  -v, --verbose          also why each test was selected (changed, direct,
                         declaration, fallback) and what the map could not place
  -h, --help             this text

Lanes and the commands --run uses:
  vitest     pnpm test
  postgres   pnpm test:postgres-concurrency (needs UNC_TEST_POSTGRES_URL)
  e2e        pnpm test:e2e

Stderr gives each lane's selection as a share of its runtime. Over 50%, or
when the changeset touches a function so widely called that the map kept only
its count, the lane needs the full suite.

Examples:
  pnpm test:affected                       what this branch should run
  pnpm test:affected --run                 run this branch's vitest selection
  pnpm test:affected HEAD --lane postgres  the last commit's PostgreSQL specs
  pnpm test:affected --run --full          run the whole vitest suite
`;
// Why `affected` selected a test, strongest first; --verbose prints it.
const REASONS = ["changed", "direct", "declaration", "fallback"];
// A selection costing more than this share of its lane's runtime is the full
// suite in all but name, and `affected --run` says so instead of running it.
const FULL_SUITE_SHARE = 0.5;

/** The lane that runs a test file, by its path. */
function runLane(test) {
  if (test.startsWith(E2E_ROOT)) return "e2e";
  if (test.endsWith(".postgres.test.ts")) return "postgres";
  return "vitest";
}

function fail(message) {
  process.stderr.write(`test-map: ${message}\n`);
  process.exit(1);
}

function positiveInt(value, flag) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) fail(`${flag} must be a positive integer, got ${value}`);
  return n;
}

function readMap() {
  const map = JSON.parse(readFileSync(MAP_PATH, "utf8"));
  if (typeof map?.weights !== "object" || typeof map?.coverage !== "object") {
    fail("app/test-map.json must hold `weights` and `coverage`");
  }
  return map;
}

function writeMap(map) {
  writeFileSync(MAP_PATH, `${JSON.stringify(sortKeys(map), null, 2)}\n`);
}

function sortKeys(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [k, sortKeys(value[k])]),
  );
}

// ── Sharding ───────────────────────────────────────────────────────────────

function median(values) {
  if (values.length === 0) return 1;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Weight of every candidate; a file the weights have never seen gets the lane median. */
function weigh(files, laneWeights) {
  const fallback = median(Object.values(laneWeights));
  return new Map(files.map((f) => [f, laneWeights[f] ?? fallback]));
}

/** Longest-first greedy over shards × forks bins. Returns file → bin. */
function assign(files, weights, shards, forks) {
  const bins = new Array(shards * forks).fill(0);
  const order = [...files].sort((a, b) => weights.get(b) - weights.get(a) || (a < b ? -1 : 1));
  const placed = new Map();
  for (const file of order) {
    let best = 0;
    for (let b = 1; b < bins.length; b++) if (bins[b] < bins[best]) best = b;
    bins[best] += weights.get(file);
    placed.set(file, best);
  }
  return placed;
}

/** Per-shard cost of an assignment under the given weights: each shard's busiest fork. */
function shardCosts(placed, weights, shards, forks) {
  const bins = new Array(shards * forks).fill(0);
  for (const [file, bin] of placed) bins[bin] += weights.get(file);
  return Array.from({ length: shards }, (_, s) =>
    Math.max(...bins.filter((_, b) => b % shards === s)),
  );
}

function formatCosts(costs) {
  return costs.map((c) => c.toFixed(0)).join(" / ");
}

function readCandidates(vitestList) {
  const files = vitestList
    ? JSON.parse(readFileSync(vitestList, "utf8")).map(({ file }) => relative(process.cwd(), file))
    : readFileSync(0, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
  if (files.length === 0) fail("no candidate test files");
  if (new Set(files).size !== files.length) fail("candidate test files contain duplicates");
  return files;
}

function pick(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      lane: { type: "string" },
      shard: { type: "string" },
      forks: { type: "string" },
      "vitest-list": { type: "string" },
    },
  });
  if (!values.lane) fail("pick needs --lane");
  const match = /^(\d+)\/(\d+)$/.exec(values.shard ?? "");
  if (!match) fail(`--shard must be <index>/<total>, got ${values.shard}`);
  const index = positiveInt(match[1], "shard index");
  const shards = positiveInt(match[2], "shard total");
  if (index > shards) fail(`shard ${index} is past the total ${shards}`);
  const forks = positiveInt(values.forks, "--forks");

  const laneWeights = readMap().weights[values.lane];
  if (!laneWeights) fail(`app/test-map.json has no weights for lane ${values.lane}`);
  const files = readCandidates(values["vitest-list"]);

  // Both runners take these as filters, not exact paths: vitest keeps every file
  // whose path contains the argument. A file whose path sits inside another's
  // would drag that one into this shard as well, so it is refused here rather
  // than discovered as a test that ran twice.
  for (const file of files) {
    const lower = file.toLowerCase();
    const hits = files.filter((other) => other.toLowerCase().includes(lower));
    if (hits.length > 1) fail(`${file} also matches ${hits.filter((h) => h !== file).join(", ")}`);
  }

  const weights = weigh(files, laneWeights);
  const placed = assign(files, weights, shards, forks);
  const costs = shardCosts(placed, weights, shards, forks);
  const mine = files.filter((f) => placed.get(f) % shards === index - 1).sort();
  const unweighted = files.filter((f) => !(f in laneWeights));
  process.stderr.write(
    `test-map: ${values.lane} ${index}/${shards}: ${mine.length} of ${files.length} files; ` +
      `predicted shard costs ${formatCosts(costs)}` +
      (unweighted.length ? `; ${unweighted.length} unweighted at the median` : "") +
      "\n",
  );
  if (mine.length === 0) fail(`shard ${index}/${shards} got no files`);
  process.stdout.write(`${mine.join("\n")}\n`);
}

function decodeXml(text) {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

/** File → seconds from one shard's JUnit report. */
function readJunit(path, include, lane) {
  const times = new Map();
  const tenantProjects = new Set();
  for (const [, attrs] of readFileSync(path, "utf8").matchAll(/<testsuite\s([^>]*)>/g)) {
    const fields = Object.fromEntries(
      [...attrs.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, decodeXml(v)]),
    );
    if (fields.name === undefined || fields.time === undefined) {
      fail(`${path}: <testsuite> without name or time`);
    }
    if (include && !include.test(fields.name)) continue;
    const seconds = Number(fields.time);
    if (!Number.isFinite(seconds) || seconds < 0) fail(`${path}: bad time on ${fields.name}`);
    // The tenant modes run serially on separate servers. Playwright reports
    // both suites under the same file with their project names as hostnames.
    if (
      lane === "test-app-e2e" &&
      fields.name === "account-subdomains.spec.ts" &&
      ["account-subdomains", "account-subdomains-rollback"].includes(fields.hostname) &&
      !tenantProjects.has(fields.hostname) &&
      (!times.has(fields.name) || tenantProjects.size > 0)
    ) {
      tenantProjects.add(fields.hostname);
      times.set(fields.name, (times.get(fields.name) ?? 0) + seconds);
    } else {
      if (times.has(fields.name)) fail(`${path}: ${fields.name} reported twice`);
      times.set(fields.name, seconds);
    }
  }
  if (times.size === 0) fail(`${path}: no matching <testsuite> entries`);
  return times;
}

function weightsCommand(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      lane: { type: "string" },
      shards: { type: "string" },
      forks: { type: "string" },
      include: { type: "string" },
      "min-gain": { type: "string", default: "0.1" },
    },
  });
  if (!values.lane) fail("weights needs --lane");
  const shards = positiveInt(values.shards, "--shards");
  const forks = positiveInt(values.forks, "--forks");
  const minGain = Number(values["min-gain"]);
  if (!(minGain >= 0)) fail(`--min-gain must be a non-negative number, got ${values["min-gain"]}`);
  if (positionals.length !== shards) {
    fail(`expected one JUnit report per shard (${shards}), got ${positionals.length}`);
  }
  const include = values.include ? new RegExp(values.include) : undefined;

  const map = readMap();
  const old = map.weights[values.lane] ?? {};
  const measured = new Map();
  for (const path of positionals) {
    const times = readJunit(path, include, values.lane);
    let measuredKnown = 0;
    let storedKnown = 0;
    for (const [file, seconds] of times) {
      if (file in old) {
        measuredKnown += seconds;
        storedKnown += old[file];
      }
    }
    const factor = measuredKnown > 0 && storedKnown > 0 ? measuredKnown / storedKnown : 1;
    for (const [file, seconds] of times) {
      if (measured.has(file)) fail(`${file} ran on more than one shard`);
      measured.set(file, seconds / factor);
    }
  }

  // The reports name every file the lane ran, so they are the candidate set:
  // a file absent from all of them was deleted or renamed and its weight goes.
  const files = [...measured.keys()].sort();
  const next = {};
  for (const file of files) {
    const sample = measured.get(file);
    const value = file in old ? old[file] * (1 - SMOOTHING) + sample * SMOOTHING : sample;
    next[file] = Math.round(value * 10) / 10;
  }

  const nextWeights = weigh(files, next);
  const current = shardCosts(
    assign(files, weigh(files, old), shards, forks),
    nextWeights,
    shards,
    forks,
  );
  const proposed = shardCosts(
    assign(files, nextWeights, shards, forks),
    nextWeights,
    shards,
    forks,
  );
  const currentMax = Math.max(...current);
  const proposedMax = Math.max(...proposed);
  const gain = currentMax > 0 ? (currentMax - proposedMax) / currentMax : 0;
  process.stderr.write(
    `test-map: ${values.lane}: stored split ${formatCosts(current)}, ` +
      `reweighted split ${formatCosts(proposed)} (${(gain * 100).toFixed(1)}% shorter)\n`,
  );

  if (values.lane in map.weights && gain < minGain) {
    process.stderr.write(
      `test-map: ${values.lane}: under the ${minGain * 100}% bar, weights kept\n`,
    );
    return;
  }
  map.weights[values.lane] = next;
  writeMap(map);
  process.stderr.write(`test-map: ${values.lane}: weights rewritten\n`);
}

// ── Coverage ───────────────────────────────────────────────────────────────

function encodeIds(ids) {
  let previous = 0;
  return ids
    .map((id) => {
      const delta = id - previous;
      previous = id;
      return delta.toString(36);
    })
    .join(".");
}

function decodeIds(encoded) {
  let previous = 0;
  return encoded.split(".").map((part) => (previous += parseInt(part, 36)));
}

function coverageCommand(argv) {
  const { positionals } = parseArgs({ args: argv, allowPositionals: true, options: {} });
  if (positionals.length === 0) fail("coverage needs the per-shard coverage files");
  const map = readMap();
  const { tests: oldTests = {}, nextTestId = 0 } = map.coverage;

  // A test file can appear in several coverage files, and its calls are
  // merged. The PostgreSQL specs load, and skip, in the PGlite lane too, and
  // every behavior shard runs the `onboarding` dependency project first
  // (playwright.config.ts). The weights command still refuses a file that
  // the JUnit reports show on two shards.
  /** test file → { source file → keys } */
  const runs = new Map();
  for (const path of positionals) {
    if (!/^.+-coverage(?:-\d+)?\.json$/.test(posix.basename(path))) {
      fail(`${path}: expected <lane>-coverage[-<shard>].json`);
    }
    for (const [test, called] of Object.entries(JSON.parse(readFileSync(path, "utf8")))) {
      const merged = runs.get(test) ?? {};
      for (const [file, keys] of Object.entries(called)) {
        merged[file] = [...new Set([...(merged[file] ?? []), ...keys])];
      }
      runs.set(test, merged);
    }
  }

  // Ids are append-only: a test keeps its id, a new one takes the next, and a
  // deleted one's id is never reused.
  const tests = {};
  let next = nextTestId;
  for (const test of [...runs.keys()].sort()) tests[test] = oldTests[test] ?? next++;

  /** source file → key → test ids */
  const callers = new Map();
  for (const [test, called] of runs) {
    for (const [file, keys] of Object.entries(called)) {
      if (!callers.has(file)) callers.set(file, new Map());
      const byKey = callers.get(file);
      for (const key of keys) {
        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key).push(tests[test]);
      }
    }
  }

  const broad = BROAD_SHARE * runs.size;
  const functions = {};
  for (const [file, byKey] of callers) {
    functions[file] = {};
    for (const [key, ids] of byKey) {
      ids.sort((a, b) => a - b);
      functions[file][key] = ids.length > broad ? ids.length : encodeIds(ids);
    }
  }
  map.coverage = { nextTestId: next, tests, functions };
  writeMap(map);
  process.stderr.write(
    `test-map: coverage from ${runs.size} test files over ${callers.size} source files\n`,
  );
}

function restrictCommand(argv) {
  const { values } = parseArgs({ args: argv, options: { paths: { type: "string" } } });
  if (!values.paths) fail("restrict needs --paths");
  const keep = new Set(
    readFileSync(values.paths, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  );
  const map = readMap();
  let dropped = 0;
  for (const [lane, laneWeights] of Object.entries(map.weights)) {
    const root = LANE_ROOTS[lane];
    if (root === undefined) fail(`no root for lane ${lane}`);
    for (const file of Object.keys(laneWeights)) {
      if (!keep.has(root + file)) {
        delete laneWeights[file];
        dropped++;
      }
    }
  }
  for (const test of Object.keys(map.coverage.tests ?? {})) {
    if (!keep.has(test)) {
      delete map.coverage.tests[test];
      dropped++;
    }
  }
  // Ids of dropped tests may still sit in kept functions' lists.
  const kept = new Set(Object.values(map.coverage.tests ?? {}));
  for (const file of Object.keys(map.coverage.functions ?? {})) {
    if (!keep.has(file)) {
      delete map.coverage.functions[file];
      dropped++;
      continue;
    }
    for (const [key, value] of Object.entries(map.coverage.functions[file])) {
      if (typeof value !== "string") continue;
      const ids = decodeIds(value).filter((id) => kept.has(id));
      if (ids.length) map.coverage.functions[file][key] = encodeIds(ids);
      else delete map.coverage.functions[file][key];
    }
  }
  writeMap(map);
  process.stderr.write(`test-map: dropped ${dropped} paths absent from ${values.paths}\n`);
}

// ── Query ──────────────────────────────────────────────────────────────────

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

/** Content of an app-relative path at a revision, or on disk when rev is null; null if absent. */
function contentAt(rev, path) {
  if (rev === null) return existsSync(path) ? readFileSync(path, "utf8") : null;
  try {
    return git(["show", `${rev}:./${path}`]);
  } catch {
    return null;
  }
}

/**
 * Test files that name an identifier, at a revision or in the working tree
 * when rev is null. A test that reads an exported constant directly (an enum's
 * options, say) calls no function for coverage to record.
 */
function testsNaming(rev, name) {
  return grepFiles(rev, ["-w", "-F", name], [TESTS_ROOT, E2E_ROOT]);
}

/** Files under the pathspecs whose content matches, at a revision or in the working tree. */
function grepFiles(rev, patternArgs, pathspecs) {
  try {
    const out = git(["grep", "-l", ...patternArgs, ...(rev ? [rev] : []), "--", ...pathspecs]);
    return out
      .split("\n")
      .filter(Boolean)
      .map((line) => (rev ? line.slice(rev.length + 1) : line));
  } catch (error) {
    // git grep exits 1 when nothing matches.
    if (error.status === 1) return [];
    throw error;
  }
}

/** An import specifier as an app-relative module id (no extension); null for a package. */
function resolveSpecifier(from, specifier) {
  let path;
  if (specifier.startsWith("@/")) path = COVERED_ROOT + specifier.slice(2);
  else if (specifier.startsWith("./") || specifier.startsWith("../")) {
    path = posix.join(posix.dirname(from), specifier);
  } else return null;
  return path.replace(CODE, "");
}

/**
 * The files under src/ that import a module, at a revision or in the working
 * tree. git grep narrows the candidates to files naming the module's last path
 * segment; each is then parsed and its specifiers resolved.
 */
function importersOf(rev, path) {
  const id = path.replace(CODE, "");
  const ids = new Set([id]);
  if (id.endsWith("/index")) ids.add(id.slice(0, -"/index".length));
  const segments = [...new Set([...ids].map((i) => i.split("/").at(-1)))];
  const candidates = grepFiles(
    rev,
    ["-F", ...segments.flatMap((s) => ["-e", s])],
    [COVERED_ROOT],
  ).filter((file) => file !== path && CODE.test(file));
  const importers = [];
  for (const file of candidates) {
    const source = contentAt(rev, file);
    if (source === null) continue;
    let specifiers;
    try {
      specifiers = importSpecifiers(source, file);
    } catch {
      continue;
    }
    for (const specifier of specifiers) {
      if (ids.has(resolveSpecifier(file, specifier))) {
        importers.push(file);
        break;
      }
    }
  }
  return importers;
}

/** Changed line numbers per side, per app-relative path, from a -U0 diff. */
function parseDiff(diff) {
  const files = [];
  let current;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      current = { old: null, new: null, oldLines: [], newLines: [] };
      files.push(current);
    } else if (line.startsWith("--- ")) {
      current.old = line === "--- /dev/null" ? null : line.slice(6);
    } else if (line.startsWith("+++ ")) {
      current.new = line === "+++ /dev/null" ? null : line.slice(6);
    } else if (line.startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) fail(`unreadable hunk header: ${line}`);
      const [oldStart, oldCount, newStart, newCount] = [m[1], m[2] ?? "1", m[3], m[4] ?? "1"].map(
        Number,
      );
      for (let i = 0; i < oldCount; i++) current.oldLines.push(oldStart + i);
      for (let i = 0; i < newCount; i++) current.newLines.push(newStart + i);
    }
  }
  return files;
}

/**
 * What each changed line touches, at its first non-blank character:
 * { chain } with the function keys around it (innermost first), or, outside
 * any function, { binding, chains } with the declaration it is in and the
 * chains of the functions that read that declaration (binding null when it is
 * in none).
 */
function changedChains(source, path, lines) {
  const scopes = functionScopes(source, path);
  const starts = lineOffsets(source);
  // A comment changes no behavior, so a comment-only line touches nothing.
  const code = codeLines(source, path);
  let bindings;
  const changes = [];
  for (const line of lines) {
    const start = starts[line - 1];
    if (start === undefined || !code.has(line)) continue;
    const end = starts[line] ?? source.length;
    const text = source.slice(start, end);
    const indent = text.search(/\S/);
    if (indent === -1) continue;
    const chain = scopeChain(scopes, start + indent);
    if (chain.length) {
      changes.push({ chain });
      continue;
    }
    bindings ??= moduleBindings(source, path, scopes);
    const readers = bindingReaders(bindings, start + indent);
    changes.push({
      binding: readers?.name ?? null,
      exportedNames: readers?.exportedNames ?? [],
      chains: readers?.chains ?? [],
    });
  }
  return changes;
}

function resolveRev(rev) {
  try {
    return git(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]).trim();
  } catch {
    return fail(`not a commit: ${rev}`);
  }
}

function mergeBase(a, b) {
  try {
    return git(["merge-base", a, b]).trim();
  } catch {
    return fail(`${a} and ${b} have no common ancestor`);
  }
}

/**
 * Where the default changeset is measured from, as { ref, source }:
 * --base-branch, else the current branch's upstream (the runtime records the
 * branch an agent's worktree was cut from), else the remote's default.
 */
function baseBranch(explicit) {
  if (explicit) return { ref: explicit, source: "--base-branch" };
  let branch = "";
  try {
    branch = git(["symbolic-ref", "--quiet", "HEAD"]).trim();
  } catch {
    // Detached HEAD: no branch, so no upstream.
  }
  if (branch) {
    const short = branch.replace(/^refs\/heads\//, "");
    const upstream = git(["for-each-ref", "--format=%(upstream)", branch]).trim();
    if (upstream) {
      const display = upstream.replace(/^refs\/(heads|remotes)\//, "");
      try {
        git(["rev-parse", "--verify", "--quiet", `${upstream}^{commit}`]);
      } catch {
        return fail(
          `the upstream of ${short}, ${display}, does not exist here: ` +
            "pass --base-branch <ref> or a revision",
        );
      }
      return { ref: upstream, source: `upstream of ${short}`, display };
    }
  }
  try {
    const ref = git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).trim();
    return { ref, source: "origin/HEAD" };
  } catch {
    return fail(
      `${branch ? "the branch has no upstream" : "HEAD is detached"} and origin/HEAD is not set, ` +
        "so there is no default branch to measure from: pass --base-branch <ref> " +
        "(origin/<default branch>, say) or a revision",
    );
  }
}

/**
 * One revision argument as { old, new } commits; new is null for the working
 * tree. `A..B` and `A...B` mean what they mean to git diff; a single revision
 * is that commit's own change, as git show reads it.
 */
function changeset(arg) {
  const triple = /^(.*?)\.\.\.(.*)$/.exec(arg);
  if (triple) {
    const to = resolveRev(triple[2] || "HEAD");
    return { old: mergeBase(resolveRev(triple[1] || "HEAD"), to), new: to };
  }
  const double = /^(.*?)\.\.(.*)$/.exec(arg);
  if (double) return { old: resolveRev(double[1] || "HEAD"), new: resolveRev(double[2] || "HEAD") };
  const commit = resolveRev(arg);
  const parent = git(["rev-list", "--parents", "-n", "1", commit]).trim().split(" ")[1];
  if (parent === undefined) fail(`${arg} is a root commit, with no parent to diff against`);
  return { old: parent, new: commit };
}

async function affected(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        "base-branch": { type: "string" },
        uncommitted: { type: "boolean", default: false },
        paths: { type: "boolean", default: false },
        run: { type: "boolean", default: false },
        full: { type: "boolean", default: false },
        lane: { type: "string" },
        verbose: { type: "boolean", short: "v", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    process.stderr.write(`test-map: ${error.message}\n\n${AFFECTED_USAGE}`);
    process.exit(1);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    process.stdout.write(AFFECTED_USAGE);
    return;
  }
  if (values.lane !== undefined && !(values.lane in RUN_LANES)) {
    fail(`--lane must be one of ${Object.keys(RUN_LANES).join(", ")}, got ${values.lane}`);
  }
  if (values.run && values.paths) fail("--run runs the selection; --paths only prints it");
  if (values.full && !values.run) fail("--full only goes with --run");
  // Bare paths feed one runner, so --paths and --run always take a single lane.
  const lane = values.lane ?? (values.paths || values.run ? "vitest" : undefined);
  if (values.uncommitted && (positionals.length || values["base-branch"])) {
    fail("--uncommitted takes no revisions and no --base-branch");
  }
  if (positionals.length && values["base-branch"]) {
    fail("--base-branch sets the default changeset; with revisions, name the range instead");
  }

  let changesets;
  if (values.uncommitted) changesets = [{ old: resolveRev("HEAD"), new: null }];
  else if (positionals.length) changesets = positionals.map(changeset);
  else {
    const base = baseBranch(values["base-branch"]);
    const old = mergeBase(resolveRev(base.ref), resolveRev("HEAD"));
    changesets = [{ old, new: null }];
    process.stderr.write(
      `test-map: changes since ${base.display ?? base.ref} (${base.source}, merge-base ` +
        `${old.slice(0, 10)}) plus the working tree\n`,
    );
  }

  const { coverage } = readMap();
  if (Object.keys(coverage.tests ?? {}).length === 0) {
    fail(
      "app/test-map.json has no coverage yet; the scheduled CI run records it. " +
        "Until it lands, this cannot select tests.",
    );
  }
  const testName = new Map(Object.entries(coverage.tests ?? {}).map(([t, id]) => [id, t]));
  const broad = [];
  const unmapped = [];
  const fallback = [];
  const moduleLevel = [];
  /** test files the changesets change or add */
  const changedTests = new Set();
  /** source file → recorded function keys the changesets touch */
  const touched = new Map();
  // A change shows on both sides of the diff, so these are keyed by path and
  // name alone and counted once; the revision kept is the newest side seen,
  // where the file still exists.
  /** changed file → { rev, keys } of its unrecorded functions */
  const unrecorded = new Map();
  /** changed exported declaration → revision to grep tests at */
  const naming = new Map();
  /** changed declarations no function of their file reads: { label, names } */
  const unread = [];
  const touch = (path, key) => {
    if (!touched.has(path)) touched.set(path, new Set());
    touched.get(path).add(key);
  };

  for (const { old: oldRev, new: newRev } of changesets) {
    const diff = git([
      "diff",
      "-U0",
      "--no-color",
      "--no-ext-diff",
      "--no-renames",
      "--relative",
      oldRev,
      ...(newRev ? [newRev] : []),
      // Only these reach a selection (COVERED_ROOT, TEST_FILE). The rest, mostly
      // generated drizzle snapshots, can outgrow git()'s buffer when the base
      // is far back.
      "--",
      COVERED_ROOT,
      TESTS_ROOT,
      E2E_ROOT,
    ]);
    for (const file of parseDiff(diff)) {
      if (file.new !== null && TEST_FILE.test(file.new)) changedTests.add(file.new);
      const sides = [
        [file.old, oldRev, file.oldLines],
        [file.new, newRev, file.newLines],
      ];
      for (const [side, rev, lines] of sides) {
        if (side === null || lines.length === 0) continue;
        // Coverage records src/ only (CI's --coverage.include), so tests, helpers
        // and config have nothing to look up and nothing worth a note.
        if (!side.startsWith(COVERED_ROOT)) continue;
        const recorded = coverage.functions?.[side] ?? {};
        if (!CODE.test(side)) {
          // Markdown, JSON and the like are recorded whole: any change selects
          // every test that loaded the file.
          if (WHOLE_FILE in recorded) touch(side, WHOLE_FILE);
          else unmapped.push(`${side} (whole file)`);
          continue;
        }
        const source = contentAt(rev, side);
        if (source === null) continue;
        let parsed;
        try {
          parsed = changedChains(source, side, lines);
        } catch (error) {
          process.stderr.write(
            `test-map: could not parse ${side}@${rev ?? "worktree"}: ${error.message}\n`,
          );
          continue;
        }
        // A change inside a function the map has never seen (a new callback,
        // say) belongs to the nearest recorded slot around it. Where nothing
        // around it is recorded, it falls back to the file's other functions
        // or its importers.
        const touchChain = (chain) => {
          const key = chain.find((k) => k in recorded);
          if (key !== undefined) {
            touch(side, key);
            return;
          }
          const entry = unrecorded.get(side) ?? { rev, keys: new Set() };
          entry.rev = rev;
          entry.keys.add(chain[0]);
          unrecorded.set(side, entry);
        };
        for (const change of parsed) {
          if (change.chain) {
            touchChain(change.chain);
            continue;
          }
          // A module-level declaration (a schema, an enum) reaches tests
          // through the functions of this file that read it, and through the
          // tests that name it or an exported declaration of this file built
          // from it (a union over a changed member schema).
          if (change.binding === null) {
            moduleLevel.push(side);
            continue;
          }
          for (const chain of change.chains) touchChain(chain);
          for (const name of change.exportedNames) naming.set(name, rev);
          if (change.chains.length === 0) {
            unread.push({ label: `${side} ${change.binding}`, names: change.exportedNames });
          }
        }
      }
    }
  }

  // Every test that reaches changed code is selected; nothing is ranked or cut.
  // A test keeps the strongest reason it was selected for (REASONS order).
  /** test file → reason */
  const selected = new Map();
  const select = (test, reason) => {
    const current = selected.get(test);
    if (current === undefined || REASONS.indexOf(reason) < REASONS.indexOf(current)) {
      selected.set(test, reason);
    }
  };
  const selectIds = (ids, reason) => {
    for (const id of ids) {
      const test = testName.get(id);
      if (test !== undefined) select(test, reason);
    }
  };
  for (const test of changedTests) select(test, "changed");
  for (const [path, keys] of touched) {
    for (const key of keys) {
      const value = coverage.functions[path][key];
      // The map keeps only a count for a function most of the suite calls,
      // so its callers are unknown and only the full suite covers it.
      if (typeof value === "number") broad.push(`${path} ${key} (${value} test files)`);
      else selectIds(decodeIds(value), "direct");
    }
  }
  const namedBy = new Map();
  for (const [name, rev] of naming) {
    const tests = testsNaming(rev, name).filter((t) => TEST_FILE.test(t));
    namedBy.set(name, tests);
    for (const test of tests) select(test, "declaration");
  }
  for (const { label, names } of unread) {
    if (!names.some((name) => namedBy.get(name)?.length > 0)) moduleLevel.push(label);
  }
  // Every test of a file's recorded functions, and whether one of them is
  // called so widely that the map kept only its count.
  const fileTests = (path) => {
    const ids = new Set();
    let counted = false;
    for (const value of Object.values(coverage.functions?.[path] ?? {})) {
      if (typeof value === "string") for (const id of decodeIds(value)) ids.add(id);
      else counted = true;
    }
    return { ids, counted };
  };
  for (const [path, { rev, keys }] of unrecorded) {
    const label = `${path} ${[...keys].join(", ")}`;
    let { ids, counted } = fileTests(path);
    let source = "the file's other functions";
    if (ids.size === 0) {
      const importers = importersOf(rev, path);
      for (const importer of importers) {
        const found = fileTests(importer);
        for (const id of found.ids) ids.add(id);
        counted ||= found.counted;
      }
      source = `its ${importers.length} importer(s)`;
    }
    // A hub function among the neighbours says nothing about the changed one,
    // so it only matters when the hub is all there is.
    if (ids.size === 0) {
      if (counted) broad.push(`${label} (via ${source}, which most of the suite calls)`);
      else unmapped.push(label);
      continue;
    }
    selectIds(ids, "fallback");
    fallback.push(`${label} (via ${source})`);
  }

  const { weights } = readMap();
  const lanes = Object.keys(RUN_LANES);
  /** lane → { files, share, full }, files in run order */
  const plan = new Map();
  for (const l of lanes) {
    const cost = laneCosts(l, weights, coverage.tests);
    const seconds = (test) => cost.of.get(test) ?? cost.median;
    const isChanged = (test) => (selected.get(test) === "changed" ? 0 : 1);
    // Changed test files first, then shortest first, so failures show early.
    const files = [...selected.keys()]
      .filter((test) => runLane(test) === l)
      .sort((a, b) => isChanged(a) - isChanged(b) || seconds(a) - seconds(b) || (a < b ? -1 : 1));
    const share =
      cost.total > 0 ? files.reduce((sum, test) => sum + seconds(test), 0) / cost.total : 0;
    const full = files.length > 0 && (share > FULL_SUITE_SHARE || broad.length > 0);
    plan.set(l, { files, share, full });
  }

  const shown = lane === undefined ? lanes : [lane];
  // Under --run the list goes to stderr, ahead of the runner's own output,
  // and only when the run will use it: --full and a refusal ignore it.
  const list = values.run ? process.stderr : process.stdout;
  const listed = !values.run || (!values.full && !plan.get(lane).full);
  for (const l of listed ? shown : []) {
    for (const test of plan.get(l).files) {
      if (values.paths) list.write(`${test}\n`);
      else if (values.verbose) list.write(`${selected.get(test)}\t${l}\t${test}\n`);
      else list.write(`${l}\t${test}\n`);
    }
  }

  const note = (label, items) => {
    const unique = [...new Set(items)];
    if (unique.length) process.stderr.write(`test-map: ${label}:\n  ${unique.join("\n  ")}\n`);
  };
  note(
    "selected",
    lanes
      .filter((l) => plan.get(l).files.length > 0)
      .map((l) => {
        const { files, share, full } = plan.get(l);
        return (
          `${l}: ${files.length} file(s), ~${Math.round(share * 100)}% of the lane's runtime` +
          (full ? ", so it needs the full suite" : "") +
          (shown.includes(l) ? "" : ` (listed with --lane ${l})`)
        );
      }),
  );
  note("called by more than a quarter of the suite, so only the full suite covers them", broad);
  note("no coverage recorded and none around them, so nothing selected", unmapped);
  if (values.verbose) {
    note("no coverage recorded, selected through the tests around them", fallback);
    note(
      "module-level changes (imports, types, unread declarations), so nothing selected",
      moduleLevel,
    );
  }
  if (
    touched.size === 0 &&
    unrecorded.size === 0 &&
    unmapped.length === 0 &&
    moduleLevel.length === 0 &&
    changedTests.size === 0
  ) {
    process.stderr.write(`test-map: the changeset touches nothing under ${COVERED_ROOT}\n`);
  }

  if (!values.run) return;
  const [bin, ...args] = RUN_LANES[lane];
  const { files, full } = plan.get(lane);
  let runArgs;
  if (values.full) {
    process.stderr.write(`test-map: --full: running the whole ${lane} lane\n`);
    runArgs = args;
  } else if (full) {
    fail(
      `this changeset needs the full ${lane} suite: pass --full to run it ` +
        `(${laneCommand(lane)}), or leave it to CI`,
    );
  } else if (files.length === 0) {
    // A runner given no files runs its whole suite, so an empty selection
    // runs nothing instead.
    process.stderr.write(`test-map: nothing selected in the ${lane} lane, so nothing runs\n`);
    return;
  } else {
    process.stderr.write(`test-map: running ${files.length} file(s): ${laneCommand(lane)} ...\n`);
    runArgs = [...args, ...files];
  }
  const result = spawnSync(bin, runArgs, { stdio: "inherit" });
  if (result.error) fail(`could not start ${laneCommand(lane)}: ${result.error.message}`);
  process.exitCode = result.status ?? 1;
}

/**
 * Cost of each of a lane's test files in its weights' units, the lane's
 * total, and the median a file without a timing costs. The postgres lane has
 * no stored timings, so each of its files costs 1 and its share is a share of
 * its files.
 */
function laneCosts(lane, weights, tests) {
  let of;
  if (lane === "e2e") {
    of = new Map(Object.entries(weights["test-behavior"] ?? {}).map(([f, w]) => [E2E_ROOT + f, w]));
  } else if (lane === "vitest") {
    of = new Map(
      Object.entries(weights["test-app"] ?? {}).filter(([f]) => runLane(f) === "vitest"),
    );
  } else {
    of = new Map(
      Object.keys(tests)
        .filter((t) => runLane(t) === lane)
        .map((t) => [t, 1]),
    );
  }
  const total = [...of.values()].reduce((sum, w) => sum + w, 0);
  return { of, total, median: median([...of.values()]) };
}

const [command, ...rest] = process.argv.slice(2);
const commands = {
  pick,
  weights: weightsCommand,
  coverage: coverageCommand,
  restrict: restrictCommand,
  affected,
};
if (command === undefined || command === "-h" || command === "--help" || !(command in commands)) {
  process.stderr.write(
    `usage: test-map.mjs ${Object.keys(commands).join("|")} ...\n` +
      "  affected --help explains the query; the header of scripts/test-map.mjs documents the rest\n",
  );
  process.exit(command === "-h" || command === "--help" ? 0 : 1);
}
await commands[command](rest);
