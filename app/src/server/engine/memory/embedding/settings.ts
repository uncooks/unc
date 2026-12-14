// Per-project memory settings: defaults + merge helper.
// `MemorySettings` is stored as nullable JSONB on `projects.memory_settings`.
// All callers use `resolveMemorySettings(stored)` to get a fully-populated
// settings object — `null` (first use) or a partial (pre-migration rows) both
// return the code defaults.
import type { MemorySettings, StoredMemorySettings } from "@/server/db/json-types";
import {
  embeddingConfig,
  ALLOWED_EMBED_MODELS,
  DEFAULT_SEARCH_MAX_RESULTS,
  DEFAULT_SEARCH_FLOOR_PERCENTILE,
  DEFAULT_RRF_WEIGHTS,
  DEFAULT_RRF_K,
  DEFAULT_SEARCH_MODE,
} from "./config";

export interface MemoryWriteSettingsSnapshot {
  version: 1;
  related: {
    threshold: number;
    maxSuggestions: number;
    ranker: "cosine" | "pagerank";
  };
  concepts: {
    knnK: number;
    edgeMin: number;
  };
  chunk: {
    minWords: number;
    skipKinds: string[];
    blacklist: string[];
  };
  embed: {
    model: string;
  };
}

function normalizedStringSet(values: readonly string[], caseInsensitive = false): string[] {
  const normalized = caseInsensitive ? values.map((value) => value.toLowerCase()) : values;
  return [...new Set(normalized)].sort();
}

export function defaultMemorySettings(): MemorySettings {
  return {
    related: {
      threshold: embeddingConfig.related.threshold,
      maxSuggestions: embeddingConfig.related.maxSuggestions,
      ranker: embeddingConfig.related.ranker,
    },
    concepts: {
      resolution: embeddingConfig.concepts.resolution,
      knnK: embeddingConfig.concepts.knnK,
      edgeMin: embeddingConfig.concepts.edgeMin,
      seed: embeddingConfig.concepts.seed,
    },
    chunk: {
      minWords: embeddingConfig.chunk.minWords,
      skipKinds: [...embeddingConfig.chunk.skipKinds],
      blacklist: [...embeddingConfig.chunk.blacklist],
    },
    embed: {
      model: ALLOWED_EMBED_MODELS[0],
    },
    indexedWith: null,
    search_resolvedEpsilon: null,
    search_maxResults: DEFAULT_SEARCH_MAX_RESULTS,
    search_floorPercentile: DEFAULT_SEARCH_FLOOR_PERCENTILE,
    search_resolvedFloor: null,
    search_mode: DEFAULT_SEARCH_MODE,
    search_rrfWeights: { ...DEFAULT_RRF_WEIGHTS },
    search_rrfK: DEFAULT_RRF_K,
    search_resolvedRrfFloor: null,
  };
}

/**
 * Merge stored settings (from the DB column) over the defaults. `null` input
 * (column is NULL) returns the full defaults. Deep-merges each section so a
 * column value that only has some fields still inherits the rest.
 */
export function resolveMemorySettings(
  stored: StoredMemorySettings | null | undefined,
): MemorySettings {
  const def = defaultMemorySettings();
  if (!stored) return def;
  return {
    related: {
      threshold: stored.related?.threshold ?? def.related.threshold,
      maxSuggestions: stored.related?.maxSuggestions ?? def.related.maxSuggestions,
      ranker: stored.related?.ranker ?? def.related.ranker,
    },
    concepts: {
      resolution: stored.concepts?.resolution ?? def.concepts.resolution,
      knnK: stored.concepts?.knnK ?? def.concepts.knnK,
      edgeMin: stored.concepts?.edgeMin ?? def.concepts.edgeMin,
      seed: stored.concepts?.seed ?? def.concepts.seed,
    },
    chunk: {
      minWords: stored.chunk?.minWords ?? def.chunk.minWords,
      skipKinds: stored.chunk?.skipKinds ?? def.chunk.skipKinds,
      blacklist: stored.chunk?.blacklist ?? def.chunk.blacklist,
    },
    embed: {
      model: stored.embed?.model ?? def.embed.model,
    },
    indexedWith: stored.indexedWith
      ? {
          minWords: stored.indexedWith.minWords,
          skipKinds: stored.indexedWith.skipKinds,
          blacklist: stored.indexedWith.blacklist ?? [],
          model: stored.indexedWith.model,
        }
      : null,
    search_resolvedEpsilon: stored.search_resolvedEpsilon ?? null,
    search_maxResults: stored.search_maxResults ?? def.search_maxResults,
    search_floorPercentile: stored.search_floorPercentile ?? def.search_floorPercentile,
    search_resolvedFloor: stored.search_resolvedFloor ?? null,
    search_mode: stored.search_mode ?? def.search_mode,
    search_rrfWeights: {
      title: stored.search_rrfWeights?.title ?? def.search_rrfWeights.title,
      chunkLexical: stored.search_rrfWeights?.chunkLexical ?? def.search_rrfWeights.chunkLexical,
      embedding: stored.search_rrfWeights?.embedding ?? def.search_rrfWeights.embedding,
    },
    search_rrfK: stored.search_rrfK ?? def.search_rrfK,
    search_resolvedRrfFloor: stored.search_resolvedRrfFloor ?? null,
  };
}

/**
 * Canonical snapshot of settings that can change an incremental memory index
 * or its post-write suggestions. Search calibration, caches, and full-reindex
 * bookkeeping do not affect either result and are deliberately absent.
 */
export function memoryWriteSettingsSnapshot(settings: MemorySettings): MemoryWriteSettingsSnapshot {
  return {
    version: 1,
    related: {
      threshold: settings.related.threshold,
      maxSuggestions: settings.related.maxSuggestions,
      ranker: settings.related.ranker ?? embeddingConfig.related.ranker,
    },
    concepts: {
      knnK: settings.concepts.knnK,
      edgeMin: settings.concepts.edgeMin,
    },
    chunk: {
      minWords: settings.chunk.minWords,
      skipKinds: normalizedStringSet(settings.chunk.skipKinds),
      blacklist: normalizedStringSet(settings.chunk.blacklist, true),
    },
    embed: {
      model: settings.embed.model,
    },
  };
}

/** Stable equality token for a canonical memory-write settings snapshot. */
export function memoryWriteSettingsDigest(settings: MemorySettings): string {
  return JSON.stringify(memoryWriteSettingsSnapshot(settings));
}

/** Whether a recorded full-index generation uses the current model/chunk inputs. */
export function memoryIndexGenerationMatchesSettings(settings: MemorySettings): boolean {
  if (settings.indexedWith === null) return true;
  return (
    JSON.stringify({
      minWords: settings.indexedWith.minWords,
      skipKinds: normalizedStringSet(settings.indexedWith.skipKinds),
      blacklist: normalizedStringSet(settings.indexedWith.blacklist, true),
      model: settings.indexedWith.model,
    }) ===
    JSON.stringify({
      minWords: settings.chunk.minWords,
      skipKinds: normalizedStringSet(settings.chunk.skipKinds),
      blacklist: normalizedStringSet(settings.chunk.blacklist, true),
      model: settings.embed.model,
    })
  );
}
