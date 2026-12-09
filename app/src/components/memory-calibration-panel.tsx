"use client";
import { PendingIcon } from "@/components/ui/pending-icon";

import { errorText } from "@/lib/error-text";
import { useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { AlertCircle, CheckCircle2, ChevronRight, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { SettingsFormActions, SettingsLoading, SettingsRow } from "@/components/ui/settings";
import { Slider } from "@/components/ui/slider";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

// Allowed embed models — must stay in sync with ALLOWED_EMBED_MODELS in config.ts.
// Duplicated here to avoid a server-only import in a "use client" component.
const EMBED_MODELS = [
  { model: "Xenova/bge-small-en-v1.5", label: "bge-small-en-v1.5 (CLS)" },
  { model: "Xenova/all-MiniLM-L6-v2", label: "all-MiniLM-L6-v2 (mean)" },
] as const;

// Fallbacks for the RRF controls before settings load — must stay in sync with
// DEFAULT_RRF_WEIGHTS / DEFAULT_RRF_K in config.ts (same server-import reason).
const RRF_FALLBACK = { title: 0.25, chunkLexical: 0.6, embedding: 0.45, k: 10 } as const;

/** Parse a blacklist textarea (newline/comma separated) into a deduped token list. */
function parseBlacklist(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[\n,]/)
        .map((w) => w.trim())
        .filter(Boolean),
    ),
  ];
}

// ---------------------------------------------------------------------------
// Distribution bar helper
// ---------------------------------------------------------------------------
function DistBar({
  label,
  p25,
  p50,
  p75,
  p95,
}: {
  label: string;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
}) {
  // Render a mini horizontal range indicator normalised to [0, 1].
  const pct = (v: number) => `${String(Math.round(v * 100))}%`;
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-[11px] text-t3">{label}</span>
      <div className="relative h-2 w-full rounded-full bg-bubble">
        <div
          className="absolute h-2 rounded-full bg-primary/40"
          style={{ left: pct(p25), width: pct(p75 - p25) }}
        />
        <div className="absolute h-2 w-0.5 bg-primary" style={{ left: pct(p50) }} />
        <div className="absolute h-2 w-0.5 bg-primary/60" style={{ left: pct(p95) }} />
      </div>
      <div className="flex justify-between text-[10px] text-t3">
        <span>p25={pct(p25)}</span>
        <span>p50={pct(p50)}</span>
        <span>p75={pct(p75)}</span>
        <span>p95={pct(p95)}</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Slider helper
// ---------------------------------------------------------------------------
function NumberSlider({
  id,
  label,
  description,
  value,
  min,
  max,
  step,
  onChange,
}: {
  id: string;
  label: string;
  description?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
}) {
  // The typed value is a draft until blur or Enter: mid-typing "0." or an
  // empty field is not a value, so it only commits once clamped to the range
  // and snapped to the step.
  const [draft, setDraft] = useState<string | null>(null);
  const decimals = String(step).split(".")[1]?.length ?? 0;
  const commit = () => {
    if (draft === null) return;
    const typed = Number(draft);
    setDraft(null);
    if (draft.trim() === "" || !Number.isFinite(typed)) return;
    const snapped = min + Math.round((typed - min) / step) * step;
    onChange(Number(Math.min(max, Math.max(min, snapped)).toFixed(decimals)));
  };
  return (
    <SettingsRow label={label} htmlFor={id} description={description}>
      <div className="flex w-full items-center gap-3 sm:w-auto sm:shrink-0">
        <Slider
          className="sm:w-[200px]"
          thumbLabel={label}
          value={value}
          min={min}
          max={max}
          step={step}
          onValueChange={onChange}
        />
        <Input
          id={id}
          type="number"
          inputMode="decimal"
          // No spin buttons: the slider beside it is the stepper, and the
          // native arrows crowded the digits. ArrowUp/Down still step.
          className="w-16 shrink-0 text-center tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          value={draft ?? value.toFixed(decimals)}
          min={min}
          max={max}
          step={step}
          onChange={(e) => {
            setDraft(e.target.value);
          }}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
          }}
        />
      </div>
    </SettingsRow>
  );
}

// ---------------------------------------------------------------------------
// Main panel
// ---------------------------------------------------------------------------
export interface MemoryCalibrationPanelProps {
  projectId: string;
  /** Close the subview (back to the Memory tab). */
  onClose: () => void;
}

