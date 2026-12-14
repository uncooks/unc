import { notFound, redirect } from "next/navigation";
import { signInRedirectPath } from "@/server/auth/sign-in-redirect";
import { DocumentEditor } from "@/components/document-editor";
import { DOCUMENT_PAGE_VIEW_ID } from "@/contexts/document-view";
import { getSessionCached } from "@/server/auth/session";
import { getDb } from "@/server/db/client";
import { resolveProjectRoute } from "@/server/routing/resolve";

export default async function NewDocumentPage({
  params,
}: {
  params: Promise<{ accountSlug: string; projectSlug: string }>;
}) {
  const { accountSlug, projectSlug } = await params;
  const session = await getSessionCached();
  if (!session) redirect(await signInRedirectPath());

  const project = await resolveProjectRoute(getDb(), session.user.id, accountSlug, projectSlug);
  if (!project) notFound();

  // The same surface, column and editor a saved document gets — passing no
  // document identity is what puts it in its unsaved state, so creating one and
  // then reading it is one page settling rather than two layouts.
  return (
    <main
      data-testid="document-create-page"
      className="surface-page flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden"
    >
      <div className="mx-auto flex w-full max-w-4xl min-w-0 flex-1 flex-col overflow-hidden">
        <DocumentEditor
          viewId={DOCUMENT_PAGE_VIEW_ID}
          projectId={project.id}
          accountSlug={accountSlug}
          projectSlug={projectSlug}
        />
      </div>
    </main>
  );
}
