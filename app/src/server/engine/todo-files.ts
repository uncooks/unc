import { isManagerKind } from "@/lib/manager-task";
import { isPatHost } from "@/lib/manager-task";
import { and, eq } from "drizzle-orm";
import { formatTodoRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import { projectLinks, projects, tasks, todos } from "@/server/db/schema";
import { RuntimeMaterializationBuilder } from "@/server/mcp/runtime-materialization";
import { extractUploadIds, resolveUploadRefs } from "@/server/engine/uploads";

export const TODO_FILE_THRESHOLD = 500;
type MaterializableTodo = Pick<
  typeof todos.$inferSelect,
  "taskId" | "seq" | "kind" | "content" | "resolution"
>;
export function todoFileSelection(
  todo: MaterializableTodo,
  force: boolean,
  includeContent: boolean,
) {
  return {
    contentFiled:
      includeContent &&
      todo.kind !== "todo" &&
      (todo.content.length >= TODO_FILE_THRESHOLD || (todo.kind === "assignment" && force)),
    resolutionFiled:
      todo.kind !== "todo" &&
      todo.resolution !== null &&
      todo.resolution.length >= TODO_FILE_THRESHOLD,
  };
}

/** Prepare todo files and upload capabilities without sending runtime commands. */
export async function prepareTodoFiles(
  db: AppDb,
  builder: RuntimeMaterializationBuilder,
  opts: {
    todo: MaterializableTodo;
    force: boolean;
    includeContent?: boolean;
    allowUploads?: boolean;
  },
) {
  const [task] = await db
    .select({ number: tasks.number, projectSlug: projects.slug })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, opts.todo.taskId))
    .limit(1);
  if (!task) throw new Error("Cannot read todo: task not found");
  const includeContent = opts.includeContent ?? true;
  const selection = todoFileSelection(opts.todo, opts.force, includeContent);
  const resolved =
    opts.allowUploads === false
      ? { uploads: [], unresolvedIds: [] }
      : await resolveUploadRefs(db, {
          taskId: opts.todo.taskId,
          uploadIds: extractUploadIds(
            `${includeContent ? opts.todo.content : ""}\n${opts.todo.resolution ?? ""}`,
          ),
          limit: 100 - builder.uploads.length,
        });
  const paths = builder.uploadPaths(resolved.uploads);
  const content = includeContent ? builder.rewriteUploads(opts.todo.content, paths) : null;
  const resolution =
    opts.todo.resolution === null ? null : builder.rewriteUploads(opts.todo.resolution, paths);
  const base = `${task.projectSlug}/todo/${String(task.number)}/${String(opts.todo.seq)}`;
  return {
    content: selection.contentFiled ? null : content,
    contentPath:
      selection.contentFiled && content !== null ? builder.file(`${base}.md`, content) : null,
    resolution: selection.resolutionFiled ? null : resolution,
    resolutionPath:
      selection.resolutionFiled && resolution !== null
        ? builder.file(`${base}.resolution.md`, resolution)
        : null,
    unresolvedUploadIds: resolved.unresolvedIds,
  };
}

/** A push names the source todo only when the receiving project can read it. */
export async function todoPushReadLine(
  db: AppDb,
  todo: MaterializableTodo,
  recipientTaskId: string,
): Promise<string | null> {
  const [owner] = await db
    .select({
      number: tasks.number,
      kind: tasks.kind,
      projectId: tasks.projectId,
      projectSlug: projects.slug,
      accountId: projects.accountId,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, todo.taskId))
    .limit(1);
  const [recipient] = await db
    .select({
      projectId: tasks.projectId,
      kind: tasks.kind,
      workflowId: tasks.workflowId,
      accountId: projects.accountId,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, recipientTaskId))
    .limit(1);
  if (!owner || !recipient || isManagerKind(owner) || owner.accountId !== recipient.accountId)
    return null;
  if (owner.projectId !== recipient.projectId) {
    if (isPatHost(recipient)) return null;
    const [link] = await db
      .select({ id: projectLinks.id })
      .from(projectLinks)
      .where(
        and(
          eq(projectLinks.accountId, owner.accountId),
          eq(projectLinks.sourceProjectId, recipient.projectId),
          eq(projectLinks.targetProjectId, owner.projectId),
        ),
      )
      .limit(1);
    if (!link) return null;
  }
  return `Read ${formatTodoRef(owner.projectSlug, owner.number, todo.seq)} for the full content and resolution.`;
}
