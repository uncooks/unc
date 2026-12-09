import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import type { AgentConfig, RuntimeAdapterEntry } from "@/server/db/json-types";
import { RUNTIME_PROTOCOL_VERSION, runtimeAdapterTypeSchema } from "@/server/runtime/protocol";

export const effectiveFirstStartLaunchSpecSchema = z
  .object({
    version: z.literal(1),
    runtimeId: z.string().min(1),
    runtimeProtocolVersion: z.number().int().min(1).max(RUNTIME_PROTOCOL_VERSION),
    catalogHashVersion: z.literal(2),
    handshakeConnectionId: z.string().min(1).nullable(),
    handshakeConnectionSeq: z.number().int().nonnegative().nullable(),
    availableAdaptersHash: z.string().regex(/^[a-f0-9]{64}$/),
    adapterType: runtimeAdapterTypeSchema,
    model: z.string().min(1).max(256),
    effort: z.string().min(1).max(256).nullable(),
  })
  .strict();

export type EffectiveFirstStartLaunchSpec = z.infer<typeof effectiveFirstStartLaunchSpecSchema>;

export function canonicalJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, canonicalJson(nested)]),
    );
  }
  return value;
}

export async function canonicalSha256(value: JsonValue): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(canonicalJson(value)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function resolveEffectiveEffort(
  config: AgentConfig,
  availableAdapters: readonly RuntimeAdapterEntry[],
): string | null {
  const adapter = availableAdapters.find((entry) => entry.id === config.type);
  if (!adapter) throw new Error(`runtime no longer supports adapter ${config.type}`);
  const model = adapter.models.find((entry) => entry.id === config.model);
  if (!model) throw new Error(`runtime no longer supports model ${config.model}`);
  return config.effort && model.efforts?.includes(config.effort) ? config.effort : null;
}

export async function resolveEffectiveFirstStartLaunchSpec(input: {
  runtimeId: string;
  activeConnectionId: string | null;
  activeConnectionSeq: number | null;
  availableAdapters: readonly RuntimeAdapterEntry[];
  config: AgentConfig;
  compatibility?: EffectiveFirstStartLaunchSpec;
}): Promise<EffectiveFirstStartLaunchSpec> {
  const normalizedAdapters = [...input.availableAdapters]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((adapter) => ({
      id: adapter.id,
      name: adapter.name,
      models: [...adapter.models]
        .sort((left, right) => left.id.localeCompare(right.id))
        .map((model) => ({
          id: model.id,
          ...(model.contextLength === undefined ? {} : { contextLength: model.contextLength }),
          ...(model.outputLimit === undefined ? {} : { outputLimit: model.outputLimit }),
          ...(model.efforts === undefined ? {} : { efforts: [...model.efforts].sort() }),
        })),
    }));
  const effort = resolveEffectiveEffort(input.config, input.availableAdapters);
  const selectedAdapter = normalizedAdapters.find((adapter) => adapter.id === input.config.type);
  const selectedModel = selectedAdapter?.models.find((model) => model.id === input.config.model);
  const hashValue = {
    adapterType: input.config.type,
    model: selectedModel ?? null,
    effort,
  };
  return effectiveFirstStartLaunchSpecSchema.parse({
    version: 1,
    runtimeId: input.runtimeId,
    runtimeProtocolVersion: input.compatibility?.runtimeProtocolVersion ?? RUNTIME_PROTOCOL_VERSION,
    catalogHashVersion: 2,
    handshakeConnectionId: input.activeConnectionId,
    handshakeConnectionSeq: input.activeConnectionSeq,
    availableAdaptersHash: await canonicalSha256(hashValue),
    adapterType: input.config.type,
    model: input.config.model,
    effort,
  });
}

/** A live catalog may change without changing the committed argv selection. */
export function supportsEffectiveFirstStartLaunch(
  committed: EffectiveFirstStartLaunchSpec,
  availableAdapters: readonly RuntimeAdapterEntry[],
): boolean {
  const model = availableAdapters
    .find((adapter) => adapter.id === committed.adapterType)
    ?.models.find((model) => model.id === committed.model);
  return (
    model !== undefined &&
    (committed.effort === null || model.efforts?.includes(committed.effort) === true)
  );
}

/** Reconnect identity may change; effective launch semantics and capability snapshot may not. */
export function effectiveFirstStartLaunchMatches(
  committed: EffectiveFirstStartLaunchSpec,
  candidate: EffectiveFirstStartLaunchSpec,
): boolean {
  return (
    committed.runtimeId === candidate.runtimeId &&
    committed.availableAdaptersHash === candidate.availableAdaptersHash &&
    committed.adapterType === candidate.adapterType &&
    committed.model === candidate.model &&
    committed.effort === candidate.effort
  );
}

export function effectiveFirstStartLaunchSemantics(spec: EffectiveFirstStartLaunchSpec): JsonValue {
  return {
    version: spec.version,
    catalogHashVersion: spec.catalogHashVersion,
    runtimeId: spec.runtimeId,
    runtimeProtocolVersion: spec.runtimeProtocolVersion,
    availableAdaptersHash: spec.availableAdaptersHash,
    adapterType: spec.adapterType,
    model: spec.model,
    effort: spec.effort,
  };
}
