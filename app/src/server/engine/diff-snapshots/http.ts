import { Readable } from "node:stream";
import { and, eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { gateSessionHttp } from "@/server/auth/access-gate-http";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { diffSnapshots, tasks, projects, members } from "@/server/db/schema";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { getFileStorage } from "@/server/storage";
import { contentDisposition } from "@/server/storage/content-disposition";
import { parseByteRange, privateFileError } from "@/server/storage/serve";
import { patchStanza } from "@/lib/commit-patch";
import { admittedSnapshot, findMember, snapshotObject } from "./store";
import { memberBytes, memberStream } from "./archive";
import { sniffImage } from "./read";

async function authorized(request: Request, id: string) {
  await ensureE2ePgliteBeforeDb();
  const session = await (await getAuth()).api.getSession({ headers: request.headers });
  const refusal = await gateSessionHttp(request, session);
  if (refusal) return refusal;
  if (!session) return privateFileError(401, "UNAUTHORIZED");
  const db = getDb();
  const [row] = await db
    .select({ id: diffSnapshots.id })
    .from(diffSnapshots)
    .innerJoin(
      tasks,
      and(eq(tasks.id, diffSnapshots.taskId), eq(tasks.projectId, diffSnapshots.projectId)),
    )
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, session.user.id)),
    )
    .where(
      and(
        eq(diffSnapshots.id, id),
        admittedSnapshot(),
        projectAccessSql(projects.id),
        taskVisibleToUserSql(session.user.id),
      ),
    )
    .limit(1);
  if (!row) return privateFileError(404, "NOT_FOUND");
  return (await snapshotObject(db, row.id)) ?? privateFileError(404, "NOT_FOUND");
}
function web(stream: Readable, request: Request) {
  request.signal.addEventListener("abort", () => stream.destroy(), { once: true });
  return Readable.toWeb(stream) as ReadableStream<Uint8Array>;
}
export async function serveSnapshotContent(request: Request, id: string): Promise<Response> {
  const row = await authorized(request, id);
  if (row instanceof Response) return row;
  const url = new URL(request.url),
    path = url.searchParams.get("path"),
    side = url.searchParams.get("side");
  if (!path || path.length > 4096 || (side !== "old" && side !== "new"))
    return privateFileError(400, "INVALID_MEMBER");
  const member = findMember(row.snapshot.manifest, path, side);
  if (!member) return privateFileError(404, "NOT_FOUND");
  const storage = getFileStorage(row.blob.backend);
  const prefix = await memberBytes(storage, row.blob.objectKey, member, 65536);
  const image = sniffImage(prefix);
  const headers: Record<string, string> = {
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Type": image ?? "application/octet-stream",
    "Content-Disposition": contentDisposition(
      image ? "inline" : "attachment",
      path.split("/").pop() ?? "file",
    ),
  };
  if (image === "image/svg+xml")
    headers["Content-Security-Policy"] = "default-src 'none'; sandbox; frame-ancestors 'none'";
  if (member.method === 0) {
    headers["Accept-Ranges"] = "bytes";
    const range = parseByteRange(request.headers.get("range"), member.size);
    if (range === "unsatisfiable")
      return new Response(null, {
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${String(member.size)}` },
      });
    if (range) {
      headers["Content-Range"] =
        `bytes ${String(range.start)}-${String(range.end)}/${String(member.size)}`;
      headers["Content-Length"] = String(range.end - range.start + 1);
      return new Response(
        web(
          await storage.read(row.blob.objectKey, {
            start: member.dataOffset + range.start,
            end: member.dataOffset + range.end,
          }),
          request,
        ),
        { status: 206, headers },
      );
    }
  }
  headers["Content-Length"] = String(member.size);
  return new Response(web(await memberStream(storage, row.blob.objectKey, member), request), {
    headers,
  });
}
export async function serveSnapshotPatch(request: Request, id: string): Promise<Response> {
  const row = await authorized(request, id);
  if (row instanceof Response) return row;
  const storedRow = row;
  const storage = getFileStorage(storedRow.blob.backend);
  // Patch text is encoded as bytes for the HTTP response body.
  async function* patch() {
    for (const file of storedRow.snapshot.manifest.manifest.files) {
      const member = file.diff ? storedRow.snapshot.manifest.members[file.diff] : undefined;
      if (file.binary || !member || file.omitted.includes("diff")) {
        yield Buffer.from(
          `# ${file.path.replaceAll(/[\r\n]/g, " ")}: ${file.binary ? "binary" : "omitted"}\n`,
        );
        continue;
      }
      const prefix = await memberBytes(storage, storedRow.blob.objectKey, member, 12);
      if (!prefix.toString("utf8").startsWith("diff --git")) {
        const marker = "SNAPSHOT_PATCH_BODY";
        const stanza = patchStanza({
          path: file.path,
          ...(file.oldPath ? { oldPath: file.oldPath } : {}),
          kind: file.kind,
          diff: marker,
        });
        if (stanza) yield Buffer.from(stanza.slice(0, stanza.indexOf(marker)));
      }
      const stream = await memberStream(storage, storedRow.blob.objectKey, member);
      let last = 10;
      for await (const raw of stream as AsyncIterable<Uint8Array>) {
        last = raw[raw.length - 1] ?? last;
        yield raw;
      }
      if (last !== 10) yield Buffer.from("\n");
    }
  }
  const filename = `${(storedRow.snapshot.head ?? storedRow.snapshot.scope).replaceAll(/[^a-zA-Z0-9._-]/g, "-").slice(0, 80)}.patch`;
  return new Response(web(Readable.from(patch()), request), {
    headers: {
      "Content-Type": "text/x-patch; charset=utf-8",
      "Content-Disposition": contentDisposition("attachment", filename),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
