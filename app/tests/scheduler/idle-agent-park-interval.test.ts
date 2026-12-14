import { describe, expect, it } from "vitest";
import { DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS } from "@/server/engine/idle-agent-rest";
import * as runner from "@/server/scheduler/runner";

describe("idle-process runtime stage", () => {
  it("uses a TTL deadline without an independent process interval", () => {
    expect(DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS).toBe(120);
    expect(runner).not.toHaveProperty("startIdleAgentParkInterval");
    expect(runner).not.toHaveProperty("runSchedulerLoopTick");
  });
});
