import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  PENDING_AGENT_INPUT_MAX_PAYLOAD_BYTES,
  assertPendingAgentInputPayload,
  pendingAgentInputPayloadBytes,
  pendingAgentInputPayloadSchema,
} from "@/lib/pending-agent-input";

/**
 * One writer, and `unc/no-pending-input-insert-outside-helper` keeps it that
 * way. The helper writes the outbox row and its `SystemInput` in one
 * transaction, so a second insert site would be a queued input an agent reads
 * with nothing in the transcript to show for it.
 */
const EXPECTED_WRITERS = new Map([["server/engine/pending-input-insert.ts", 1]]);

function sourceFiles(root: string): string[] {
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(root, entry.name);
    if (entry.isDirectory()) return sourceFiles(absolute);
    return entry.name.endsWith(".ts") ? [absolute] : [];
  });
}

describe("pending-agent-input writer contract", () => {
  it("keeps every production insert in the shared no-truncation validator inventory", () => {
    const srcRoot = path.join(process.cwd(), "src");
    const observed = new Map<string, number>();
    for (const file of sourceFiles(srcRoot)) {
      const source = fs.readFileSync(file, "utf8");
      const inserts = source.match(/\.insert\(pendingAgentInputs\)/g)?.length ?? 0;
      if (inserts === 0) continue;
      const guarded =
        source.match(
          /\.insert\(pendingAgentInputs\)[\s\S]{0,160}?\.values\(\s*validatedPendingAgentInput\(/g,
        )?.length ?? 0;
      expect(guarded, path.relative(srcRoot, file)).toBe(inserts);
      observed.set(path.relative(srcRoot, file), inserts);
    }
    expect(observed).toEqual(EXPECTED_WRITERS);
  });

  it("measures UTF-8 bytes and rejects one byte over the 256 KiB cap", () => {
    const exact = `${"a".repeat(PENDING_AGENT_INPUT_MAX_PAYLOAD_BYTES - 4)}😀`;
    const oversized = `${exact}b`;
    expect(pendingAgentInputPayloadBytes(exact)).toBe(PENDING_AGENT_INPUT_MAX_PAYLOAD_BYTES);
    expect(() => {
      assertPendingAgentInputPayload(exact);
    }).not.toThrow();
    expect(() => {
      assertPendingAgentInputPayload(oversized);
    }).toThrow(RangeError);
    expect(pendingAgentInputPayloadSchema.safeParse(oversized).success).toBe(false);
    expect(oversized.endsWith("b")).toBe(true);
  });
});
