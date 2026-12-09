/**
 * Vitest coverage provider that records, per test file, the functions it
 * called and the other files it loaded: the input of
 * `node scripts/test-map.mjs coverage`. CI passes it on the command line, so
 * vitest.config.mts stays free of it:
 *
 *   TEST_MAP_COVERAGE_OUT=<file> vitest run ... --coverage.enabled \
 *     --coverage.provider=custom --coverage.customProviderModule=scripts/test-map-coverage.mjs \
 *     --coverage.include='src/**'
 *
 * It is the stock V8 provider with the report taken out. With `isolate: true`
 * on the forks pool, vitest already takes one V8 coverage snapshot per test
 * file. Instead of merging them into an Istanbul report, this reads each
 * snapshot's raw function ranges and keys every called function by parsing the
 * transformed code those ranges point into; each module is transformed and
 * parsed once per run, however many test files loaded it. A function counts as
 * called when V8 recorded at least one call, so importing a module records
 * nothing but its top-level code, which has no key.
 *
 * Files without functions (markdown, JSON, templates) are recorded whole, under
 * the key `*`. An imported one is in the V8 report like any module. One read
 * with `fs` is not, so the worker side also records every file under the
 * project root that the test file's process reads, and attaches the list to
 * that file's coverage snapshot. Reads outside --coverage.include (migrations,
 * fixtures) are dropped like modules outside it.
 *
 * Output: { "<test file>": { "<source file>": ["<function key>" | "*", ...] } },
 * all paths relative to app/.
 */
import fs, { readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import v8 from "@vitest/coverage-v8";
import { V8CoverageProvider } from "@vitest/coverage-v8/dist/provider.js";
import { functionScopes, scopeChain } from "./test-map-scopes.mjs";

const WHOLE_FILE = "*";
const CODE = /\.[cm]?[jt]sx?$/;

// ── Worker side: files read with fs ─────────────────────────────────────────

// With isolate on, the worker's module runner loads this module afresh for
// every test file, so state shared between startCoverage and takeCoverage lives
// on globalThis, and the stock module (one instance, imported natively) keeps
// its own inspector session.
const state = (globalThis[Symbol.for("unc.test-map-coverage")] ??= {
  reads: new Set(),
  tracking: false,
});

function recordRead(path) {
  if (typeof path === "number") return;
  let file;
  try {
    file = path instanceof URL ? fileURLToPath(path) : String(path);
  } catch {
    return;
  }
  file = isAbsolute(file) ? file : resolve(file);
  const root = process.cwd() + sep;
  if (file.startsWith(root) && !file.includes(`${sep}node_modules${sep}`)) state.reads.add(file);
}

/** Wraps the fs read entry points; syncBuiltinESMExports carries it to `import { readFileSync }`. */
function trackReads() {
  if (state.tracking) return;
  state.tracking = true;
  const wrap = (target, name) => {
    const original = target[name];
    target[name] = function (path, ...rest) {
      recordRead(path);
      return original.call(this, path, ...rest);
    };
  };
  wrap(fs, "readFileSync");
  wrap(fs, "readFile");
  wrap(fs, "createReadStream");
  wrap(fs.promises, "readFile");
  syncBuiltinESMExports();
}

// ── Main side: per-test-file conversion ─────────────────────────────────────

class TestMapCoverageProvider extends V8CoverageProvider {
  // Vitest hands the workers options.provider, which the base class sets from
  // this name. Left at the inherited "v8", the workers load the stock module
  // and the fs reads below are never recorded.
  name = "custom";

  /**
   * Function scopes of the code a module actually ran as: the transform vitest
   * served it, which V8's offsets point into. Built once per module and
   * environment for the whole run, together with the keys the original source
   * has, so keys of code the transform added (Vite's export getters, say) are
   * dropped and the rest match what `pnpm test:affected` finds in the source.
   */
  async moduleScopes(file, project, environment, cache) {
    const id = `${environment}\0${file}`;
    if (!cache.has(id)) {
      const transformed = await this.transformFile(file, project, environment, true).catch(
        () => null,
      );
      let entry = null;
      if (transformed?.code != null) {
        try {
          const original = readFileSync(file, "utf8");
          entry = {
            scopes: functionScopes(transformed.code, "transformed.js"),
            keys: new Set(functionScopes(original, file).map((s) => s.key)),
          };
        } catch {
          entry = null;
        }
      }
      cache.set(id, entry);
    }
    return cache.get(id);
  }

  async generateCoverage() {
    const out = process.env.TEST_MAP_COVERAGE_OUT;
    if (!out) throw new Error("test-map-coverage: set TEST_MAP_COVERAGE_OUT");
    const root = this.ctx.config.root;
    const cache = new Map();
    let unparsed = 0;

    const result = {};
    for (const [projectName, perProject] of this.coverageFiles.entries()) {
      const project = this.ctx.getProjectByName(projectName);
      for (const [environment, byTestFiles] of Object.entries(perProject)) {
        for (const [testFiles, filename] of Object.entries(byTestFiles)) {
          const raw = JSON.parse(await readFile(filename, "utf8"));
          const called = new Map();
          const add = (file, key) => {
            const rel = relative(root, file);
            if (!called.has(rel)) called.set(rel, new Set());
            called.get(rel).add(key);
          };
          for (const script of raw.result) {
            let file;
            try {
              file = fileURLToPath(script.url);
            } catch {
              continue;
            }
            if (!this.isIncluded(file)) continue;
            if (!CODE.test(file)) {
              add(file, WHOLE_FILE);
              continue;
            }
            const scopes = await this.moduleScopes(file, project, environment, cache);
            if (scopes === null) {
              unparsed++;
              continue;
            }
            // V8 offsets count the module runner's wrapper; startOffset is its length.
            const wrapper = script.startOffset ?? 0;
            for (const fn of script.functions) {
              const [whole] = fn.ranges;
              if (!whole || whole.count === 0) continue;
              const key = scopeChain(scopes.scopes, whole.startOffset - wrapper)[0];
              if (key !== undefined && scopes.keys.has(key)) add(file, key);
            }
          }
          for (const file of raw.reads ?? []) {
            if (this.isIncluded(file) && !CODE.test(file)) add(file, WHOLE_FILE);
          }
          const entry = Object.fromEntries(
            [...called]
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([f, keys]) => [f, [...keys].sort()]),
          );
          for (const testFile of testFiles.split(",")) result[relative(root, testFile)] = entry;
        }
      }
    }
    if (unparsed) {
      this.ctx.logger.warn(
        `test-map-coverage: ${unparsed} module snapshots had no parsable transform`,
      );
    }
    writeFileSync(out, JSON.stringify(result));
    return this.createCoverageMap();
  }

  async generateReports() {}
}

export default {
  ...v8,
  startCoverage(options) {
    trackReads();
    return v8.startCoverage(options);
  },
  async takeCoverage(options) {
    const filename = await v8.takeCoverage(options);
    if (typeof filename === "string") {
      const snapshot = JSON.parse(readFileSync(filename, "utf8"));
      snapshot.reads = [...state.reads];
      writeFileSync(filename, JSON.stringify(snapshot));
    }
    state.reads.clear();
    return filename;
  },
  stopCoverage(options) {
    return v8.stopCoverage(options);
  },
  getProvider() {
    return new TestMapCoverageProvider();
  },
};
