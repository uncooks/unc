import { notFound, redirect } from "next/navigation";
import { signInRedirectPath } from "@/server/auth/sign-in-redirect";
import { ProjectManagerTasks } from "@/components/project-manager-tasks";
import { getSessionCached } from "@/server/auth/session";
import { getDb } from "@/server/db/client";
import { resolveProjectRoute } from "@/server/routing/resolve";

export default async function ProjectHomePage({
  params,
}: {
  params: Promise<{ accountSlug: string; projectSlug: string }>;
}) {
  const { accountSlug, projectSlug } = await params;
  const session = await getSessionCached();
  if (!session) {
    redirect(await signInRedirectPath());
  }
  const project = await resolveProjectRoute(getDb(), session.user.id, accountSlug, projectSlug);
  if (!project) notFound();

  return <ProjectManagerTasks projectId={project.id} />;
}
