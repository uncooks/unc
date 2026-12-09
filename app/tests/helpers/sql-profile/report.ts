import {
  appendFileSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { snapshotSchema, type ProfileFamily } from "./core";

const sections = [
  "topStatementsPerTest",
  "nPlusOneSuspects",
  "sameTupleRepeats",
  "wideReads",
  "decryptCounts",
  "perFileFixedCost",
  "heaviestFiles",
  "heaviestTests",
  "excludedBuckets",
  "serverStats",
  "slowPlans",
] as const;
type Section = (typeof sections)[number];
interface Ranking {
  file: string;
  name: string;
  statements: number;
  totalMs: number;
  timingContract: string;
}
/** Sequential inputs and disk-spooled sections keep resident rankings bounded. */
export function mergeProfiles(dir: string, limit = 50): { files: number; statements: number } {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new Error("ranking limit must be 1..1000");
  mkdirSync(dir, { recursive: true });
  const scratch = mkdtempSync(path.join(dir, ".merge-"));
  const counts = new Map<Section, number>();
  const files: Ranking[] = [],
    tests: Ranking[] = [];
  const put = (section: Section, row: object) => {
    const n = counts.get(section) ?? 0;
    appendFileSync(
      path.join(scratch, `${section}.json`),
      `${n ? ",\n" : ""}${JSON.stringify(row)}`,
    );
    appendFileSync(path.join(scratch, `${section}.md`), `- ${JSON.stringify(row)}\n`);
    counts.set(section, n + 1);
  };
  const rank = (list: Ranking[], row: Ranking) => {
    list.push(row);
    list.sort((a, b) => b.statements - a.statements);
    if (list.length > limit) list.pop();
  };
  const seenAttempts = new Set<string>();
  let inputCount = 0,
    statements = 0;
  try {
    for (const section of sections) {
      writeFileSync(path.join(scratch, `${section}.json`), "");
      writeFileSync(path.join(scratch, `${section}.md`), "");
    }
    // Each canonical filename holds the latest atomically replaced checkpoint.
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json") || name === "summary.json") continue;
      const report = snapshotSchema.parse(JSON.parse(readFileSync(path.join(dir, name), "utf8")));
      const identity = JSON.stringify([
        report.runId,
        report.workerId,
        report.file,
        report.attemptId,
      ]);
      if (seenAttempts.has(identity)) continue;
      seenAttempts.add(identity);
      inputCount++;
      const file = report.file,
        timingContract = report.timingContract;
      const meta = {
        file,
        attemptId: report.attemptId,
        lane: report.lane,
        complete: report.complete,
        timingContract,
      };
      for (const stats of report.serverStats ?? []) put("serverStats", { ...meta, ...stats });
      for (const plan of report.slowPlans ?? []) put("slowPlans", { ...meta, ...plan });
      put("perFileFixedCost", { ...meta, ...report.fixedCost });
      let fileStatements = 0,
        fileMs = 0;
      for (const b of report.buckets) {
        const count = b.statements.reduce((n, s) => n + s.statements, 0);
        statements += count;
        fileStatements += count;
        fileMs += b.totalMs;
        put("decryptCounts", { ...meta, name: b.name, kind: b.kind, decrypts: b.decrypts });
        if (b.kind !== "test") {
          put("excludedBuckets", {
            ...meta,
            name: b.name,
            kind: b.kind,
            originFile: b.originFile,
            statements: count,
            totalMs: b.totalMs,
          });
          continue;
        }
        rank(tests, { file, name: b.name, statements: count, totalMs: b.totalMs, timingContract });
        const top = (rows: ProfileFamily[]) =>
          rows.sort((a, b) => b.statements - a.statements).slice(0, limit);
        put("topStatementsPerTest", {
          ...meta,
          name: b.name,
          statements: top([...b.statements]),
          batches: [...b.batches].sort((a, b) => b.statements - a.statements).slice(0, limit),
        });
        const suspects = top(
          b.statements.filter((s) => s.statements >= 5 && s.distinctParams >= 5),
        );
        const repeats = top(b.statements.filter((s) => s.sameParamsMax >= 2));
        const wide = top(
          b.statements.filter(
            (s) =>
              /\bselect\s+(?:\w+\.)?\*/i.test(s.sql) ||
              /\bselect\b[\s\S]*\b\w+_retry_\w+\b[\s\S]*\bfrom\b/i.test(s.sql),
          ),
        );
        for (const [section, rows] of [
          ["nPlusOneSuspects", suspects],
          ["sameTupleRepeats", repeats],
          ["wideReads", wide],
        ] as const)
          for (const statement of rows) put(section, { ...meta, name: b.name, statement });
      }
      rank(files, {
        file,
        name: file,
        statements: fileStatements,
        totalMs: fileMs,
        timingContract,
      });
    }
    for (const row of files) put("heaviestFiles", row);
    for (const row of tests) put("heaviestTests", row);
    const json = openSync(path.join(scratch, "summary.json"), "w"),
      md = openSync(path.join(scratch, "summary.md"), "w");
    const copy = (file: string, fd: number) => {
      const source = openSync(file, "r"),
        buffer = Buffer.alloc(64 * 1024);
      try {
        let n: number;
        while ((n = readSync(source, buffer, 0, buffer.length, null)) > 0)
          writeSync(fd, buffer, 0, n);
      } finally {
        closeSync(source);
      }
    };
    try {
      writeSync(
        json,
        `{"schemaVersion":1,"files":${inputCount},"statements":${statements},"suspectsOnly":true,`,
      );
      writeSync(
        md,
        "# SQL profile summary\n\nSuspects are heuristics, not proofs. Counts include all buckets; product rankings exclude setup/unknown/late/after-file. Timings from different contracts are not comparable latency. Incomplete checkpoints may omit trailing work.\n",
      );
      sections.forEach((section, i) => {
        writeSync(json, `${i ? "," : ""}${JSON.stringify(section)}:[`);
        copy(path.join(scratch, `${section}.json`), json);
        writeSync(json, "]");
        writeSync(md, `\n## ${section}\n\n`);
        copy(path.join(scratch, `${section}.md`), md);
      });
      writeSync(json, "}\n");
    } finally {
      closeSync(json);
      closeSync(md);
    }
    for (const name of ["summary.json", "summary.md"])
      renameSync(path.join(scratch, name), path.join(dir, name));
    return { files: inputCount, statements };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
