/**
 * Spec discovery and CLI selection for `scripts/postgres-concurrency.mjs`.
 *
 * Kept free of database and process side effects so the selection grammar has
 * a unit test (`tests/scripts/postgres-concurrency-select.test.ts`).
 */
import fs from "node:fs";
import path from "node:path";

export const SPEC_SUFFIX = ".postgres.test.ts";

/**
 * Every `*.postgres.test.ts` under `dir`, as sorted paths relative to `cwd`.
 *
 * @param {string} dir
 * @param {string} cwd
 * @returns {string[]}
 */
export function collectSpecs(dir, cwd) {
  /** @type {string[]} */
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSpecs(full, cwd));
    } else if (entry.isFile() && entry.name.endsWith(SPEC_SUFFIX)) {
      out.push(path.relative(cwd, full));
    }
  }
  return out.sort();
}

/**
 * Narrow the discovered specs to the CLI arguments.
 *
 * No arguments selects every spec. Each argument is a file or directory path,
 * resolved against `cwd`; a spec is selected when it is that file or lies under
 * that directory. A bare `--` is ignored because pnpm may forward it. Throws
 * with a user-facing message on a flag, on an argument that matches no spec,
 * and on an empty result.
 *
 * @param {readonly string[]} allSpecs paths relative to `cwd`, in run order
 * @param {readonly string[]} args
 * @param {string} cwd
 * @returns {string[]}
 */
export function selectSpecs(allSpecs, args, cwd) {
  const paths = args.filter((arg) => arg !== "--");
  const flag = paths.find((arg) => arg.startsWith("-"));
  if (flag !== undefined) {
    throw new Error(
      `unsupported argument "${flag}". The lane accepts only spec file or directory paths; ` +
        "it does not forward Vitest flags.",
    );
  }
  if (paths.length === 0) {
    if (allSpecs.length === 0) {
      throw new Error(
        `no *${SPEC_SUFFIX} specs found. The lane must never report success with an empty selection.`,
      );
    }
    return [...allSpecs];
  }

  const selected = new Set();
  for (const arg of paths) {
    const target = path.resolve(cwd, arg);
    const matches = allSpecs.filter((spec) => {
      const full = path.resolve(cwd, spec);
      return full === target || full.startsWith(target + path.sep);
    });
    if (matches.length === 0) {
      throw new Error(
        `"${arg}" matches no spec. Arguments must be paths, relative to ${cwd}, of ` +
          `*${SPEC_SUFFIX} files or directories containing them under tests/.`,
      );
    }
    for (const spec of matches) selected.add(spec);
  }
  return allSpecs.filter((spec) => selected.has(spec));
}

/** A spec that replaces a module for its own file: `vi.mock(...)` or `vi.doMock(...)`. */
const MODULE_MOCK = /\bvi\.(?:mock|doMock)\s*\(/;

/**
 * Split specs between the lane's two Vitest projects.
 *
 * A module mock only holds when the spec gets a fresh module graph, so a spec
 * that mocks runs `isolated`. Every other spec runs `shared`: one module graph
 * per worker, imported once instead of once per file, which is most of the
 * lane's per-file cost. Order is preserved within each group.
 *
 * @param {readonly string[]} specs
 * @param {(spec: string) => string} readSource
 * @returns {{ isolated: string[], shared: string[] }}
 */
export function partitionSpecs(specs, readSource) {
  /** @type {string[]} */
  const isolated = [];
  /** @type {string[]} */
  const shared = [];
  for (const spec of specs) {
    (MODULE_MOCK.test(readSource(spec)) ? isolated : shared).push(spec);
  }
  return { isolated, shared };
}

/** The most Vitest file workers the lane picks on its own. */
export const MAX_AUTO_WORKERS = 4;
/**
 * Server connections to budget per worker. A worker may hold the app's
 * 10-connection production pool, the harness's four-connection control pool
 * and one backend per open session; the largest specs open ~70 sessions.
 */
export const CONNECTIONS_PER_WORKER = 100;

/**
 * Parse `UNC_TEST_POSTGRES_WORKERS`: a positive integer, or `undefined` for
 * automatic sizing. Throws with a user-facing message otherwise.
 *
 * @param {string | undefined} raw
 * @returns {number | undefined}
 */
export function parseWorkersSetting(raw) {
  if (raw === undefined || raw === "") return undefined;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`UNC_TEST_POSTGRES_WORKERS must be a positive integer, got "${raw}".`);
  }
  return Number(raw);
}

/**
 * The lane's Vitest worker count. An explicit setting wins. Otherwise one
 * worker per {@link CONNECTIONS_PER_WORKER} server connections, capped by the
 * CPU count and {@link MAX_AUTO_WORKERS}, and never below one: a stock
 * 100-connection server runs one worker.
 *
 * @param {{ requested: number | undefined, maxConnections: number, cpus: number }} input
 * @returns {number}
 */
export function laneWorkers({ requested, maxConnections, cpus }) {
  if (requested !== undefined) return requested;
  const byConnections = Math.floor(maxConnections / CONNECTIONS_PER_WORKER);
  return Math.max(1, Math.min(MAX_AUTO_WORKERS, cpus, byConnections));
}

/**
 * Run order for the lane's spec files, across both projects.
 *
 * Files are grouped by `group`, lowest first, and a group never interleaves
 * with another: Vitest keeps a worker's shared (`isolate: false`) module graph
 * only while the next queued file belongs to the same shared project, so
 * alternating projects would re-import the server graph for each switch.
 *
 * Within a group, Vitest's default sequencer would put larger files first when
 * there is no timing cache. The lane's slowest specs are short scale specs
 * (100k+ seeded rows), so that order leaves them for last and the run ends on
 * one busy worker. Here files with no recorded duration go first (largest
 * first), then the rest by recorded duration, longest first. With a seed each
 * group is a seeded shuffle instead, to surface state one spec leaks into the
 * next.
 *
 * @template {{ group: number, size: number, durationMs: number | undefined }} T
 * @param {readonly T[]} specs
 * @param {number | undefined} shuffleSeed
 * @returns {T[]}
 */
export function orderLaneSpecs(specs, shuffleSeed) {
  const groups = [...new Set(specs.map((spec) => spec.group))].sort((a, b) => a - b);
  const random = shuffleSeed === undefined ? undefined : mulberry32(shuffleSeed);
  return groups.flatMap((group) => {
    const members = specs.filter((spec) => spec.group === group);
    return random === undefined ? byDuration(members) : shuffled(members, random);
  });
}

/**
 * @template {{ size: number, durationMs: number | undefined }} T
 * @param {T[]} specs
 * @returns {T[]}
 */
function byDuration(specs) {
  return specs.sort((a, b) => {
    if (a.durationMs === undefined || b.durationMs === undefined) {
      if (a.durationMs !== undefined) return 1;
      if (b.durationMs !== undefined) return -1;
      return b.size - a.size;
    }
    return b.durationMs - a.durationMs;
  });
}

/**
 * @template T
 * @param {T[]} specs
 * @param {() => number} random
 * @returns {T[]}
 */
function shuffled(specs, random) {
  for (let i = specs.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [specs[i], specs[j]] = [specs[j], specs[i]];
  }
  return specs;
}

/** @param {number} seed */
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
