import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { dirname, resolve } from "node:path";
import { calibrateConcurrentBudget } from "../tests/helpers/sql-budget";

const metric = z.object({
  kind: z.enum(["mean", "p95"]),
  values: z.array(z.number().nonnegative()).min(3),
});
const stratum = z.record(z.string(), metric);
const input = z.object({
  excludedCohort: z
    .object({
      file: z.string().min(1),
      decision: z.string().min(1),
      runs: z.array(z.string().min(1)).min(1),
    })
    .optional(),
  reconciled: z.literal(true),
  reconciliation: z.string().min(1),
  runs: z
    .array(
      z.object({
        id: z.string().min(1),
        mode: z.enum(["normal", "diag"]),
        environment: z.enum(["baseline", "ci-shared", "ci-coloaded"]).optional(),
        metrics: z.record(z.string(), z.number().nonnegative()),
      }),
    )
    .min(6),
  normal: stratum,
  diag: stratum,
  ci: z.object({ normal: stratum, diag: stratum }).optional(),
  coLoaded: z.object({ normal: stratum, diag: stratum }).optional(),
});
const file = process.argv[2];
if (!file) throw new Error("Usage: pnpm exec tsx scripts/calibrate-runtime-load.ts <samples.json>");
const samples = input.parse(JSON.parse(readFileSync(file, "utf8")));
if (new Set(samples.runs.map((run) => run.id)).size !== samples.runs.length)
  throw new Error("Calibration run identities must be independent and unique");
if (samples.excludedCohort) {
  const excluded = z
    .object({
      exclusionDecision: z.string(),
      runs: z.array(z.object({ id: z.string() })),
      strata: z.record(z.string(), z.record(z.string(), z.object({ stable: z.boolean() }))),
      pins: z.null(),
    })
    .parse(JSON.parse(readFileSync(resolve(dirname(file), samples.excludedCohort.file), "utf8")));
  if (
    excluded.exclusionDecision !== samples.excludedCohort.decision ||
    JSON.stringify(excluded.runs.map((run) => run.id)) !==
      JSON.stringify(samples.excludedCohort.runs) ||
    new Set(excluded.runs.map((run) => run.id)).size !== excluded.runs.length ||
    excluded.runs.some((run) => samples.runs.some((eligible) => eligible.id === run.id)) ||
    Object.values(excluded.strata).every((metrics) =>
      Object.values(metrics).every((metric) => metric.stable),
    )
  )
    throw new Error(
      "Excluded calibration requires a disjoint, retained failed cohort and its owner decision",
    );
}
const strata = {
  "baseline-normal": samples.normal,
  "baseline-diag": samples.diag,
  ...(samples.ci ? { "ci-normal": samples.ci.normal, "ci-diag": samples.ci.diag } : {}),
  ...(samples.coLoaded
    ? { "ci-coloaded-normal": samples.coLoaded.normal, "ci-coloaded-diag": samples.coLoaded.diag }
    : {}),
};
const keys = Object.keys(samples.normal).sort().join();
const coveredRunIds = new Set<string>();
for (const [name, metrics] of Object.entries(strata)) {
  if (Object.keys(metrics).sort().join() !== keys) throw new Error(`Mismatched metrics in ${name}`);
  const environment = name.startsWith("ci-coloaded-")
    ? "ci-coloaded"
    : name.startsWith("ci-")
      ? "ci-shared"
      : "baseline";
  const mode = name.endsWith("-diag") ? "diag" : "normal";
  const runs = samples.runs.filter(
    (run) => (run.environment ?? "baseline") === environment && run.mode === mode,
  );
  for (const run of runs) {
    coveredRunIds.add(run.id);
    if (Object.keys(run.metrics).sort().join() !== keys)
      throw new Error(`Mismatched observation metrics in ${run.id}`);
  }
  for (const [key, metric] of Object.entries(metrics)) {
    if (metric.kind !== samples.normal[key]?.kind)
      throw new Error(`Mismatched metric kind in ${name}: ${key}`);
    if (JSON.stringify(metric.values) !== JSON.stringify(runs.map((run) => run.metrics[key])))
      throw new Error(`Every ${name} observation must be retained for ${key}`);
  }
}
if (coveredRunIds.size !== samples.runs.length)
  throw new Error("Every observation requires its own environment/mode stratum");
const calculated = Object.fromEntries(
  Object.entries(strata).map(([name, metrics]) => [
    name,
    Object.fromEntries(
      Object.entries(metrics).map(([key, sample]) => [
        key,
        calibrateConcurrentBudget(sample.values, sample.kind),
      ]),
    ),
  ]),
);
const stable = Object.values(calculated).every((metrics) =>
  Object.values(metrics).every((metric) => metric.stable),
);
const pins = stable
  ? Object.fromEntries(
      Object.keys(samples.normal).map((key) => [
        key,
        Math.max(...Object.values(calculated).map((metrics) => metrics[key]?.ceiling ?? NaN)),
      ]),
    )
  : null;
const report = {
  rule: "per-environment strata, pin = max of independently guarded ceilings; max + 3 * sample SD (N-1), fail-closed 10% / absolute-1 guard",
  reconciliation: samples.reconciliation,
  excludedCohort: samples.excludedCohort,
  strata: calculated,
  pins,
};
writeFileSync(`${file}.report.json`, `${JSON.stringify(report, null, 2)}\n`);
if (!stable)
  throw new Error(`Unstable calibration: investigate before pinning; see ${file}.report.json`);
console.info(JSON.stringify(report, null, 2));
