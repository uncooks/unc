import { publicHttpResponse } from "@/server/public-error";
import { and, eq, gt, sql } from "drizzle-orm";
import { sessionExports } from "@/server/db/schema";
import { privateFileError } from "@/server/storage/serve";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { isValidExportId, verifySessionExportToken } from "@/server/engine/session-export";
import { agentEventRowsNdjson } from "@/server/engine/session-events-export";

export const runtime = "nodejs";

/** Capability-authorized, lossless event feed for one pending durable export. */
async function handle(req: Request, { params }: { params: Promise<{ exportId: string }> }) {
  await ensureE2ePgliteBeforeDb();

  const { exportId } = await params;
  if (!isValidExportId(exportId)) {
    return privateFileError(400, "INVALID_ID");
  }

  // The token authorizes exactly ONE export. Binding it to the path id is what
  // stops a runtime holding any valid capability from reading a different
  // agent's feed — the same exact-id check `api/upload/[id]/route.ts` makes.
  const token = new URL(req.url).searchParams.get("token");
  const capability = token ? await verifySessionExportToken(token) : null;
  if (capability?.exportId !== exportId) {
    return privateFileError(401, "UNAUTHORIZED");
  }

  // Durable state binds the exact capability to one pending export scope.
  const db = getDb();
  const [pendingExport] = await db
    .select()
    .from(sessionExports)
    .where(
      and(
        eq(sessionExports.id, exportId),
        eq(sessionExports.state, "pending"),
        gt(sessionExports.pendingExpiresAt, sql`clock_timestamp()`),
      ),
    )
    .limit(1);
  if (!pendingExport) {
    return privateFileError(404, "NOT_FOUND");
  }

  const { taskId, agentId } = pendingExport;
  const encoder = new TextEncoder();

  // The generator is held across pulls rather than drained inside one, so
  // backpressure from a slow runtime actually reaches the DB walk: we read the
  // next page only once the consumer has taken the previous one.
  const rows = agentEventRowsNdjson(db, taskId, agentId);

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await rows.next();
        if (next.done === true) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(next.value));
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel() {
      // Runtime hung up mid-feed — stop the walk instead of paging to the end.
      await rows.return(undefined);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "private, no-store",
    },
  });
}

export async function GET(
  request: Request,
  context: { params: Promise<{ exportId: string }> },
): Promise<Response> {
  return publicHttpResponse(async () => {
    try {
      return await handle(request, context);
    } catch {
      return privateFileError(500, "EXPORT_FAILED");
    }
  }, "api/session-export/[exportId]/events/route.ts");
}
