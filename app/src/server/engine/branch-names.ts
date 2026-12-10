import { and, eq, ne } from "drizzle-orm";
import {
  customAgentBranchName,
  defaultAgentBranchName,
  isInDefaultNamespace,
  isValidBranchName,
  renderBranchName,
} from "@/lib/branch-name-template";
import { agents, gitPushRequests, projects, taskLabels, tasks } from "@/server/db/schema";
import { originChannelBranchKey } from "@/server/integrations/routing/channel-identity";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

type BranchTask = Pick<
  typeof tasks.$inferSelect,
  "id" | "projectId" | "slug" | "number" | "labelId" | "integrationOriginChannelKey"
>;

interface BranchRequest {
  wireName: string;
  suffix?: string;
}

/** Allocate fresh branch names; a stored agent branch is authoritative for reuse. */
export async function allocateAgentBranchNames(
  db: AppDbOrTx,
  task: BranchTask,
  requests: BranchRequest[],
  projectTemplate?: string | null,
): Promise<string[]> {
  const defaultName = ({ wireName, suffix }: BranchRequest) =>
    defaultAgentBranchName(task, wireName, suffix);
  let template = projectTemplate;
  let label: string | null = null;
  if (template === undefined) {
    const [configuration] = await db
      .select({ template: projects.branchNameTemplate, label: taskLabels.name })
      .from(projects)
      .leftJoin(
        taskLabels,
        and(eq(taskLabels.id, task.labelId ?? ""), eq(taskLabels.projectId, projects.id)),
      )
      .where(eq(projects.id, task.projectId))
      .limit(1);
    template = configuration?.template ?? null;
    label = configuration?.label ?? null;
  } else if (template?.includes("{label}") && task.labelId !== null) {
    const [row] = await db
      .select({ name: taskLabels.name })
      .from(taskLabels)
      .where(and(eq(taskLabels.id, task.labelId), eq(taskLabels.projectId, task.projectId)))
      .limit(1);
    label = row?.name ?? null;
  }
  if (!template) return requests.map(defaultName);
  const base = renderBranchName(template, {
    label,
    channel: originChannelBranchKey(task.integrationOriginChannelKey),
    number: task.number,
    slug: task.slug,
  });
  if (!base) return requests.map(defaultName);

  const refs = await db
    .select({ branch: agents.branchName })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(and(eq(tasks.projectId, task.projectId), ne(agents.branchName, "")))
    .union(
      db
        .select({ branch: gitPushRequests.branch })
        .from(gitPushRequests)
        .where(eq(gitPushRequests.projectId, task.projectId)),
    );
  const recorded = refs.map(({ branch }) => branch);
  return requests.map((request) => {
    const candidate = customAgentBranchName(base, request.wireName, request.suffix);
    const name =
      !isValidBranchName(candidate) ||
      isInDefaultNamespace(candidate) ||
      recorded.some(
        (branch) =>
          candidate === branch ||
          candidate.startsWith(branch + "/") ||
          branch.startsWith(candidate + "/"),
      )
        ? defaultName(request)
        : candidate;
    recorded.push(name);
    return name;
  });
}

export async function agentBranchName(
  db: AppDbOrTx,
  task: BranchTask,
  wireName: string,
  suffix = "",
  projectTemplate?: string | null,
): Promise<string> {
  const [branch] = await allocateAgentBranchNames(
    db,
    task,
    [{ wireName, suffix }],
    projectTemplate,
  );
  if (branch === undefined) throw new Error("Expected one allocated branch name");
  return branch;
}
