import { notFound, redirect } from "next/navigation";
import { signInRedirectPath } from "@/server/auth/sign-in-redirect";
import { DocumentEditor } from "@/components/document-editor";
import { DOCUMENT_PAGE_VIEW_ID } from "@/contexts/document-view";
import { getSessionCached } from "@/server/auth/session";
import { getDb } from "@/server/db/client";
import {
  parseDocumentWireSegment,
  resolveDocumentRoute,
  resolveProjectRoute,
} from "@/server/routing/resolve";

export default async function DocumentPage({
  params,
  searchParams,
}: {
  params: Promise<{ accountSlug: string; projectSlug: string; documentWire: string }>;
  searchParams: Promise<{ actingTaskId?: string }>;
}) {
  const { accountSlug, projectSlug, documentWire } = await params;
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

  return (
    // Full-bleed `.surface-page` with the column centred INSIDE it, matching the
    // chat. Centring the surface itself (what `mx-auto max-w-5xl bg-content` did)
    // left shell gradient down both sides, which the sidebar's carve-out tab has
    // nothing to merge into — the tab bleeds toward a junction that must be
    // `--content` on the far side.
    // Not the scroller: the editor scrolls its own body so the heading and the
    // Slack notices above it stay put while you type (see `document-editor`).
    <main
      data-testid="document-page"
      className="surface-page flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden"
    >
      <div className="mx-auto flex w-full max-w-4xl min-w-0 flex-1 flex-col overflow-hidden">
        <DocumentEditor
          key={document.id}
          viewId={DOCUMENT_PAGE_VIEW_ID}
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
