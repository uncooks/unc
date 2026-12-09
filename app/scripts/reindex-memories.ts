// Initial backfill / manual reindex of the memory embedding index.
//
//   pnpm db:reindex            # reindex every project
//   pnpm db:reindex <project>  # reindex one project
//
// Embeds in-process with bge-small (downloads the model once to env.cacheDir —
// see embed.ts / HF_HOME). Requires DATABASE_URL.
import { closeProdPool, getDb } from "@/server/db/client";
import { reindexAllProjects, reindexProject } from "@/server/engine/memory/embedding/reindex";

async function main(): Promise<void> {
  const projectId = process.argv[2];
  const db = getDb();

  if (projectId) {
    const result = await reindexProject(db, projectId);
    console.log(
      `Reindexed ${projectId}: ${String(result.memoriesIndexed)} memories, ${String(result.chunksWritten)} chunks.`,
    );
  } else {
    const results = await reindexAllProjects(db);
    let memories = 0;
    let chunks = 0;
    for (const [pid, r] of results) {
      memories += r.memoriesIndexed;
      chunks += r.chunksWritten;
      console.log(
        `  ${pid}: ${String(r.memoriesIndexed)} memories, ${String(r.chunksWritten)} chunks`,
      );
    }
    console.log(
      `Reindexed ${String(results.size)} project(s): ${String(memories)} memories, ${String(chunks)} chunks total.`,
    );
  }
}

main()
  .then(() => closeProdPool())
  .catch((err: Error) => {
    console.error(err);
    process.exitCode = 1;
    return closeProdPool();
  });
