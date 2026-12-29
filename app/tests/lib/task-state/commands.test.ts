import { describe, expect, it } from "vitest";
import {
  classifyCommandReplay,
  commandIdSchema,
  commandIngressEnum,
  commandIngressSchema,
  commandReplayOutcomeEnum,
  commandScopeEnum,
} from "@/lib/task-state/commands";
import { TRANSITION_ULID } from "./fixtures/state";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

describe("frozen vocabularies", () => {
  it("ingress vocabulary", () => {
    expect(commandIngressEnum).toEqual([
      "browser",
      "git_webhook",
      "integration",
      "slack",
      "mcp_agent",
      "scheduler",
      "effect_callback",
      "runtime_signal",
      "active_agents_reconcile",
      "projection_repair",
    ]);
  });

  it("scope vocabulary", () => {
    expect(commandScopeEnum).toEqual(["task", "project", "provider", "global"]);
  });

  it("replay outcome vocabulary", () => {
    expect(commandReplayOutcomeEnum).toEqual([
      "fresh",
      "recorded_replay",
      "payload_mismatch_rejected",
    ]);
  });

  it.each(commandIngressEnum)("ingress %s parses", (member) => {
    expect(commandIngressSchema.parse(member)).toBe(member);
  });

  it("rejects an ingress outside its vocabulary", () => {
    expect(commandIngressSchema.safeParse("carrier_pigeon").success).toBe(false);
  });
});

describe("classifyCommandReplay", () => {
  it("no stored row is fresh", () => {
    expect(classifyCommandReplay(null, { payloadHash: HASH_A })).toBe("fresh");
  });

  it("a stored row with the same payload hash is a recorded replay", () => {
    expect(classifyCommandReplay({ payloadHash: HASH_A }, { payloadHash: HASH_A })).toBe(
      "recorded_replay",
    );
  });

  it("a stored row with a different payload hash is rejected, never returned", () => {
    expect(classifyCommandReplay({ payloadHash: HASH_A }, { payloadHash: HASH_B })).toBe(
      "payload_mismatch_rejected",
    );
  });

  it("recognizes a matching creation receipt as a replay", () => {
    const receipt = { taskId: "task-1", payloadHash: HASH_A };
    expect(classifyCommandReplay(receipt, { payloadHash: HASH_A })).toBe("recorded_replay");
  });

  it("rejects a creation receipt with a different payload", () => {
    const receipt = { taskId: "task-1", payloadHash: HASH_A };
    expect(classifyCommandReplay(receipt, { payloadHash: HASH_B })).toBe(
      "payload_mismatch_rejected",
    );
  });

  it.each(commandReplayOutcomeEnum)("%s is a reachable outcome", (outcome) => {
    const reachable = [
      classifyCommandReplay(null, { payloadHash: HASH_A }),
      classifyCommandReplay({ payloadHash: HASH_A }, { payloadHash: HASH_A }),
      classifyCommandReplay({ payloadHash: HASH_A }, { payloadHash: HASH_B }),
    ];
    expect(reachable).toContain(outcome);
  });

  it("is total over every stored/incoming hash pairing", () => {
    for (const stored of [null, { payloadHash: HASH_A }, { payloadHash: HASH_B }]) {
      for (const incoming of [{ payloadHash: HASH_A }, { payloadHash: HASH_B }]) {
        expect(commandReplayOutcomeEnum).toContain(classifyCommandReplay(stored, incoming));
      }
    }
  });
});

describe("creation receipt replay", () => {
  const receipt = { taskId: "task-1", payloadHash: HASH_A };

  it("recognizes a duplicate create", () => {
    expect(classifyCommandReplay(receipt, { payloadHash: HASH_A })).toBe("recorded_replay");
  });

  it("rejects a create replayed with a different payload", () => {
    expect(classifyCommandReplay(receipt, { payloadHash: HASH_B })).toBe(
      "payload_mismatch_rejected",
    );
  });
});

describe("commandIdSchema", () => {
  it.each([
    ["a client ULID", TRANSITION_ULID],
    ["a Slack event id", "Ev08K3M2QX"],
    ["a composite Slack tuple", "T01/C02/1712345678.000200/approve_plan"],
    ["a git delivery UUID", "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0"],
  ] as const)("accepts %s", (_name, id) => {
    expect(commandIdSchema.parse(id)).toBe(id);
  });

  it("rejects an empty command id", () => {
    expect(commandIdSchema.safeParse("").success).toBe(false);
  });

  it("rejects an absurdly long command id", () => {
    expect(commandIdSchema.safeParse("x".repeat(513)).success).toBe(false);
  });
});
