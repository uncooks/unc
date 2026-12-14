// Embed a list of search queries with the repo's live bge pipeline so the
// offline search eval scores against vectors identical to production's.
//
//   tsx scripts/search-eval/embed-queries.ts <queries.json> <out-vecs.json>
//
// Output: { "<query>": [384 floats], ... }. Vectors are L2-normalized, so
// cosine similarity is a plain dot product.
import { readFileSync, writeFileSync } from "node:fs";
import { embed } from "@/server/engine/memory/embedding/embed";
import { embeddingConfig } from "@/server/engine/memory/embedding/config";

async function main(): Promise<void> {
  const [inPath, outPath] = process.argv.slice(2);
  if (!inPath || !outPath) throw new Error("usage: embed-queries.ts <queries.json> <out.json>");
  const queries = JSON.parse(readFileSync(inPath, "utf8")) as string[];
  const out: Record<string, number[]> = {};
  const batch = 256;
  for (let i = 0; i < queries.length; i += batch) {
    const slice = queries.slice(i, i + batch);
    const vecs = await embed(slice, embeddingConfig.embed);
    slice.forEach((q, j) => {
      const v = vecs[j];
      if (v) out[q] = v;
    });
    process.stderr.write(
      `${String(Math.min(i + batch, queries.length))}/${String(queries.length)}\n`,
    );
  }
  writeFileSync(outPath, JSON.stringify(out));
}

void main();
