import { publicHttpResponse } from "@/server/public-error";
import { NextResponse } from "next/server";
import { getAuth } from "@/server/auth/auth";
import { gateSessionHttp } from "@/server/auth/access-gate-http";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { IMAGE_MAX_BYTES, type ImageKind } from "@/lib/images";
import {
  ImageOwnerGoneError,
  authorizeImageOwner,
  checkPng,
  writeOwnerImage,
} from "@/server/images";
import { publishRoleChanged } from "@/server/engine/user-signals";
import { readBoundedFormData } from "@/server/api/bounded-body";

export const runtime = "nodejs";

const MULTIPART_OVERHEAD_BYTES = 16 * 1024;
const KINDS: readonly ImageKind[] = ["user", "account", "role"];

function field(form: FormData, name: string): string | null {
  const value = form.get(name);
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * `POST /api/images` — set a user avatar, organization logo or role image.
 * Multipart `{ kind, targetId, projectId? (role), file }`. The browser has
 * already cropped and scaled the picture to a square PNG; anything that is not
 * a PNG within `IMAGE_SIZE_PX` and `IMAGE_MAX_BYTES` is refused. Foreign and
 * absent targets are the same 404.
 */
export async function POST(req: Request) {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();
    const contentLength = Number.parseInt(req.headers.get("content-length") ?? "", 10);
    if (!Number.isNaN(contentLength) && contentLength > IMAGE_MAX_BYTES + MULTIPART_OVERHEAD_BYTES)
      return NextResponse.json(
        { error: "FILE_TOO_LARGE", maxBytes: IMAGE_MAX_BYTES },
        { status: 413 },
      );

    const auth = await getAuth();
    const session = await auth.api.getSession({ headers: req.headers });
    const refusal = await gateSessionHttp(req, session);
    if (refusal) return refusal;
    if (!session) return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });

    // Content-Length is optional (chunked, HTTP/2): the read itself enforces the cap.
    const parsed = await readBoundedFormData(req, IMAGE_MAX_BYTES + MULTIPART_OVERHEAD_BYTES);
    if (!parsed.ok)
      return parsed.reason === "too_large"
        ? NextResponse.json({ error: "FILE_TOO_LARGE", maxBytes: IMAGE_MAX_BYTES }, { status: 413 })
        : NextResponse.json({ error: "INVALID_FORM_DATA" }, { status: 400 });
    const form = parsed.form;
    const kind = field(form, "kind");
    const targetId = field(form, "targetId");
    const file = form.get("file");
    if (!kind || !KINDS.includes(kind as ImageKind) || !targetId)
      return NextResponse.json({ error: "INVALID_TARGET" }, { status: 400 });
    if (!(file instanceof File))
      return NextResponse.json({ error: "MISSING_FILE" }, { status: 400 });
    if (file.size > IMAGE_MAX_BYTES)
      return NextResponse.json(
        { error: "FILE_TOO_LARGE", maxBytes: IMAGE_MAX_BYTES },
        { status: 413 },
      );

    const body = Buffer.from(await file.arrayBuffer());
    const check = checkPng(body);
    if (check === "too_large")
      return NextResponse.json(
        { error: "FILE_TOO_LARGE", maxBytes: IMAGE_MAX_BYTES },
        { status: 413 },
      );
    if (check !== "ok")
      return NextResponse.json(
        { error: "INVALID_IMAGE", message: `The image is not an accepted PNG (${check})` },
        { status: 400 },
      );

    const db = getDb();
    const projectId = field(form, "projectId");
    const owner = await authorizeImageOwner(db, session.user.id, {
      kind: kind as ImageKind,
      targetId,
      projectId,
    });
    if (!owner)
      return NextResponse.json(
        {
          error: "NOT_FOUND",
          message: `${kind} ${targetId} was not found or you cannot edit its image`,
        },
        { status: 404 },
      );

    let written: { id: string; path: string };
    try {
      written = await writeOwnerImage(db, { owner, body, createdBy: session.user.id });
    } catch (error) {
      if (error instanceof ImageOwnerGoneError)
        return NextResponse.json(
          {
            error: "NOT_FOUND",
            message: `${kind} ${targetId} was deleted while its image was saved`,
          },
          { status: 404 },
        );
      throw error;
    }
    if (owner.kind === "role" && projectId) await publishRoleChanged(db, projectId);
    return NextResponse.json({ id: written.id, url: written.path });
  }, "api/images/route.ts");
}
