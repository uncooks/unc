import { publicHttpResponse } from "@/server/public-error";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import {
  authorizeWireframeSource,
  verifyWireframeSourceToken,
} from "@/server/engine/wireframe-source";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" } as const;

function error(status: number, code: string): Response {
  return Response.json({ error: code }, { status, headers: NO_STORE });
}

async function handle(req: Request) {
  await ensureE2ePgliteBeforeDb();
  const token = new URL(req.url).searchParams.get("token");
  const capability = token ? await verifyWireframeSourceToken(token) : null;
  if (capability?.representation !== "json" || capability.family !== "runtime") {
    return error(401, "UNAUTHORIZED");
  }
  const source = await authorizeWireframeSource(getDb(), capability);
  if (!source) return error(404, "NOT_FOUND");
  return new Response(source.canonicalJson, {
    status: 200,
    headers: {
      ...NO_STORE,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(source.canonicalJson, "utf8")),
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function GET(req: Request) {
  return publicHttpResponse(async () => {
    try {
      return await handle(req);
    } catch {
      return error(500, "SOURCE_FAILED");
    }
  }, "api/wireframe-source/json/route.ts");
}
