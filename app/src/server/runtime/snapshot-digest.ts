import { createHash } from "node:crypto";

export interface ActiveAgentSnapshotDigestInput {
  agentId: string;
  executionGeneration?: number;
  spawnIncarnationId?: string;
  turnEpoch?: number;
  state: string;
  pid?: number | null;
  worktreePath?: string | null;
  pendingDeliveryIds?: readonly string[];
  deliveryDispositions?: readonly {
    id: string;
    disposition: "started" | "dropped";
  }[];
  errorType?: string;
  quotaResetTime?: string;
  providerCode?: string;
  errorMessage?: string;
}

export interface ActiveAgentsSnapshotOrderInput {
  streamEpoch: string;
  stateSequenceHighWater: number;
}

function encodeField(value: string | null | undefined): string {
  if (value === null || value === undefined) return "-";
  return `+${String(Buffer.byteLength(value, "utf8"))}:${value}`;
}

/**
 * Canonical ActiveAgents snapshot digest. Keep this byte-for-byte aligned with
 * `active_agents_snapshot_digest` in `runtime/src/wire.rs`; the cross-language parity gate is
 * `runtime/tests/fixtures/snapshot_digest_vectors.json`.
 */
export function activeAgentsSnapshotDigest(
  agents: readonly ActiveAgentSnapshotDigestInput[],
  order: ActiveAgentsSnapshotOrderInput,
): string {
  const sorted = [...agents].sort((a, b) =>
    Buffer.compare(Buffer.from(a.agentId, "utf8"), Buffer.from(b.agentId, "utf8")),
  );

  let encoded = "";
  encoded += encodeField(order.streamEpoch);
  encoded += encodeField(String(order.stateSequenceHighWater));
  for (const agent of sorted) {
    encoded += encodeField(agent.agentId);
    encoded += encodeField(String(agent.executionGeneration ?? 0));
    encoded += encodeField(agent.spawnIncarnationId);
    encoded += encodeField(agent.turnEpoch === undefined ? undefined : String(agent.turnEpoch));
    encoded += encodeField(agent.state);
    encoded += encodeField(
      agent.pid === null || agent.pid === undefined ? undefined : String(agent.pid),
    );
    encoded += encodeField(agent.worktreePath);
    const pendingDeliveryIds = agent.pendingDeliveryIds ?? [];
    encoded += encodeField(String(pendingDeliveryIds.length));
    for (const id of pendingDeliveryIds) encoded += encodeField(id);
    const deliveryDispositions = agent.deliveryDispositions ?? [];
    encoded += encodeField(String(deliveryDispositions.length));
    for (const disposition of deliveryDispositions) {
      encoded += encodeField(disposition.id);
      encoded += encodeField(disposition.disposition);
    }
    // Only an errored entry carries error fields.
    if (agent.state === "errored") {
      encoded += encodeField(agent.errorType);
      encoded += encodeField(agent.quotaResetTime);
      encoded += encodeField(agent.providerCode);
      encoded += encodeField(agent.errorMessage);
    }
  }

  return createHash("sha256").update(encoded, "utf8").digest("hex");
}
