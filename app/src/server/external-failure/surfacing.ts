import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import {
  accounts,
  externalFailureCauses as causes,
  externalFailureBlockedWork as links,
  members,
  projects,
  tasks,
  taskParticipants,
} from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import { taskPath } from "@/lib/entity-urls";
import { externalWorkRegistration } from "./registry";

const labels: Record<string, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  slack: "Slack",
  outgoing_webhook: "Webhook",
  email: "Email",
  web_push: "Web push",
  mcp: "MCP",
  git: "Git",
  storage: "Storage",
};
export function publicExternalFailure(row: typeof causes.$inferSelect) {
  let workLabel = "External work";
  try {
    workLabel = externalWorkRegistration(row.workKind).label;
  } catch {
    /* Unknown registrations retain a fixed public label. */
  }
  const hint =
    row.hint &&
    ((row.hint.startsWith("Token lacks permission: ") && /^[A-Za-z_:, ]{1,300}$/.test(row.hint)) ||
      [
        "Repository identity could not be verified. Check repository access, then Retry",
        "Re-save the repository in project settings",
        "Repository not found or not accessible with this credential",
      ].includes(row.hint))
      ? row.hint
      : null;
  return {
    id: row.id,
    provider: labels[row.system] ?? "External system",
    workLabel,
    blockedAt: row.blockedAt,
    firstFailedAt: row.firstFailedAt,
    reason:
      row.disposition === "access"
        ? "Credential or permission access refused"
        : "Retries exhausted",
    hint,
  };
}
export async function externalFailureGroups(db: AppDb, accountId: string, userId: string) {
  const [member] = await db
    .select()
    .from(members)
    .where(and(eq(members.organizationId, accountId), eq(members.userId, userId)));
  if (!member) return [];
  const admin = member.role === "admin" || member.role === "owner";
  const participated = new Set(
    (
      await db
        .select({ id: taskParticipants.taskId })
        .from(taskParticipants)
        .where(eq(taskParticipants.userId, userId))
    ).map((row) => row.id),
  );
  const rows = await db
    .select({
      cause: causes,
      taskVisible: taskVisibleToUserSql(userId),
      taskId: links.taskId,
      linkedProjectId: links.projectId,
      task: { number: tasks.number },
      project: { slug: projects.slug, accountId: projects.accountId },
      account: { slug: accounts.slug },
    })
    .from(causes)
    .leftJoin(links, eq(links.causeId, causes.id))
    .leftJoin(tasks, eq(tasks.id, links.taskId))
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(accounts, eq(accounts.id, causes.accountId))
    .where(and(eq(causes.accountId, accountId), isNotNull(causes.blockedAt)))
    .orderBy(desc(causes.blockedAt));
  const taskLinked = new Set(rows.filter((row) => row.taskId).map((row) => row.cause.id));
  const grouped = new Map<
    string,
    {
      key: string;
      causeIds: string[];
      blockedAt: Date;
      provider: string;
      reason: string;
      hint: string | null;
      href: string | null;
      admin: boolean;
    }
  >();
  for (const row of rows) {
    if (
      (!row.taskId && taskLinked.has(row.cause.id)) ||
      (row.taskId && (row.project?.accountId !== accountId || !row.taskVisible))
    )
      continue;
    const projectId = row.linkedProjectId ?? row.cause.projectId;
    const subject = row.taskId
      ? `task:${row.taskId}`
      : projectId
        ? `project:${projectId}`
        : row.cause.integrationId
          ? `integration:${row.cause.integrationId}`
          : null;
    if (
      !subject ||
      !row.cause.blockedAt ||
      (!admin && (!row.taskId || !participated.has(row.taskId)))
    )
      continue;
    const key = `externalFailureBlocked:${accountId}:${row.cause.system}:${subject}`;
    const existing = grouped.get(key);
    if (existing) {
      if (!existing.causeIds.includes(row.cause.id)) existing.causeIds.push(row.cause.id);
      continue;
    }
    const safe = publicExternalFailure(row.cause);
    grouped.set(key, {
      key,
      causeIds: [row.cause.id],
      blockedAt: row.cause.blockedAt,
      provider: safe.provider,
      reason: safe.reason,
      hint: safe.hint,
      href:
        row.task && row.project && row.account
          ? taskPath(row.account.slug, row.project.slug, row.task.number)
          : null,
      admin,
    });
  }
  return [...grouped.values()];
}
