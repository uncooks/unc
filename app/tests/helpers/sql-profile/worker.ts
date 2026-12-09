import { requireProfileValue } from "./context";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync, renameSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { PGlite } from "@electric-sql/pglite";
import { appSecretDecryptObserver } from "@/server/app-secrets/decrypt-observer";
import { ProfileCollector, tupleHash } from "./core";
import {
  newProfileRuntime,
  profileRuntime,
  setProfileRuntime,
  type ProfileScope,
  type ProfileToken,
} from "./context";
import pg from "pg";
import { installPostgresProfiler } from "./postgres";
import { installPgliteProfiler } from "./pglite";

const key = Symbol.for("unc.sql-profile.worker.v1");
interface Worker {
  installed: Set<typeof PGlite | typeof pg.Client>;
  restores: (() => void)[];
  collectors: Set<ProfileCollector>;
  checkpoints: Map<ProfileCollector, number>;
  after: ProfileCollector;
  exit: () => void;
  observer?: () => void;
  dir: string;
  runId: string;
  workerId: string;
}
const registry = globalThis as typeof globalThis & { [key]?: Worker };
export function profileOutputDir(): string {
  const dir = path.resolve(
    process.env.UNC_SQL_PROFILE_DIR ??
      path.join(os.tmpdir(), "unc-sql-profile", process.env.UNC_SQL_PROFILE_RUN_ID ?? "adhoc"),
  );
  if (process.env.UNC_TEST_RUN_DIR) {
    const rejectNested = (base: string, output: string) => {
      const relative = path.relative(base, output);
      if (
        relative === "" ||
        (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
      )
        throw new Error("SQL profile output must not be inside UNC_TEST_RUN_DIR");
    };
    rejectNested(path.resolve(process.env.UNC_TEST_RUN_DIR), dir);
    mkdirSync(dir, { recursive: true });
    rejectNested(realpathSync(process.env.UNC_TEST_RUN_DIR), realpathSync(dir));
  }
  return dir;
}
export function checkpoint(collector: ProfileCollector, force = false): void {
  const worker = registry[key];
  if (!worker) return;
  const now = performance.now();
  if (!force && now - (worker.checkpoints.get(collector) ?? -Infinity) < 2000) return;
  const name = `${worker.workerId}-${collector.data.attemptId}-${tupleHash(collector.data.file).slice(0, 12)}.json`;
  const dest = path.join(worker.dir, name),
    temp = `${dest}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(collector.data));
  renameSync(temp, dest);
  worker.checkpoints.set(collector, now);
}
function lane(): string {
  return process.env.UNC_REQUIRE_POSTGRES === "1" ? "postgres" : "pglite";
}
function setTiming(collector: ProfileCollector): ProfileCollector {
  if (lane() === "postgres") collector.data.timingContract = "pg-driver-round-trip";
  return collector;
}
export function installProfileWorker(): void {
  let worker = registry[key];
  if (!worker) {
    const runId = process.env.UNC_SQL_PROFILE_RUN_ID ?? randomUUID(),
      workerId = `${process.pid}-${process.env.VITEST_POOL_ID ?? "0"}`;
    const after = setTiming(
      new ProfileCollector({
        runId,
        workerId,
        attemptId: randomUUID(),
        file: "(worker after-file)",
        lane: lane(),
      }),
    );
    worker = {
      installed: new Set(),
      restores: [],
      collectors: new Set(),
      checkpoints: new Map(),
      after,
      exit: () => {
        /* Assigned before listener registration. */
      },
      observer: appSecretDecryptObserver.current,
      dir: profileOutputDir(),
      runId,
      workerId,
    };
    registry[key] = worker;
    mkdirSync(worker.dir, { recursive: true });
    const runtime = newProfileRuntime((scope?: ProfileScope) => {
      const token = scope?.token;
      const collector = token?.collector ?? runtime.current;
      if (!collector) return undefined;
      if (collector.closed)
        return {
          collector: after,
          bucket: after.bucket(
            `${collector.data.attemptId}:${token?.bucket.id ?? "unknown"}`,
            token?.bucket.name ?? "unknown",
            "after-file",
            collector.data.file,
          ),
        };
      if (token?.ended.value)
        return {
          collector,
          bucket: collector.bucket(
            `late:${token.bucket.id}`,
            token.bucket.name,
            "late",
            collector.data.file,
          ),
        };
      return {
        collector,
        bucket: token
          ? collector.bucket(token.bucket.id, token.bucket.name, token.bucket.kind)
          : collector.bucket("unknown", "file-level/unknown", "unknown"),
      };
    });
    setProfileRuntime(runtime);
    appSecretDecryptObserver.current = () => {
      const target = runtime.route(runtime.als.getStore());
      if (target) target.bucket.decrypts++;
    };
    const owner = worker;
    worker.exit = () => {
      for (const c of owner.collectors) checkpoint(c, true);
      if (after.data.buckets.length) {
        after.data.complete = true;
        checkpoint(after, true);
      }
    };
    process.on("exit", worker.exit);
  }
  // Module isolation may load a distinct driver constructor; each identity is patched once.
  if (lane() === "postgres") {
    if (!worker.installed.has(pg.Client)) {
      worker.installed.add(pg.Client);
      worker.restores.push(installPostgresProfiler());
    }
  } else if (!worker.installed.has(PGlite)) {
    worker.installed.add(PGlite);
    worker.restores.push(installPgliteProfiler());
  }
}
export function openProfileFile(file: string): ProfileCollector {
  installProfileWorker();
  const worker = requireProfileValue(registry[key]);
  const collector = setTiming(
    new ProfileCollector({
      runId: worker.runId,
      workerId: worker.workerId,
      attemptId: randomUUID(),
      file,
      lane: lane(),
    }),
  );
  worker.collectors.add(collector);
  requireProfileValue(profileRuntime()).current = collector;
  return collector;
}
export function profileToken(
  collector: ProfileCollector,
  id: string,
  name: string,
  kind: "test" | "setup",
): ProfileToken {
  collector.bucket(id, name, kind);
  return { collector, bucket: { id, name, kind }, ended: { value: false } };
}
export function closeProfileFile(collector: ProfileCollector): void {
  collector.close();
  checkpoint(collector, true);
  collector.data.buckets.length = 0;
  const worker = requireProfileValue(registry[key]);
  worker.collectors.delete(collector);
  worker.checkpoints.delete(collector);
  if (profileRuntime()?.current === collector)
    requireProfileValue(profileRuntime()).current = undefined;
  if (worker.after.data.buckets.length) checkpoint(worker.after, true);
}
export function restoreProfileWorker(): void {
  const worker = registry[key];
  if (!worker) return;
  worker.exit();
  for (const restore of worker.restores.reverse()) restore();
  process.off("exit", worker.exit);
  appSecretDecryptObserver.current = worker.observer;
  profileRuntime()?.als.disable();
  setProfileRuntime(undefined);
  registry[key] = undefined;
}
