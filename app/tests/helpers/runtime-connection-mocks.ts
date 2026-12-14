import { vi } from "vitest";
import type { SessionAuthority } from "@/server/runtime/session-authority";

type RuntimeConnectionModule = typeof import("@/server/runtime/connection");
type RuntimeConnectionOverrides = Partial<
  Pick<
    RuntimeConnectionModule,
    | "authorityForRuntime"
    | "isRuntimeConnected"
    | "registerStubRuntimeSocket"
    | "runtimeHasCapability"
    | "runtimeSocketOnAnotherReplica"
  >
>;

/** Mock a connected runtime with held authority and no host capabilities unless overridden. */
export function currentRuntimeConnectionMock(
  actual: RuntimeConnectionModule,
  overrides: RuntimeConnectionOverrides = {},
) {
  const authorityForRuntime = vi.fn((runtimeId: string): SessionAuthority => ({
    runtimeId,
    connectionId: `test:${runtimeId}`,
    activeConnectionSeq: 1,
    assertHeld: () => Promise.resolve(),
    runFenced: (db, mutate) => db.transaction(mutate),
  }));
  return {
    ...actual,
    authorityForRuntime,
    isRuntimeConnected: vi.fn(() => true),
    runtimeHasCapability: vi.fn(() => false),
    ...overrides,
  };
}
