import { publicHttpResponse } from "@/server/public-error";
import { NextResponse } from "next/server";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { authorizeRuntimeDocumentDiffSource } from "@/server/engine/document-diffs";
import { authorizeRuntimeExactDocumentSource } from "@/server/engine/document-snapshots";
import { verifyDocumentTaskRefSourceToken } from "@/server/engine/task-ref-source";

export const runtime = "nodejs";

export async function GET(req: Request) {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();

    const token = new URL(req.url).searchParams.get("token");
    const capability = token ? await verifyDocumentTaskRefSourceToken(token) : null;
    if (capability === null) {
      return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
    }

    const db = getDb();
    let body: string;
    let filename: string;
    let contentType: string;
    if (capability.sourceKind === "document_diff") {
      const authorized = await authorizeRuntimeDocumentDiffSource(db, capability);
      if (!authorized) return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
      body = authorized.body;
      filename = `${String(authorized.sequence)}.diff`;
      contentType = "text/x-diff; charset=utf-8";
    } else {
      const authorized = await authorizeRuntimeExactDocumentSource(db, {
        ...capability,
        source:
          capability.sourceKind === "document_revision"
            ? { kind: capability.sourceKind, id: capability.revisionId }
            : { kind: capability.sourceKind, id: capability.proposalId },
      });
      if (!authorized) return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
      body = authorized.body;
      filename =
        capability.sourceKind === "document_revision"
          ? `${String(authorized.sequence)}-${String(authorized.baseRevisionVersion)}.md`
          : `${String(authorized.sequence)}-proposal.md`;
      contentType = "text/markdown; charset=utf-8";
    }
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(Buffer.byteLength(body, "utf8")),
        "X-Content-Type-Options": "nosniff",
      },
    });
  }, "api/task-ref-source/route.ts");
}
