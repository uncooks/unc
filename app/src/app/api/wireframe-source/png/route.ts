import { publicHttpResponse } from "@/server/public-error";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { captureWireframePng, WireframeCaptureError } from "@/server/wireframes/capture";
import {
  authorizeWireframeSource,
  WIREFRAME_PNG_MAX_BYTES,
  verifyWireframeSourceToken,
} from "@/server/engine/wireframe-source";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" } as const;

function error(status: number, code: string, retryAfter?: number): Response {
  return Response.json(
    { error: code },
    {
      status,
      headers: {
        ...NO_STORE,
        ...(retryAfter === undefined ? {} : { "Retry-After": String(retryAfter) }),
      },
    },
  );
}

async function handle(req: Request) {
  await ensureE2ePgliteBeforeDb();
  const token = new URL(req.url).searchParams.get("token");
  const capability = token ? await verifyWireframeSourceToken(token) : null;
  if (capability?.representation !== "png") return error(401, "UNAUTHORIZED");
  const source = await authorizeWireframeSource(getDb(), capability);
  if (!source) return error(404, "NOT_FOUND");
  try {
    const png = await captureWireframePng({
      revisionId: source.revisionId,
      jsonSha256: source.contentHash,
      rendererBuild: source.rendererBuild,
      family: capability.family,
      accountId: capability.accountId,
      hostProjectId: capability.hostProjectId,
      targetProjectId: capability.targetProjectId,
      capabilityId: capability.capabilityId,
      document: source.document,
    });
    if (png.byteLength > WIREFRAME_PNG_MAX_BYTES) {
      return error(503, "CAPTURE_TOO_LARGE", 1);
    }
    return new Response(new Uint8Array(png), {
      status: 200,
      headers: {
        ...NO_STORE,
        "Content-Type": "image/png",
        "Content-Length": String(png.byteLength),
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (cause) {
    if (cause instanceof WireframeCaptureError) {
      return error(cause.statusCode, cause.reason, cause.retryAfter);
    }
    return error(503, "CAPTURE_FAILED", 1);
  }
}

export async function GET(req: Request) {
  return publicHttpResponse(async () => {
    try {
      return await handle(req);
    } catch {
      return error(500, "SOURCE_FAILED");
    }
  }, "api/wireframe-source/png/route.ts");
}
