import { and, eq } from "drizzle-orm";
import { notFound, redirect } from "next/navigation";
import { signInRedirectPath } from "@/server/auth/sign-in-redirect";
import { DocumentEditor } from "@/components/document-editor";
import { DOCUMENT_PAGE_VIEW_ID } from "@/contexts/document-view";
import { getSessionCached } from "@/server/auth/session";
import { getDb } from "@/server/db/client";
import { documentRevisions } from "@/server/db/schema";
import {
  parseDocumentWireSegment,
  resolveDocumentRoute,
  resolveProjectRoute,
} from "@/server/routing/resolve";

export default async function DocumentRevisionPage({
  params,
  searchParams,
}: {
  params: Promise<{
    accountSlug: string;
    projectSlug: string;
    documentWire: string;
    revisionId: string;
  }>;
  searchParams: Promise<{ actingTaskId?: string }>;
}) {
  const { accountSlug, projectSlug, documentWire, revisionId } = await params;
  const { actingTaskId } = await searchParams;
  const session = await getSessionCached();
  if (!session) redirect(await signInRedirectPath());

  const seq = parseDocumentWireSegment(documentWire);
  if (seq === null) notFound();
  const db = getDb();
  const project = await resolveProjectRoute(db, session.user.id, accountSlug, projectSlug);
  if (!project) notFound();
  const document = await resolveDocumentRoute(db, project.id, seq);
  if (!document) notFound();
  const [revision] = await db
    .select({ id: documentRevisions.id })
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.projectId, project.id),
        eq(documentRevisions.documentId, document.id),
        eq(documentRevisions.id, revisionId),
      ),
    )
    .limit(1);
  if (!revision) notFound();

  // The document page with that revision already held — not a second page.
  // Same column, same right-sidebar panel, same way back (release the row).
  return (
    <main
      data-testid="document-revision-page"
      className="surface-page flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden"
    >
      <div className="mx-auto flex w-full max-w-4xl min-w-0 flex-1 flex-col overflow-hidden">
        <DocumentEditor
          key={document.id}
          viewId={DOCUMENT_PAGE_VIEW_ID}
          initialRevisionId={revision.id}
          projectId={project.id}
          accountSlug={accountSlug}
          projectSlug={projectSlug}
          documentId={document.id}
          actingTaskId={actingTaskId}
        />
      </div>
    </main>
  );
}
