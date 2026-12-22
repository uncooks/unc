import { publicHttpResponse } from "@/server/public-error";
import { NextResponse } from "next/server";
import { TRPCError } from "@trpc/server";
import { getAuth } from "@/server/auth/auth";
import { gateSessionHttp } from "@/server/auth/access-gate-http";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { getTaskForUser } from "@/server/trpc/access";
import { readUiCatchUpEvents, serializeUiEventBatch } from "@/server/ui/catch-up";
import { uiWireCapabilities, uiWireCapabilityNames } from "@/server/ui/event-wire";
import type { ChatVerbosity } from "@/lib/transcript-verbosity";
import {
  UI_WIRE_CAPABILITIES_HEADER,
  UI_RESUME_HORIZON_HEADER,
  UI_WIRE_EVENT_TAIL_PARAM,
} from "@/lib/ui-event-wire";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The `/ws/ui` connect catch-up over plain HTTP, for background warm-up of a
 * task the user has not opened. Same query parameters as the socket: `after`
 * is the journal's certified resume cursor (`tail=1` marks it as a bounded
 * evidence read's lower bound instead, answered without a horizon header), and
 * `verbose=0` asks for the concise stream (absent means verbose). The body is
 * one `EventBatch` message; the `X-Unc-Resume-Horizon` header, when present,
 * is the certified cursor the client may resume from next.
 *
 * 401 without a session; 404 when the task is unknown or the caller is not a
 * member, so the two cases look the same to a non-member.
 */
export async function GET(req: Request, { params }: { params: Promise<{ taskId: string }> }) {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();
    const session = await (await getAuth()).api.getSession({ headers: req.headers });
    const refusal = await gateSessionHttp(req, session);
    if (refusal) return refusal;
    if (!session) return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });

    const { taskId } = await params;
    const db = getDb();
    try {
      await getTaskForUser(db, session.user.id, taskId);
    } catch (err) {
      // `getTaskForUser` refuses with NOT_FOUND; anything else is a failure.
      if (err instanceof TRPCError && err.code === "NOT_FOUND") {
        return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
      }
      throw err;
    }

    const url = new URL(req.url);
    const tail = url.searchParams.get(UI_WIRE_EVENT_TAIL_PARAM) === "1";
    const after = url.searchParams.get("after");
    const verbosity: ChatVerbosity =
      url.searchParams.get("verbose") === "0" ? "concise" : "verbose";
    const { rows, horizon } = await readUiCatchUpEvents(db, {
      taskId,
      after,
      verbosity,
      viewerUserId: session.user.id,
    });
    const capabilities = uiWireCapabilities(url.searchParams);
    return new Response(serializeUiEventBatch(rows, capabilities), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "private, no-store",
        [UI_WIRE_CAPABILITIES_HEADER]: uiWireCapabilityNames(capabilities).join(","),
        ...(horizon !== null && !tail ? { [UI_RESUME_HORIZON_HEADER]: horizon } : {}),
      },
    });
  }, "api/task-events/[taskId]/route.ts");
}
