import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseInboundFromRuntime, RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";

const corpusSchema = z
  .array(
    z.object({
      v: z.number(),
      kind: z.literal("signal"),
      signalId: z.string(),
      signal: z.object({ type: z.string() }).catchall(z.unknown()),
    }),
  )
  .nonempty();

function readCorpus(name: string) {
  const fixture = new URL(`../../../runtime/tests/fixtures/${name}.json`, import.meta.url);
  return corpusSchema.parse(JSON.parse(readFileSync(fixture, "utf8")));
}

const original = readCorpus("protocol_signals");
const redacted = readCorpus("protocol_signals_redacted");

describe("Rust redacted signal corpus", () => {
  it("parses every sanitized frame through the strict wire schema", () => {
    const variants = new Set<string>();
    for (const entry of redacted) {
      const parsed = parseInboundFromRuntime(JSON.stringify(entry));
      expect(parsed.v).toBe(RUNTIME_PROTOCOL_VERSION);
      expect(parsed.kind).toBe("signal");
      if (parsed.kind !== "signal") throw new Error("Expected a signal fixture");
      variants.add(parsed.signal.type);
    }
    expect(variants.has("Handshake")).toBe(true);
    expect(variants.has("ActiveAgents")).toBe(true);
    expect(variants.has("PtyOutput")).toBe(true);
    expect(variants.has("AgentStateChanged")).toBe(true);
  });

  it("preserves transport identity, admission frames and execution authority", () => {
    expect(redacted).toHaveLength(original.length);
    for (const [index, entry] of original.entries()) {
      const sanitized = redacted[index];
      if (!sanitized) throw new Error(`Missing redacted frame ${index}`);
      const { signal, ...transport } = entry;
      const { signal: sanitizedSignal, ...sanitizedTransport } = sanitized;
      expect(sanitizedTransport).toEqual(transport);
      for (const key of [
        "type",
        "agentId",
        "executionGeneration",
        "spawnIncarnationId",
        "streamEpoch",
        "stateSequence",
        "turnEpoch",
        "responseId",
      ]) {
        expect(sanitizedSignal[key], `${signal.type}.${key}`).toEqual(signal[key]);
      }
      if (signal.type === "Handshake" || signal.type === "ActiveAgents") {
        expect(sanitizedSignal).toEqual(signal);
      }
    }
  });

  it("replaces message text and decoded artifact content", () => {
    for (const type of ["AgentMessage", "AgentArtifact"]) {
      const source = original.find((entry) => entry.signal.type === type)?.signal;
      const sanitized = redacted.find((entry) => entry.signal.type === type)?.signal;
      if (!source || !sanitized) throw new Error(`Missing ${type} fixture`);
      const key = type === "AgentMessage" ? "text" : "contents";
      const sourceText = z.string().parse(source[key]);
      const sanitizedText = z.string().parse(sanitized[key]);
      expect(sanitizedText).not.toBe(sourceText);
      const decoded =
        type === "AgentArtifact"
          ? Buffer.from(sanitizedText, "base64").toString("utf8")
          : sanitizedText;
      expect(decoded).toMatch(/^(\[redacted\])+$/);
    }
  });

  it("preserves the resource sample on the working state report", () => {
    const source = original.find((entry) => entry.signal.type === "AgentStateChanged");
    const sanitized = redacted.find((entry) => entry.signal.type === "AgentStateChanged");
    if (!source || !sanitized) throw new Error("Missing AgentStateChanged fixture");
    expect(source.signal).toMatchObject({ rssBytes: 432_013_312, cpuPercent: 37.5 });
    expect(parseInboundFromRuntime(JSON.stringify(sanitized))).toMatchObject({
      signal: { rssBytes: source.signal.rssBytes, cpuPercent: source.signal.cpuPercent },
    });
  });
});
