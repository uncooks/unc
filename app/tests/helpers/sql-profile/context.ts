import { AsyncLocalStorage } from "node:async_hooks";
import type { ProfileBucket, ProfileCollector } from "./core";

export interface ProfileToken {
  readonly collector: ProfileCollector;
  readonly bucket: Pick<ProfileBucket, "id" | "name" | "kind">;
  readonly ended: { value: boolean };
}
export interface ProfileScope {
  readonly token: ProfileToken;
  readonly origin?: readonly string[];
  readonly entry?: string;
}
export interface ProfileRuntime {
  als: AsyncLocalStorage<ProfileScope>;
  current?: ProfileCollector;
  route: (
    scope?: ProfileScope,
  ) => { collector: ProfileCollector; bucket: ProfileBucket } | undefined;
}
const key = Symbol.for("unc.sql-profile.context.v1");
const globals = globalThis as typeof globalThis & { [key]?: ProfileRuntime };
export function profileRuntime(): ProfileRuntime | undefined {
  return globals[key];
}
export function setProfileRuntime(runtime: ProfileRuntime | undefined): void {
  globals[key] = runtime;
}
export function newProfileRuntime(route: ProfileRuntime["route"]): ProfileRuntime {
  return { als: new AsyncLocalStorage<ProfileScope>(), route };
}

/** Explicit fixture boundary. No profiler means a direct call, with no ALS allocation. */
export function withSqlProfileSetup<T>(name: string, run: () => T): T {
  const runtime = profileRuntime();
  if (!runtime) return run();
  const parent = runtime.als.getStore();
  const target = runtime.route(parent);
  if (!target) return run();
  // Closed and late origins preserve their owning destination.
  if (target.bucket.kind === "after-file" || target.bucket.kind === "late") return run();
  const bucket = target.collector.bucket(`setup:${name}`, name, "setup");
  const token: ProfileToken = {
    collector: target.collector,
    bucket: { id: bucket.id, name: bucket.name, kind: bucket.kind },
    ended: parent?.token.ended ?? { value: false },
  };
  return runtime.als.run({ token }, run);
}

export function withSqlProfileDatabase<T extends { pglite: { waitReady: Promise<void> } }>(
  run: () => Promise<T>,
): Promise<T> {
  const runtime = profileRuntime();
  if (!runtime) return run();
  return withSqlProfileSetup("createTestDatabase", async () => {
    const target = runtime.route(runtime.als.getStore());
    const start = performance.now();
    try {
      const result = await run();
      await result.pglite.waitReady;
      return result;
    } finally {
      if (target) {
        const fixed = target.collector.data.fixedCost,
          ms = performance.now() - start;
        if (fixed.firstDbMs === null) fixed.firstDbMs = ms;
        else {
          fixed.resetMs.count++;
          fixed.resetMs.totalMs += ms;
        }
      }
    }
  });
}

export function requireProfileValue<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error("Missing SQL profiler state");
  return value;
}

/** Preserve the fixture signature while scoping its entire synchronous/async invocation. */
// oxlint-disable-next-line typescript/no-restricted-types -- A transparent generic argument tuple accepts arbitrary caller types without widening to any.
export function sqlProfileFixture<Args extends unknown[], Result>(
  name: string,
  run: (...args: Args) => Result,
): (...args: Args) => Result {
  return (...args) => withSqlProfileSetup(name, () => run(...args));
}
