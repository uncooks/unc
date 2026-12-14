// Regenerate chunks (with bge vectors) from a memories export, using the repo's
// live chunkMemories + embed pipeline. Lets eval.py diff a candidate chunk.ts
// against the production baseline with identical embeddings (apples-to-apples).
//
//   tsx scripts/chunk-eval/gen-chunks.ts <memories.json> <out-chunks.json>
//
// Skips read_only memories and the unc kind, mirroring the index filter. Kind
// names are recovered from a sibling baseline chunks file (memory rows only carry
// kind_id); pass it via CHUNKS_REF (defaults to ~/Downloads/chunks.unc.json).
import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chunkMemories, type ChunkSource } from "@/server/engine/memory/embedding/chunk";
import { embed } from "@/server/engine/memory/embedding/embed";
import { embeddingConfig } from "@/server/engine/memory/embedding/config";

interface MemoryRow {
  id: string;
  kind_id: string;
  content: string;
  read_only: boolean;
}
interface ChunkRow {
  memory_id: string;
  kind: string;
}

async function main(): Promise<void> {
  const [memPath, outPath] = process.argv.slice(2);
  if (!memPath || !outPath) throw new Error("usage: gen-chunks.ts <memories.json> <out.json>");

  const refPath = process.env.CHUNKS_REF ?? path.join(os.homedir(), "Downloads", "chunks.unc.json");
  const memories = JSON.parse(readFileSync(memPath, "utf8")) as MemoryRow[];
  const ref = JSON.parse(readFileSync(refPath, "utf8")) as ChunkRow[];

  // memory_id -> kind name, recovered from the baseline chunks.
  const kindByMem = new Map<string, string>();
  for (const c of ref) kindByMem.set(c.memory_id, c.kind);

  const sources: ChunkSource[] = [];
  for (const m of memories) {
    if (m.read_only) continue;
    const kindName = kindByMem.get(m.id) ?? "unc"; // unknown == not indexed == unc/skip
    sources.push({ memoryId: m.id, content: m.content, kindName });
  }

  const chunks = chunkMemories(sources, embeddingConfig.chunk);
  console.error(`chunked: ${String(chunks.length)} chunks from ${String(sources.length)} memories`);

  const vectors = await embed(
    chunks.map((c) => c.text),
    embeddingConfig.embed,
  );

  const out = chunks.map((c, i) => ({
    id: `cand-${String(i)}`,
    memory_id: c.memoryId,
    chunk_index: c.chunkIndex,
    kind: c.kind,
    text: c.text,
    char_start: c.charStart,
    char_end: c.charEnd,
    vector: `[${(vectors[i] ?? []).join(",")}]`,
  }));

  writeFileSync(outPath, JSON.stringify(out));
  console.error(`wrote ${String(out.length)} chunks -> ${outPath}`);
}

main()
  .then(() => process.exit(0))
  .catch((err: Error) => {
    console.error(err);
    process.exit(1);
  });
