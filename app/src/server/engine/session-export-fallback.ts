import path from "node:path";
import fsp from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { eq } from "drizzle-orm";
import JSZip from "jszip";
import type { AppDb } from "@/server/db/client";
import { agents } from "@/server/db/schema";
import type { SessionExportManifestBase } from "@/server/engine/session-export";
import { agentEventRowsNdjson } from "@/server/engine/session-events-export";
import { loadAgentMcpServers } from "@/server/engine/mcp-servers";
import {
  resolveSessionExport,
  type PendingSessionExport,
} from "@/server/runtime/session-export-waiter";
import { getFileStorage } from "@/server/storage";
import { abandonBlob } from "@/server/storage/blobs";
import { WRITE_TIMEOUT_MS, PRIVATE_CACHE_CONTROL } from "@/server/storage/file-storage";
import { contentDisposition } from "@/server/storage/content-disposition";
import { publishFallbackExport, reserveExportBlob, MAX_EXPORT_BYTES } from "./session-export-store";
import { EXPORT_SPOOL_DIR, startExportSpoolSweeper } from "./session-export-spool";

/**
 * Build the degraded, control-plane-only session export: `manifest.json` plus
 * `events.jsonl`, no transcript.
 *
 * Used whenever the runtime cannot contribute — it is disconnected, it rejected
 * the command, or it never delivered before the waiter expired. The event feed
 * lives in our own database, so there is always something worth handing back;
 * failing the whole download because a runtime went away would throw away the
 * half of the archive we can still produce.
 *
 * The reason is recorded in the manifest's `warnings` rather than only in a
 * toast, so a ZIP that turns up in someone's downloads folder months later
 * still explains what is missing from it.
 */
export async function buildEventsOnlyExport(
  db: AppDb,
  meta: PendingSessionExport,
  manifestBase: SessionExportManifestBase,
  warnings: string[],
): Promise<{ url: string; filename: string }> {
  startExportSpoolSweeper();
  const blob = await reserveExportBlob(db, meta.exportId);
  const tmpPath = path.join(EXPORT_SPOOL_DIR, `${blob.id}.zip`);
  const signal = AbortSignal.timeout(WRITE_TIMEOUT_MS);
  const eventStream = Readable.from(agentEventRowsNdjson(db, meta.taskId, meta.agentId), {
    objectMode: false,
  });

  try {
    await fsp.mkdir(EXPORT_SPOOL_DIR, { recursive: true, mode: 0o700 });
    const zip = new JSZip();
    zip.file("manifest.json", JSON.stringify({ ...manifestBase, warnings }, null, 2));
    await addLaunchSnapshot(db, zip, meta.agentId);
    // Fed as a stream, not a string: an agent's full event feed can be large, and
    // there is no reason to hold it in memory just to hand it to the compressor.
    zip.file("events.jsonl", eventStream);

    const handle = await fsp.open(tmpPath, "wx", 0o600);
    try {
      const output = new Readable().wrap(
        zip.generateNodeStream({ type: "nodebuffer", streamFiles: true }),
      );
      let length = 0;
      const bounded = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          length += chunk.length;
          callback(
            length > MAX_EXPORT_BYTES ? new Error("Session export exceeds size limit") : null,
            chunk,
          );
        },
      });
      try {
        await pipeline(output, bounded, handle.createWriteStream(), { signal });
      } finally {
        output.destroy();
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
    const size = (await fsp.stat(tmpPath)).size;
    const source = await fsp.open(tmpPath, "r");
    const stream = source.createReadStream();
    let result;
    try {
      result = await getFileStorage(blob.backend).put(blob.objectKey, stream, {
        contentLength: size,
        signal,
        headers: {
          contentType: "application/zip",
          contentDisposition: contentDisposition("attachment", meta.filename),
          cacheControl: PRIVATE_CACHE_CONTROL,
        },
      });
    } finally {
      stream.destroy();
    }
    await publishFallbackExport(db, meta, blob.id, result);
    resolveSessionExport(meta.exportId);
    return { url: `/api/session-export/${meta.exportId}/download`, filename: meta.filename };
  } catch (error) {
    await abandonBlob(db, blob.id).catch(() => undefined);
    throw error;
  } finally {
    eventStream.destroy();
    await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

/** Add the control plane's prompt and launch configuration when available. */
async function addLaunchSnapshot(db: AppDb, zip: JSZip, agentId: number): Promise<void> {
  try {
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
    if (!agent) return;

    // A resumed session was spawned without a prompt and its snapshot is the
    // one from its first launch; absent means exactly that, so no placeholder.
    if (agent.promptSnapshot !== null) {
      zip.file("spawn/prompt.md", agent.promptSnapshot);
    }

    const mcpServers = await loadAgentMcpServers(db, agentId).catch(() => null);
    zip.file(
      "spawn/config.json",
      JSON.stringify(
        {
          source: "control-plane",
          note:
            "The runtime could not be reached, so this is what the control plane SENT at spawn, " +
            "not the argv/env the runtime built from it.",
          agentId: agent.id,
          agentName: agent.wireName,
          adapter: agent.agentConfig.type,
          model: agent.agentConfig.model,
          effort: agent.agentConfig.effort ?? null,
          sessionId: agent.sessionId,
          executionGeneration: agent.executionGeneration,
          executionRepo: agent.executionRepo,
          promptFile: agent.promptSnapshot !== null ? "prompt.md" : null,
          promptFingerprint: agent.promptSnapshotFingerprint,
          // Aliases and ids only. Upstream URLs and sealed credentials stay
          // out of the exported configuration.
          mcpServers,
        },
        null,
        2,
      ),
    );
  } catch (err) {
    console.warn("[session-export] launch snapshot unavailable for the fallback export:", err);
  }
}
