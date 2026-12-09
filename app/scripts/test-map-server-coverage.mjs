#!/usr/bin/env node
/**
 * Turns the behavior lane's per-spec server coverage into the test map's
 * coverage input: the same { "<test file>": { "<source file>": [keys] } } that
 * scripts/test-map-coverage.mjs writes for the vitest lanes.
 *
 *   node scripts/test-map-server-coverage.mjs <NODE_V8_COVERAGE dir> <out.json>
 *
 * The directory holds the V8 dumps `/api/e2e/test-map-coverage` took and its
 * `labels.jsonl`, which names the spec each dump belongs to. A dump has every
 * script the server ran: the tsx-loaded src/ modules and the webpack server
 * chunks, each with its source map in `source-map-cache` (Node records them
 * when NODE_V8_COVERAGE is set; the chunks have them because the scheduled
 * build sets serverSourceMaps, see next.config.ts). A called function's start
 * maps through its script's source map to a position in a src/ file, and that
 * file's scopes give the key, exactly as test-map-scopes.mjs keys it for
 * `pnpm test:affected`.
 *
 * Only functions are recorded: the server reads files outside the module
 * graph that no dump shows, so non-code files get no whole-file entry.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { SourceMap } from "node:module";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { functionScopes, lineOffsets, scopeChain } from "./test-map-scopes.mjs";

const COVERED_ROOT = "src/";
const SPEC = /^e2e\/.*\.spec\.ts$/;

function fail(message) {
  process.stderr.write(`test-map-server-coverage: ${message}\n`);
  process.exit(1);
}

const [dir, out] = process.argv.slice(2);
if (!dir || !out) fail("usage: test-map-server-coverage.mjs <coverage dir> <out.json>");
const root = process.cwd();

const labels = readFileSync(join(dir, "labels.jsonl"), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line));
if (labels.length === 0) fail(`${dir}/labels.jsonl lists no takes`);

/** An original source as an app-relative path, or null outside the app. */
function appPath(source) {
  let path = source;
  const webpack = /^webpack:\/\/[^/]*\/(.*)$/.exec(path);
  if (webpack) path = webpack[1].replace(/^\.\//, "");
  else if (path.startsWith("file://")) path = fileURLToPath(path);
  path = path.replace(/[?#].*$/, "");
  if (isAbsolute(path)) path = relative(root, path);
  path = path.split(sep).join("/");
  return path.startsWith("../") ? null : path;
}

/** url → { map, lineStarts } for a script with a source map, else null; built once per url. */
const scripts = new Map();
function scriptMap(url, cache) {
  if (!scripts.has(url)) {
    // V8 and Node's source-map cache can use literal and encoded spellings of a file URL.
    const entry =
      cache?.[url] ??
      (url.startsWith("file://") ? cache?.[pathToFileURL(fileURLToPath(url)).href] : undefined);
    let value = null;
    if (entry?.data) {
      const lineStarts = [0];
      for (const length of entry.lineLengths) lineStarts.push(lineStarts.at(-1) + length + 1);
      value = { map: new SourceMap(entry.data), lineStarts };
    }
    scripts.set(url, value);
  }
  return scripts.get(url);
}

/** src/ path → { scopes, starts } of its source on disk; null when unparsable. */
const originals = new Map();
function original(path) {
  if (!originals.has(path)) {
    let value = null;
    try {
      const source = readFileSync(join(root, path), "utf8");
      value = { scopes: functionScopes(source, path), starts: lineOffsets(source) };
    } catch {
      value = null;
    }
    originals.set(path, value);
  }
  return originals.get(path);
}

function lineOf(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** spec → source file → keys */
const result = {};
const unmappedScripts = new Set();
for (const { spec, file } of labels) {
  // The boot window (spec null) and any non-spec label are nobody's calls.
  if (spec === null) continue;
  if (!SPEC.test(spec)) fail(`labels.jsonl names ${spec}, not an e2e spec`);
  const dump = JSON.parse(readFileSync(join(dir, file), "utf8"));
  const called = (result[spec] ??= {});
  for (const script of dump.result) {
    if (!script.url.startsWith("file://")) continue;
    const scriptPath = fileURLToPath(script.url);
    if (scriptPath.includes(`${sep}node_modules${sep}`)) continue;
    const mapped = scriptMap(script.url, dump["source-map-cache"]);
    if (mapped === null) {
      // A src/ module tsx did not map, or a chunk built without serverSourceMaps.
      if (
        resolve(scriptPath).startsWith(join(root, COVERED_ROOT)) ||
        scriptPath.includes(".next")
      ) {
        unmappedScripts.add(script.url);
      }
      continue;
    }
    for (const fn of script.functions) {
      const [whole] = fn.ranges;
      if (!whole || whole.count === 0) continue;
      const line = lineOf(mapped.lineStarts, whole.startOffset);
      const entry = mapped.map.findEntry(line, whole.startOffset - mapped.lineStarts[line]);
      if (entry?.originalSource === undefined) continue;
      const path = appPath(entry.originalSource);
      if (path === null || !path.startsWith(COVERED_ROOT)) continue;
      const source = original(path);
      if (source === null) continue;
      const offset = (source.starts[entry.originalLine] ?? Infinity) + entry.originalColumn;
      const key = scopeChain(source.scopes, offset)[0];
      if (key === undefined) continue;
      (called[path] ??= new Set()).add(key);
    }
  }
}

const output = Object.fromEntries(
  Object.entries(result)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([spec, called]) => [
      spec,
      Object.fromEntries(
        Object.entries(called)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([path, keys]) => [path, [...keys].sort()]),
      ),
    ]),
);
writeFileSync(out, JSON.stringify(output));
process.stderr.write(
  `test-map-server-coverage: ${String(Object.keys(output).length)} specs from ${String(labels.length)} takes` +
    (unmappedScripts.size
      ? `; ${String(unmappedScripts.size)} app scripts had no source map, so their calls are missing`
      : "") +
    "\n",
);
