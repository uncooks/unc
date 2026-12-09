import {
  type RuntimeInputValue,
  cloneInertInput,
  readOwnDataRecord,
  type InertInputLimits,
} from "@/server/task-state/inert-input";
import {
  decodeRunTransitionControls,
  decodeTaskStateProposalText,
  serializeTaskStateProposal,
  type TaskStateProposal,
} from "@/server/task-state/transition-input";
import { baseState } from "../lib/task-state/fixtures/state";
import { describe, expect, it, vi } from "vitest";
import { decodeTaskOwnerMutations } from "@/server/task-state/owner-mutations";
import { decodeTaskEffectIntents } from "@/server/task-state/effects/intents";

describe("task-state-transition-input", () => {
  function decodeProposal(input: RuntimeInputValue) {
    return decodeTaskStateProposalText(serializeTaskStateProposal(input as never));
  }

  function proposal(overrides: Partial<TaskStateProposal> = {}): TaskStateProposal {
    const state = baseState();
    const {
      revision: _revision,
      transitionId: _transitionId,
      phaseChangedAt: _phaseChangedAt,
      finishedAt: _finishedAt,
      pendingRuntimeInputEffectIds,
      ...product
    } = state;
    void _revision;
    void _transitionId;
    void _phaseChangedAt;
    void _finishedAt;
    return {
      ...product,
      baseRevision: state.revision,
      pendingRuntimeInputEffectIds,
      pendingRuntimeInputEffectIndexes: [],
      ...overrides,
    };
  }

  describe("strict task-state transition input decoding", () => {
    it.each([null, [], "options", 1])(
      "rejects non-record direct options before DB work: %j",
      (value) => {
        expect(() => serializeTaskStateProposal(value as never)).toThrow(/must be an object/);
      },
    );

    it("keeps direct and outer keys separate and rejects callback-era/unknown keys", () => {
      const proposedState = proposal();
      expect(() =>
        serializeTaskStateProposal({ proposedState, publish: vi.fn() } as never),
      ).toThrow(/unrecognized.*publish/);
      expect(() => decodeRunTransitionControls({ nextState: vi.fn() })).toThrow(
        /unrecognized.*nextState/,
      );
      expect(() => decodeRunTransitionControls({ surprise: true })).toThrow(
        /unrecognized.*surprise/,
      );
    });

    it("strictly rejects malformed and privilege-expanding owner mutations", () => {
      const proposedState = proposal();
      const invalid = [
        { ownerKind: "task", ownerId: "task", changes: { dormantReleasedAt: null } },
        { ownerKind: "agent", ownerId: "1", changes: { state: "idle" } },
        { ownerKind: "task", ownerId: null, changes: {} },
        { ownerKind: "task", ownerId: null, changes: { id: "foreign" } },
        { ownerKind: "mystery", ownerId: null, changes: { dormantReleasedAt: null } },
        { ownerKind: "task", ownerId: null, changes: { dormantReleasedAt: null }, extra: true },
      ];
      for (const mutation of invalid) {
        expect(() => decodeProposal({ proposedState, ownerMutations: [mutation] })).toThrow();
      }
    });

    it("requires exact expected-value keys and bounds PostgreSQL integer inputs", () => {
      const proposedState = proposal();
      expect(() =>
        decodeProposal({
          proposedState,
          ownerMutations: [
            {
              ownerKind: "task",
              ownerId: null,
              expected: { dormantReleasedAt: null },
              changes: { dormancyBlockedReason: "stale" },
            },
          ],
        }),
      ).toThrow(/expected keys must exactly match changes keys/);
      expect(() =>
        decodeProposal({
          proposedState,
          ownerMutations: [
            {
              ownerKind: "agent",
              ownerId: 2_147_483_648,
              expected: { executionGeneration: 0 },
              changes: { executionGeneration: 1 },
            },
          ],
        }),
      ).toThrow();
      expect(() =>
        decodeProposal({
          proposedState,
          ownerMutations: [
            {
              ownerKind: "agent",
              ownerId: 1,
              expected: { runningMs: Number.MAX_SAFE_INTEGER + 1 },
              changes: { runningMs: 1 },
            },
          ],
        }),
      ).toThrow();
      expect(() =>
        decodeProposal({ proposedState: { ...proposedState, cycle: 2_147_483_648 } }),
      ).toThrow();
    });

    it("round-trips bounded lifecycle-owner creation and refuses queue ownership", () => {
      const proposedState = proposal();
      const decoded = decodeProposal({
        proposedState,
        ownerMutations: [
          { ownerKind: "plan_cycle_claim", ownerId: 1 },
          {
            ownerKind: "plan_create",
            ownerId: "plan-exact",
            values: {
              content: "plan",
              approvalStatus: "pending",
              cycle: 1,
              revision: 1,
              isCurrent: true,
            },
          },
        ],
      });
      expect(decoded.ownerMutations).toHaveLength(2);
      for (const mutation of [
        {
          ownerKind: "queue",
          ownerId: "queue-exact",
          expected: { haltedAt: null },
          changes: { haltedAt: new Date() },
        },
        ...["queueId", "queuedAt", "queuePosition"].map((field) => ({
          ownerKind: "task",
          ownerId: null,
          expected: { [field]: null },
          changes: { [field]: null },
        })),
        { ownerKind: "scheduler_claim_create", ownerId: "claim-exact", values: {} },
      ]) {
        expect(() => decodeProposal({ proposedState, ownerMutations: [mutation] })).toThrow();
      }
    });

    it("covers first-spawn configuration, generation, and incarnation in canonical bytes", () => {
      const proposedState = proposal();
      const mutation = (model: string, incarnation: string) => ({
        ownerKind: "agent_create" as const,
        ownerId: 41,
        values: {
          runtimeId: "runtime-1",
          roleId: "role-1",
          executionRepo: { kind: "scratch" as const, projectId: "project-1", readOnly: false },
          executionProjectId: "project-1",
          executionGeneration: 7,
          state: "unknown" as const,
          agentConfig: { type: "claude" as const, model },
          worktreePath: "",
          branchName: "unc/task/coordinator",
          wireName: "coordinator",
          instanceIndex: 1,
          sessionId: null,
          turnIncarnationId: incarnation,
          turnEpoch: 0,
          promptSnapshot: null,
          promptSnapshotFingerprint: null,
        },
      });
      const first = serializeTaskStateProposal({
        proposedState,
        ownerMutations: [mutation("opus", "incarnation-a")],
      });
      expect(
        serializeTaskStateProposal({
          proposedState,
          ownerMutations: [mutation("sonnet", "incarnation-a")],
        }),
      ).not.toBe(first);
      expect(
        serializeTaskStateProposal({
          proposedState,
          ownerMutations: [mutation("opus", "incarnation-b")],
        }),
      ).not.toBe(first);
    });

    it("validates effect indexes and canonical retained ids", () => {
      expect(() =>
        decodeProposal({
          proposedState: proposal({ pendingRuntimeInputEffectIndexes: [0] }),
        }),
      ).toThrow(/out of range/);
      expect(() =>
        decodeProposal({
          proposedState: proposal({ pendingRuntimeInputEffectIndexes: [0] }),
          effects: [{ kind: "queue_hint", target: "q", payload: { queueId: "legacy-queue" } }],
        }),
      ).toThrow(/does not name a runtime_input/);
      expect(() =>
        decodeProposal({
          proposedState: proposal({ pendingRuntimeInputEffectIds: ["b", "a"] }),
        }),
      ).toThrow(/canonical/);
    });

    it("returns a frozen canonical proposal and preserves valid Date values", () => {
      const when = new Date("2026-01-02T03:04:05.000Z");
      const decoded = decodeProposal({
        proposedState: proposal(),
        ownerMutations: [
          {
            ownerKind: "task",
            ownerId: null,
            expected: { dormantReleasedAt: null },
            changes: { dormantReleasedAt: when },
          },
        ],
      });
      expect(Object.isFrozen(decoded)).toBe(true);
      expect(Object.isFrozen(decoded.proposedState)).toBe(true);
      expect(decoded.ownerMutations[0]).toMatchObject({ changes: { dormantReleasedAt: when } });
    });

    it("emits canonical key order and Date wire text and round-trips it exactly", () => {
      const when = new Date("2026-01-02T03:04:05.000Z");
      const text = serializeTaskStateProposal({
        proposedState: proposal(),
        ownerMutations: [
          {
            ownerKind: "task",
            ownerId: null,
            expected: { dormantReleasedAt: null },
            changes: { dormantReleasedAt: when },
          },
        ],
      });
      expect(text).toMatch(/^\{"effects":\[\],"ownerMutations":\[/);
      expect(text).toContain('"dormantReleasedAt":"2026-01-02T03:04:05.000Z"');
      expect(serializeTaskStateProposal(decodeTaskStateProposalText(text))).toBe(text);
    });

    it.each([
      ["whitespace", (text: string) => ` ${text}`],
      [
        "duplicate key",
        (text: string) => text.replace('{"effects":[]', '{"effects":[],"effects":[]'),
      ],
      [
        "envelope order",
        (text: string) => {
          const parsed = JSON.parse(text) as {
            effects: object;
            ownerMutations: object;
            proposedState: object;
          };
          return JSON.stringify({
            ownerMutations: parsed.ownerMutations,
            effects: parsed.effects,
            proposedState: parsed.proposedState,
          });
        },
      ],
      [
        "noncanonical number",
        (text: string) => text.replace('"baseRevision":1', '"baseRevision":1.0'),
      ],
    ])("rejects %s even when it has the same parsed JSON meaning", (_name, mutate) => {
      const canonical = serializeTaskStateProposal({ proposedState: proposal() });
      expect(() => decodeTaskStateProposalText(mutate(canonical))).toThrow(/exact canonical JSON/);
    });

    it("checks serialized UTF-8 bytes before JSON.parse", () => {
      const originalParse = JSON.parse;
      let parseCalls = 0;
      JSON.parse = (() => {
        parseCalls += 1;
        throw new Error("JSON.parse must not run");
      }) as typeof JSON.parse;
      try {
        expect(() => decodeTaskStateProposalText("x".repeat(2_000_001))).toThrow(/byte limit/);
        expect(() => decodeTaskStateProposalText("😀".repeat(600_000))).toThrow(/byte limit/);
      } finally {
        JSON.parse = originalParse;
      }
      expect(parseCalls).toBe(0);
    });
  });
});

describe("task-state-inert-input", () => {
  const limits = (overrides: Partial<InertInputLimits> = {}): InertInputLimits => ({
    maxValues: 100,
    maxDepth: 8,
    maxBytes: 100,
    ...overrides,
  });

  describe("task-state inert untrusted-input boundary", () => {
    it("rejects proxies and revoked proxies without executing any caller trap", () => {
      const traps = {
        get: vi.fn(() => {
          throw new Error("get ran");
        }),
        getOwnPropertyDescriptor: vi.fn(() => {
          throw new Error("descriptor ran");
        }),
        getPrototypeOf: vi.fn(() => {
          throw new Error("prototype ran");
        }),
        ownKeys: vi.fn(() => {
          throw new Error("keys ran");
        }),
      };
      const proxy = new Proxy({}, traps);
      expect(() => cloneInertInput(proxy, "input")).toThrow(/must not be a Proxy/);
      expect(() => readOwnDataRecord(proxy, "options", ["value"])).toThrow(/must not be a Proxy/);
      expect(Object.values(traps).every((trap) => trap.mock.calls.length === 0)).toBe(true);

      const revocable = Proxy.revocable({}, traps);
      revocable.revoke();
      expect(() => cloneInertInput(revocable.proxy, "input")).toThrow(/must not be a Proxy/);
      expect(() => readOwnDataRecord(revocable.proxy, "options", ["value"])).toThrow(
        /must not be a Proxy/,
      );
      expect(Object.values(traps).every((trap) => trap.mock.calls.length === 0)).toBe(true);
    });

    it("rejects accessors without invoking getters, including nested and array elements", () => {
      const getter = vi.fn(() => "secret");
      const top = Object.defineProperty({}, "value", { enumerable: true, get: getter });
      const nested = { child: top };
      const array = ["safe"];
      Object.defineProperty(array, "0", { enumerable: true, get: getter });
      for (const value of [top, nested, array]) {
        expect(() => cloneInertInput(value, "input")).toThrow(/data propert|data element/);
      }
      expect(getter).not.toHaveBeenCalled();
    });

    it("accepts only exact object/array/Date prototypes and rejects malformed data graphs", () => {
      class RecordLike {
        value = 1;
      }
      class ArrayLike extends Array<number> {}
      const cyclic: Record<string, object> = {};
      cyclic.self = cyclic;
      const invalidDate = new Date(Number.NaN);
      const decoratedDate = new Date(0);
      Object.defineProperty(decoratedDate, "extra", { value: 1, enumerable: true });
      expect(() => cloneInertInput(new RecordLike(), "input")).toThrow(/plain object/);
      expect(() => cloneInertInput(new ArrayLike(1), "input")).toThrow(/exact plain array/);
      expect(() => cloneInertInput(cyclic, "input")).toThrow(/cycles/);
      expect(() => cloneInertInput(invalidDate, "input")).toThrow(/valid Date/);
      expect(() => cloneInertInput(decoratedDate, "input")).toThrow(/Date properties/);

      const sparse = Array(1);
      const extra = [1];
      Object.defineProperty(extra, "extra", { value: true, enumerable: true });
      expect(() => cloneInertInput(sparse, "input")).toThrow(/dense/);
      expect(() => cloneInertInput(extra, "input")).toThrow(/extra/);
      const date = new Date("2026-01-02T03:04:05.000Z");
      const cloned = cloneInertInput({ date }, "input") as { date: Date };
      expect(cloned.date).not.toBe(date);
      expect(cloned.date.getTime()).toBe(date.getTime());
    });

    it("enforces aggregate value, depth, and UTF-8 byte budgets at their boundaries", () => {
      expect(cloneInertInput([true], "input", limits({ maxValues: 3 }))).toEqual([true]);
      expect(() => cloneInertInput([true], "input", limits({ maxValues: 2 }))).toThrow(
        /value limit/,
      );
      expect(cloneInertInput({ a: { b: null } }, "input", limits({ maxDepth: 2 }))).toEqual({
        a: { b: null },
      });
      expect(() => cloneInertInput({ a: { b: null } }, "input", limits({ maxDepth: 1 }))).toThrow(
        /nesting-depth/,
      );
      expect(cloneInertInput("😀", "input", limits({ maxBytes: 4 }))).toBe("😀");
      expect(() => cloneInertInput("😀", "input", limits({ maxBytes: 3 }))).toThrow(/UTF-8/);
      expect(() => cloneInertInput({ a: "😀", b: "😀" }, "input", limits({ maxBytes: 9 }))).toThrow(
        /UTF-8/,
      );
    });

    it("returns detached data so post-decode mutation cannot alter accepted input", () => {
      const input = { nested: { values: [1, 2] }, when: new Date(0) };
      const cloned = cloneInertInput(input, "input") as typeof input;
      input.nested.values[0] = 99;
      input.when.setUTCFullYear(2030);
      expect(cloned.nested.values).toEqual([1, 2]);
      expect(cloned.when.toISOString()).toBe("1970-01-01T00:00:00.000Z");
    });

    it("applies the same inert safety to standalone effect and mutation decoders", () => {
      const getter = vi.fn(() => "queue_hint");
      const effect = Object.defineProperty({}, "kind", { enumerable: true, get: getter });
      const mutation = Object.defineProperty({}, "ownerKind", { enumerable: true, get: getter });
      expect(() => decodeTaskEffectIntents([effect] as never)).toThrow(/data propert/);
      expect(() => decodeTaskOwnerMutations([mutation] as never)).toThrow(/data propert/);
      expect(getter).not.toHaveBeenCalled();

      const proxy = new Proxy({}, { get: getter });
      expect(() => decodeTaskEffectIntents([proxy] as never)).toThrow(/Proxy/);
      expect(() => decodeTaskOwnerMutations([proxy] as never)).toThrow(/Proxy/);
      expect(getter).not.toHaveBeenCalled();
    });

    it("does bounded incremental descriptor work for a far-larger plain object", () => {
      const input = Object.fromEntries(
        Array.from({ length: 100_000 }, (_, index) => [`key${String(index)}`, index]),
      );
      const originalDescriptor = Object.getOwnPropertyDescriptor;
      const originalDescriptors = Object.getOwnPropertyDescriptors;
      const originalKeys = Object.keys;
      let thrown: Error | undefined;
      let descriptorCalls = 0;
      let eagerDescriptorCalls = 0;
      let eagerKeyCalls = 0;
      Object.getOwnPropertyDescriptor = ((...args: Parameters<typeof originalDescriptor>) => {
        descriptorCalls += 1;
        return originalDescriptor(...args);
      }) as typeof Object.getOwnPropertyDescriptor;
      Object.getOwnPropertyDescriptors = ((...args: Parameters<typeof originalDescriptors>) => {
        eagerDescriptorCalls += 1;
        return originalDescriptors(...args);
      }) as typeof Object.getOwnPropertyDescriptors;
      Object.keys = (...args: Parameters<typeof originalKeys>) => {
        eagerKeyCalls += 1;
        return originalKeys(...args);
      };
      try {
        cloneInertInput(input, "input");
      } catch (error) {
        if (error instanceof Error) thrown = error;
      } finally {
        Object.getOwnPropertyDescriptor = originalDescriptor;
        Object.getOwnPropertyDescriptors = originalDescriptors;
        Object.keys = originalKeys;
      }
      expect(thrown?.message).toMatch(/4,?000 value limit/);
      expect(descriptorCalls).toBeGreaterThan(1_000);
      expect(descriptorCalls).toBeLessThanOrEqual(4_000);
      expect(eagerDescriptorCalls).toBe(0);
      expect(eagerKeyCalls).toBe(0);
    });

    it("rejects huge sparse and dense arrays from length before scanning their elements", () => {
      const arrays = [Array(10_000_000), Array.from({ length: 100_000 }, () => null)];
      for (const input of arrays) {
        const originalDescriptor = Object.getOwnPropertyDescriptor;
        const originalOwnKeys = Reflect.ownKeys;
        let thrown: Error | undefined;
        const descriptorCalls: Parameters<typeof Object.getOwnPropertyDescriptor>[] = [];
        let ownKeyCalls = 0;
        Object.getOwnPropertyDescriptor = ((...args: Parameters<typeof originalDescriptor>) => {
          descriptorCalls.push(args);
          return originalDescriptor(...args);
        }) as typeof Object.getOwnPropertyDescriptor;
        Reflect.ownKeys = (...args: Parameters<typeof originalOwnKeys>) => {
          ownKeyCalls += 1;
          return originalOwnKeys(...args);
        };
        try {
          cloneInertInput(input, "input");
        } catch (error) {
          if (error instanceof Error) thrown = error;
        } finally {
          Object.getOwnPropertyDescriptor = originalDescriptor;
          Reflect.ownKeys = originalOwnKeys;
        }
        expect(thrown?.message).toMatch(/4,?000 value limit/);
        expect(descriptorCalls).toEqual([[input, "length"]]);
        expect(ownKeyCalls).toBe(0);
      }
    });
  });
});
