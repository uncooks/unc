import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { publicHttpResponse } from "@/server/public-error";
import path from "path";
import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { gateSessionHttp } from "@/server/auth/access-gate-http";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { tasks } from "@/server/db/schema";
import { serverEnv } from "@/env/server";
import { writeUpload } from "@/server/storage/uploads";
import { getProjectForUser } from "@/server/trpc/access";
import { readBoundedFormData } from "@/server/api/bounded-body";

export const runtime = "nodejs";

/** Multipart overhead allowance: headers, boundary, field names, etc. */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024; // 64 KiB

/** Sanitize an upload filename: strip path traversal, leading slashes, NUL chars. */
function sanitizeFilename(raw: string): string | null {
  // Remove NUL bytes
  let name = raw.replace(/\0/g, "");
  // Collapse to basename (strip any path separators)
  name = path.basename(name);
  // Strip leading dots-only names (., ..)
  if (name === "" || /^\.+$/.test(name)) return null;
  return name;
}

export async function POST(req: Request) {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();

    const { UPLOADS_MAX_FILE_BYTES } = serverEnv();

    // A declared oversized body is refused before auth; the bounded read below
    // holds the same cap when Content-Length is absent.
    const contentLength = req.headers.get("content-length");
    if (contentLength !== null) {
      const len = parseInt(contentLength, 10);
      if (!isNaN(len) && len > UPLOADS_MAX_FILE_BYTES + MULTIPART_OVERHEAD_BYTES) {
        return NextResponse.json(
          { error: "FILE_TOO_LARGE", maxBytes: UPLOADS_MAX_FILE_BYTES },
          { status: 413 },
        );
      }
    }

    const auth = await getAuth();
    const raw = await auth.api.getSession({ headers: req.headers });
    const refusal = await gateSessionHttp(req, raw);
    if (refusal) return refusal;
    if (!raw) {
      return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
    }

    const db = getDb();

    // Content-Length is optional (chunked, HTTP/2): the read itself enforces the cap.
    const body = await readBoundedFormData(req, UPLOADS_MAX_FILE_BYTES + MULTIPART_OVERHEAD_BYTES);
    if (!body.ok) {
      return body.reason === "too_large"
        ? NextResponse.json(
            { error: "FILE_TOO_LARGE", maxBytes: UPLOADS_MAX_FILE_BYTES },
            { status: 413 },
          )
        : NextResponse.json({ error: "INVALID_FORM_DATA" }, { status: 400 });
    }
    const formData = body.form;

    const projectId = formData.get("projectId");
    const taskId = formData.get("taskId");
    const draftId = formData.get("draftId");
    const file = formData.get("file");

    if (typeof projectId !== "string" || projectId.length === 0) {
      return NextResponse.json({ error: "MISSING_PROJECT_ID" }, { status: 400 });
    }

    // Exactly one of taskId / draftId must be set
    const taskIdStr = typeof taskId === "string" && taskId.length > 0 ? taskId : null;
    const draftIdStr = typeof draftId === "string" && draftId.length > 0 ? draftId : null;
    if ((taskIdStr !== null) === (draftIdStr !== null)) {
      return NextResponse.json(
        { error: "EXACTLY_ONE_OF_TASK_ID_OR_DRAFT_ID_REQUIRED" },
        { status: 400 },
      );
    }

    if (!(file instanceof File)) {
      return NextResponse.json({ error: "MISSING_FILE" }, { status: 400 });
    }

    // Second-line size defence after body is parsed
    if (file.size > UPLOADS_MAX_FILE_BYTES) {
      return NextResponse.json(
        { error: "FILE_TOO_LARGE", maxBytes: UPLOADS_MAX_FILE_BYTES },
        { status: 413 },
      );
    }

    const rawFilename = file.name;
    const filename = sanitizeFilename(rawFilename);
    if (!filename) {
      return NextResponse.json({ error: "INVALID_FILENAME" }, { status: 400 });
    }

    try {
      await getProjectForUser(db, raw.user.id, projectId);
    } catch {
      return NextResponse.json({ error: "PROJECT_NOT_FOUND" }, { status: 404 });
    }

    // The caller may write into `projectId` — but `taskId` is a second, separate
    // id, and `uploads.project_id` is denormalized with nothing in the schema
    // tying it to the referenced task's project. Without this check a row with
    // `project_id` = the caller's and `task_id` = somebody else's task is
    // insertable, which is a cross-tenant write dressed up as an ordinary upload.
    // This is the write-site counterpart of the read-side scoping in
    // `extractAndAttachUploads`; that helper's `tasks.projectId` predicate stays
    // where it is and becomes defence in depth, since it is the thing that has to
    // hold if a row like this ever gets in by another route.
    //
    // One query, and the same 404 body whether the task is absent or simply in
    // another project — "exists but isn't yours" must not be distinguishable from
    // "doesn't exist". Checked before anything is written to disk so a *refused*
    // request leaves no orphaned file behind; a request that is accepted here and
    // then fails to persist is handled by the compensating delete below.
    //
    // This is an application-level invariant, not a database one. Nothing in the
    // schema stops `uploads.project_id` from disagreeing with the referenced
    // task's project — a DB-level guarantee would need a unique key on
    // `tasks (id, project_id)` and a composite FK from `uploads`. Until then this
    // check and `extractAndAttachUploads`'s read-side predicate are what hold the
    // invariant up, which is exactly why the latter stays in place.
    if (taskIdStr !== null) {
      const taskRows = await db
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            eq(tasks.id, taskIdStr),
            eq(tasks.projectId, projectId),
            taskVisibleToUserSql(raw.user.id),
          ),
        )
        .limit(1);
      if (!taskRows[0]) {
        return NextResponse.json({ error: "TASK_NOT_FOUND" }, { status: 404 });
      }
    }

    const id = crypto.randomUUID();
    try {
      await writeUpload(db, {
        id,
        projectId,
        taskId: taskIdStr,
        draftId: draftIdStr,
        uploadedBy: raw.user.id,
        filename,
        mimeType: file.type || "application/octet-stream",
        body: Buffer.from(await file.arrayBuffer()),
      });
    } catch (error) {
      console.error("[api/upload] writeUpload failed:", error);
      return NextResponse.json(
        {
          error: "UPLOAD_FAILED",
          message: `Could not store ${filename} (${String(file.size)} bytes)`,
        },
        { status: 500 },
      );
    }

    return NextResponse.json({
      id,
      filename,
      size: file.size,
      mimeType: file.type || "application/octet-stream",
    });
  }, "api/upload/route.ts");
}
