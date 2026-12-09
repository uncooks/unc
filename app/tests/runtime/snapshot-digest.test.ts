import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { activeAgentSnapshotSchema } from "@/server/runtime/protocol";
import { activeAgentsSnapshotDigest } from "@/server/runtime/snapshot-digest";

const snapshotDigestVectorSchema = z
  .object({
    name: z.string(),
    agents: z.array(activeAgentSnapshotSchema),
    streamEpoch: z.uuid(),
    stateSequenceHighWater: z.number().int().nonnegative(),
    canonicalEncoding: z.string(),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

const fixturePath = fileURLToPath(
  new URL("../../../runtime/tests/fixtures/snapshot_digest_vectors.json", import.meta.url),
);
const vectors = z
  .array(snapshotDigestVectorSchema)
  .parse(JSON.parse(readFileSync(fixturePath, "utf8")));

describe("activeAgentsSnapshotDigest cross-language parity", () => {
  it.each(vectors)("matches Rust vector: $name", (vector) => {
    expect(
      activeAgentsSnapshotDigest(vector.agents, {
        streamEpoch: vector.streamEpoch,
        stateSequenceHighWater: vector.stateSequenceHighWater,
      }),
    ).toBe(vector.digest);
  });

  it("binds an empty inventory to its stream barrier", () => {
    expect(
      activeAgentsSnapshotDigest([], {
        streamEpoch: "00000000-0000-4000-8000-000000000001",
        stateSequenceHighWater: 0,
      }),
    ).toBe("f9cba51c9f1019d10445d12812d593cc76127d6958c5a33548e90a6299f56fcd");
  });

  it("binds pending delivery ids and dispositions in runtime order", () => {
    expect(
      activeAgentsSnapshotDigest(
        [
          {
            agentId: "1",
            state: "idle",
            pendingDeliveryIds: [
              "00000000-0000-4000-8000-000000000101",
              "00000000-0000-4000-8000-000000000102",
            ],
            deliveryDispositions: [
              { id: "00000000-0000-4000-8000-000000000103", disposition: "started" },
              { id: "00000000-0000-4000-8000-000000000104", disposition: "dropped" },
            ],
          },
        ],
        {
          streamEpoch: "00000000-0000-4000-8000-000000000006",
          stateSequenceHighWater: 4,
        },
      ),
    ).toBe("c8acf03c1de616c20065b4368c01779ad73b973643abbc7cbf58f6073f16d294");
  });
});