export function MemoryCalibrationPanel({ projectId, onClose }: MemoryCalibrationPanelProps) {
  const utils = trpc.useUtils();

  // Current settings. Mounted == open (this is a subview), so the queries no
  // longer gate on an `open` prop.
  const { data: settings, isLoading: settingsLoading } = trpc.memory.getSettings.useQuery({
    projectId,
  });

  // Re-embedding freshness (last re-embedded time + corpus counts).
  const { data: embeddingStatus } = trpc.memory.embeddingStatus.useQuery({ projectId });

  // Stats (lazy — user must click "Compute stats")
  const [statsEnabled, setStatsEnabled] = useState(false);
  const [previewThreshold, setPreviewThreshold] = useState<number | undefined>();
  const {
    data: stats,
    isLoading: statsLoading,
    refetch: refetchStats,
  } = trpc.memory.embeddingStats.useQuery(
    { projectId, threshold: previewThreshold },
    { enabled: statsEnabled },
  );

  // Local editable overrides
  const [maxSuggestions, setMaxSuggestions] = useState<number | null>(null);
  const [resolution, setResolution] = useState<number | null>(null);
  const [knnK, setKnnK] = useState<number | null>(null);
  const [edgeMin, setEdgeMin] = useState<number | null>(null);
  const [minWords, setMinWords] = useState<number | null>(null);
  // Blacklist edited as raw textarea text (newline/comma separated); null = unedited.
  const [blacklistText, setBlacklistText] = useState<string | null>(null);
  const [embedModel, setEmbedModel] = useState<string | null>(null);
  const [searchMaxResults, setSearchMaxResults] = useState<number | null>(null);
  const [searchFloorPercentile, setSearchFloorPercentile] = useState<number | null>(null);
  const [wTitle, setWTitle] = useState<number | null>(null);
  const [wChunk, setWChunk] = useState<number | null>(null);
  const [wEmbedding, setWEmbedding] = useState<number | null>(null);
  const [searchRrfK, setSearchRrfK] = useState<number | null>(null);

  // Resolved values (local override or settings default)
  const mSugg = maxSuggestions ?? settings?.related.maxSuggestions ?? 5;
  const res = resolution ?? settings?.concepts.resolution ?? 1.0;
  const knn = knnK ?? settings?.concepts.knnK ?? 8;
  const eMin = edgeMin ?? settings?.concepts.edgeMin ?? 0.78;
  const mWords = minWords ?? settings?.chunk.minWords ?? 5;
  const blacklistValue = blacklistText ?? (settings?.chunk.blacklist ?? []).join("\n");
  const model = embedModel ?? settings?.embed.model ?? "Xenova/bge-small-en-v1.5";
  const sMaxResults = searchMaxResults ?? settings?.search_maxResults ?? 5;
  const sFloorPct = searchFloorPercentile ?? settings?.search_floorPercentile ?? 80;
  const wT = wTitle ?? settings?.search_rrfWeights.title ?? RRF_FALLBACK.title;
  const wC = wChunk ?? settings?.search_rrfWeights.chunkLexical ?? RRF_FALLBACK.chunkLexical;
  const wE = wEmbedding ?? settings?.search_rrfWeights.embedding ?? RRF_FALLBACK.embedding;
  const sRrfK = searchRrfK ?? settings?.search_rrfK ?? RRF_FALLBACK.k;

  const updateMut = trpc.memory.updateSettings.useMutation({
    onSuccess: async () => {
      await utils.memory.getSettings.invalidate({ projectId });
      toast.success("Settings saved");
      // Reset local overrides
      setMaxSuggestions(null);
      setResolution(null);
      setKnnK(null);
      setEdgeMin(null);
      setMinWords(null);
      setBlacklistText(null);
      setEmbedModel(null);
      setSearchMaxResults(null);
      setSearchFloorPercentile(null);
      setWTitle(null);
      setWChunk(null);
      setWEmbedding(null);
      setSearchRrfK(null);
    },
    onError: (e) => {
      toast.error(e.message);
    },
  });

  // Reindex is driven as a cursor loop: each call processes one `seq`-ordered
  // batch and returns `nextSeq`/`done`, so a large corpus reindexes incrementally
  // (progress commits per batch) and no single request runs long enough to time
  // out. We accumulate the totals client-side for the completion toast.
  const reindexMut = trpc.memory.reindex.useMutation();
  const [reindexing, setReindexing] = useState(false);
  const [reindexProgress, setReindexProgress] = useState<{
    processed: number;
    total: number;
  } | null>(null);

  async function handleReindex(): Promise<void> {
    setReindexing(true);
    setReindexProgress({ processed: 0, total: 0 });
    let afterSeq: number | null = null;
    let processed = 0;
    let memoriesIndexed = 0;
    let chunksWritten = 0;

    // A batch commits per-cursor and is idempotent, so re-running the same
    // `afterSeq` is safe. Retry transient failures (a dropped request while the
    // WS connection pool recovers, a proxy blip) so one hiccup doesn't abandon a
    // multi-minute run partway through.
    const MAX_BATCH_RETRIES = 4;
    const runBatch = async (seq: number | null) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await reindexMut.mutateAsync({ projectId, afterSeq: seq });
        } catch (err) {
          if (attempt >= MAX_BATCH_RETRIES) throw err;
          await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
        }
      }
    };

    try {
      for (;;) {
        const res = await runBatch(afterSeq);
        processed += res.processed;
        memoriesIndexed += res.memoriesIndexed;
        chunksWritten += res.chunksWritten;
        setReindexProgress({ processed, total: res.total });
        if (res.done || res.nextSeq === null) break;
        afterSeq = res.nextSeq;
      }
      void utils.memory.getSettings.invalidate({ projectId });
      void utils.memory.embeddingStatus.invalidate({ projectId });
      toast.success(
        `Reindexed: ${String(memoriesIndexed)} memories, ${String(chunksWritten)} chunks`,
      );
    } catch (e) {
      toast.error(errorText(e, "Reindex failed"));
    } finally {
      setReindexing(false);
      setReindexProgress(null);
    }
  }

  function handleSave(): void {
    updateMut.mutate({
      projectId,
      related: {
        maxSuggestions: maxSuggestions ?? undefined,
      },
      concepts: {
        resolution: resolution ?? undefined,
        knnK: knnK ?? undefined,
        edgeMin: edgeMin ?? undefined,
      },
      chunk: {
        minWords: minWords ?? undefined,
        blacklist: blacklistText === null ? undefined : parseBlacklist(blacklistText),
      },
      embed: embedModel
        ? { model: embedModel as (typeof EMBED_MODELS)[number]["model"] }
        : undefined,
      searchMaxResults: searchMaxResults ?? undefined,
      searchFloorPercentile: searchFloorPercentile ?? undefined,
      searchRrfWeights:
        wTitle === null && wChunk === null && wEmbedding === null
          ? undefined
          : {
              title: wTitle ?? undefined,
              chunkLexical: wChunk ?? undefined,
              embedding: wEmbedding ?? undefined,
            },
      searchRrfK: searchRrfK ?? undefined,
    });
  }

  // Drift badge: settings differ from what the index was built with
  const sortedJoin = (xs: readonly string[]): string => [...xs].sort().join("\u0000");
  const drift =
    settings?.indexedWith !== null &&
    settings?.indexedWith !== undefined &&
    (settings.indexedWith.model !== settings.embed.model ||
      settings.indexedWith.minWords !== settings.chunk.minWords ||
      sortedJoin(settings.indexedWith.blacklist) !== sortedJoin(settings.chunk.blacklist));

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        handleSave();
      }}
      className="flex flex-col"
      data-testid="settings-calibration-dialog"
    >
      <p className="shead-desc mb-4">Controls what agents find when they search memory.</p>
      <div className="flex flex-col">
        {settingsLoading ? (
          <SettingsLoading />
        ) : (
          <>
            {/* Coverage gap outranks drift: unindexed memories are invisible to
                  search entirely, and nothing backfills them but a Reindex. */}
            {embeddingStatus && embeddingStatus.unindexedMemoryCount > 0 ? (
              <div className="mb-4 flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-attention">
                <AlertCircle className="size-3.5 shrink-0" />
                {embeddingStatus.unindexedMemoryCount} of {embeddingStatus.indexableMemoryCount}{" "}
                memories are not embedded — search cannot return them. Run Reindex.
              </div>
            ) : drift ? (
              <div className="mb-4 flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-attention">
                <AlertCircle className="size-3.5 shrink-0" />
                Settings differ from last reindex — run Reindex to apply.
              </div>
            ) : settings?.indexedWith ? (
              <div className="mb-4 flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-400">
                <CheckCircle2 className="size-3.5 shrink-0" />
                Index is up to date.
              </div>
            ) : null}

            {/* ——— Memory search ————————————————————————————————————————
                  First: it is what agents hit on every task, and the only section
                  whose knobs take effect without a reindex. */}
            <section className="mb-6">
              <h3 className="shead">Memory search</h3>
              <p className="mb-3 mt-0.5 text-xs text-t3">
                What comes back when an agent searches. Changes apply straight away.
              </p>
              <div className="flex flex-col">
                <NumberSlider
                  id="search-max-results"
                  label="Default results"
                  description="How many memories a search returns when the agent doesn't ask for a number."
                  value={sMaxResults}
                  min={1}
                  max={100}
                  step={1}
                  onChange={setSearchMaxResults}
                />
                <NumberSlider
                  id="search-floor-pct"
                  label="Weak-match cutoff"
                  description="Return fewer than the full list when the rest are poor matches. Does nothing until a Reindex has run."
                  value={sFloorPct}
                  min={1}
                  max={99}
                  step={1}
                  onChange={setSearchFloorPercentile}
                />
              </div>

              <h3 className="shead mt-6">How results are ranked</h3>
              <p className="mb-3 mt-0.5 text-xs text-t3">
                A memory can be found three ways. Raise one to let that way count for more; set it
                to 0 to stop using it.
              </p>
              <div className="flex flex-col">
                <NumberSlider
                  id="rrf-w-title"
                  label="Title match"
                  description="The search words appear in the memory's one-line title."
                  value={wT}
                  min={0}
                  max={3}
                  step={0.05}
                  onChange={setWTitle}
                />
                <NumberSlider
                  id="rrf-w-chunk"
                  label="Body match"
                  description="The search words appear somewhere in the memory's text."
                  value={wC}
                  min={0}
                  max={3}
                  step={0.05}
                  onChange={setWChunk}
                />
                <NumberSlider
                  id="rrf-w-embedding"
                  label="Meaning match"
                  description="The memory is about the same thing, even with none of the search words in it. Raise it if searches miss memories that exist; lower it if they return unrelated ones."
                  value={wE}
                  min={0}
                  max={3}
                  step={0.05}
                  onChange={setWEmbedding}
                />
              </div>
            </section>

            {/* Everything below changes how the corpus is built or drawn, not
                  what a search returns — collapsed so the search knobs read first. */}
            <Collapsible>
              <CollapsibleTrigger className="group mb-3 flex w-full items-center gap-1.5 text-left">
                <ChevronRight className="size-3.5 shrink-0 text-t3 transition-transform group-data-[panel-open]:rotate-90" />
                <span className="shead">Advanced</span>
                <span className="text-xs text-t3">
                  · how memories are indexed, related and grouped
                </span>
              </CollapsibleTrigger>
              <CollapsibleContent>
                {/* Ranking knob, but a near-flat one — kept reachable without
                      spending a slot in the primary section. */}
                <section className="mb-6">
                  <h3 className="shead">Ranking fine-tuning</h3>
                  <div className="flex flex-col">
                    <NumberSlider
                      id="rrf-k"
                      label="Top-hit sharpness"
                      description="How much being the single best match counts over being a close runner-up. Anything from 5 to 60 behaves much the same."
                      value={sRrfK}
                      min={1}
                      max={200}
                      step={1}
                      onChange={setSearchRrfK}
                    />
                  </div>
                </section>

                {/* ——— Index ————————————————————————————————————————————————— */}
                <section className="mb-6">
                  <h3 className="shead">Index</h3>
                  <p className="mb-3 mt-0.5 text-xs text-t3">
                    How memories are prepared for searching. Changing these needs a Reindex.
                  </p>
                  <FieldGroup>
                    <NumberSlider
                      id="min-words"
                      label="Minimum chunk words"
                      description="Passages shorter than this are skipped, so stray fragments cannot match."
                      value={mWords}
                      min={1}
                      max={20}
                      step={1}
                      onChange={setMinWords}
                    />
                    <Field>
                      <FieldLabel htmlFor="chunk-blacklist">Token blacklist</FieldLabel>
                      <p className="text-[11px] text-t3">
                        Words so common they match everything, one per line. File paths are always
                        ignored.
                      </p>
                      <Textarea
                        id="chunk-blacklist"
                        rows={4}
                        spellCheck={false}
                        className="font-mono text-base md:text-xs"
                        value={blacklistValue}
                        onChange={(e) => {
                          setBlacklistText(e.target.value);
                        }}
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="embed-model">Meaning model</FieldLabel>
                      <p className="text-[11px] text-t3">
                        Works out what a memory is about, so searches can match on meaning and not
                        just wording.
                      </p>
                      <select
                        id="embed-model"
                        className="h-9 w-full rounded-md border border-line bg-content px-3 text-base md:text-sm"
                        value={model}
                        onChange={(e) => {
                          setEmbedModel(e.target.value);
                        }}
                      >
                        {EMBED_MODELS.map((m) => (
                          <option key={m.model} value={m.model}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    </Field>
                  </FieldGroup>
                </section>

                {/* ——— Related-region suggestions ——————————————————————————— */}
                <section className="mb-6">
                  <h3 className="shead">Related-region suggestions</h3>
                  <p className="mb-3 mt-0.5 text-xs text-t3">
                    After a memory is edited, show the agent related ones so it can keep them in
                    step.
                  </p>
                  <div className="flex flex-col">
                    <NumberSlider
                      id="max-sugg"
                      label="Max suggestions"
                      description="How many related memories to show after an edit."
                      value={mSugg}
                      min={1}
                      max={20}
                      step={1}
                      onChange={setMaxSuggestions}
                    />
                  </div>
                </section>

                {/* ——— Concept clustering ————————————————————————————————————— */}
                <section className="mb-6">
                  <h3 className="shead">Concept clustering</h3>
                  <p className="mb-3 mt-0.5 text-xs text-t3">
                    Groups related passages for the concept map. The same links order the
                    suggestions above.
                  </p>
                  <div className="flex flex-col">
                    <NumberSlider
                      id="edge-min"
                      label="Edge similarity"
                      description="How alike two passages must be before they count as related. Lower links more of them."
                      value={eMin}
                      min={0.5}
                      max={0.99}
                      step={0.01}
                      onChange={setEdgeMin}
                    />
                    <NumberSlider
                      id="knn-k"
                      label="Neighbors per chunk"
                      description="How many related passages each one may link to."
                      value={knn}
                      min={2}
                      max={30}
                      step={1}
                      onChange={setKnnK}
                    />
                    <NumberSlider
                      id="resolution"
                      label="Cluster granularity"
                      description="Higher splits the map into more, smaller groups."
                      value={res}
                      min={0.1}
                      max={3}
                      step={0.1}
                      onChange={setResolution}
                    />
                  </div>
                </section>

                {/* ——— Corpus stats ——————————————————————————————————————————— */}
                <section className="mb-5">
                  <div className="mb-3 flex items-center justify-between">
                    <h3 className="shead">Corpus statistics</h3>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={statsLoading}
                      onClick={() => {
                        if (!statsEnabled) {
                          setStatsEnabled(true);
                        } else {
                          void refetchStats();
                        }
                      }}
                    >
                      <PendingIcon pending={statsLoading} icon={RefreshCw} className="size-3.5" />
                      {/* "Refresh" once stats have loaded. Through the first load
                          the label stays "Compute stats". */}
                      {stats ? "Refresh" : "Compute stats"}
                    </Button>
                  </div>

                  {stats ? (
                    <div className={cn("flex flex-col gap-4")}>
                      <div className="grid grid-cols-2 gap-2 text-xs">
                        <div className="rounded border border-line/60 p-2">
                          <div className="text-t3">Memories</div>
                          <div className="font-medium">{String(stats.memories.count)}</div>
                        </div>
                        <div className="rounded border border-line/60 p-2">
                          <div className="text-t3">Chunks</div>
                          <div className="font-medium">{String(stats.chunks.total)}</div>
                        </div>
                        <div className="rounded border border-line/60 p-2">
                          <div className="text-t3">Suggested threshold</div>
                          <div className="font-mono font-medium">
                            {String(stats.suggestedThreshold)}
                          </div>
                        </div>
                        <div className="rounded border border-line/60 p-2">
                          <div className="text-t3">Resolved threshold</div>
                          <div className="font-mono font-medium">
                            {String(stats.resolvedThreshold)}
                          </div>
                        </div>
                      </div>

                      <DistBar
                        label="Pairwise cosine distribution"
                        p25={stats.pairwiseSimilarity.p25}
                        p50={stats.pairwiseSimilarity.p50}
                        p75={stats.pairwiseSimilarity.p75}
                        p95={stats.pairwiseSimilarity.p95}
                      />
                      <DistBar
                        label="Nearest-neighbor distribution"
                        p25={stats.nearestNeighbor.p25}
                        p50={stats.nearestNeighbor.p50}
                        p75={stats.nearestNeighbor.p75}
                        p95={stats.nearestNeighbor.p95}
                      />

                      {/* Yield preview */}
                      <div className="rounded border border-line/60 p-3 text-xs">
                        <div className="mb-2 font-medium">
                          Yield at threshold {String(stats.yield.threshold)}
                        </div>
                        <div className="grid grid-cols-2 gap-1 text-t3">
                          <span>Candidate pairs</span>
                          <span className="text-right font-mono">
                            {String(stats.yield.candidatePairs)}
                          </span>
                          <span>Memories with suggestion</span>
                          <span className="text-right font-mono">
                            {String(stats.yield.memoriesWithSuggestion)}
                          </span>
                          <span>Sample size</span>
                          <span className="text-right font-mono">
                            {String(stats.yield.sampled)}
                          </span>
                        </div>
                      </div>

                      {/* Yield preview slider */}
                      <NumberSlider
                        id="yield-preview"
                        label="Preview yield at threshold"
                        value={previewThreshold ?? stats.suggestedThreshold}
                        min={0.5}
                        max={1}
                        step={0.005}
                        onChange={(v) => {
                          setPreviewThreshold(v);
                          void refetchStats();
                        }}
                      />
                    </div>
                  ) : statsLoading ? (
                    <div className="flex items-center gap-2 text-sm text-t3">
                      <Spinner className="size-4" />
                      Computing…
                    </div>
                  ) : (
                    <p className="text-xs text-t3">
                      Click &ldquo;Compute stats&rdquo; to analyse the current corpus.
                    </p>
                  )}
                </section>
              </CollapsibleContent>
            </Collapsible>
          </>
        )}
      </div>

      <SettingsFormActions
        submitLabel="Save settings"
        onCancel={onClose}
        pending={updateMut.isPending}
        disabled={settingsLoading}
      >
        <div className="flex flex-col items-start gap-0.5" data-testid="memory-reindex">
          <Button
            type="button"
            variant="outline"
            disabled={reindexing}
            onClick={() => {
              void handleReindex();
            }}
          >
            <PendingIcon pending={reindexing} icon={RefreshCw} className="size-3.5" />
            Reindex
          </Button>
          {/* The progress and the embedding status share one grid cell, and the
              one not shown is `invisible`: the cell is as wide as the longer
              line in both states, so the footer keeps its size and wrapping. */}
          <div className="grid text-[10px]">
            <span
              className={cn("col-start-1 row-start-1 text-t3", !reindexing && "invisible")}
              role="status"
            >
              {reindexing
                ? `Reindexing ${String(reindexProgress?.processed ?? 0)}/${String(reindexProgress?.total ?? 0)}…`
                : "Reindexing 0/0…"}
            </span>
            {embeddingStatus ? (
              <span
                className={cn(
                  "col-start-1 row-start-1",
                  embeddingStatus.unindexedMemoryCount > 0 ? "text-attention" : "text-t3",
                  reindexing && "invisible",
                )}
              >
                {embeddingStatus.lastEmbeddedAt
                  ? // Coverage first: the timestamp alone reads "healthy" even when
                    // most of the corpus is missing from the index.
                    `${String(embeddingStatus.indexableMemoryCount - embeddingStatus.unindexedMemoryCount)}/${String(embeddingStatus.indexableMemoryCount)} memories embedded · ${String(embeddingStatus.chunkCount)} chunks · last re-embedded ${formatDistanceToNow(new Date(embeddingStatus.lastEmbeddedAt), { addSuffix: true })}`
                  : "Never re-embedded"}
              </span>
            ) : null}
          </div>
        </div>
      </SettingsFormActions>
    </form>
  );
}
