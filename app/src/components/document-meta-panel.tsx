"use client";

import { useEntityUrls, useTenantHost } from "@/contexts/tenant-host";
import { externalUrlFor, type EntityTarget } from "@/lib/tenant-host";
import { TaskLink } from "@/components/task-link";
import { Check, Link2, RefreshCw, Unlink2 } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { DocumentProviderDetailsView } from "@/components/document-provider-details";
import { SectionMoreRow } from "@/components/sidebar-section-more-row";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PendingIcon } from "@/components/ui/pending-icon";
import { useAsyncWrite } from "@/hooks/use-async-control";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  documentHasPanelActions,
  useDocumentView,
  useSelectedRevision,
  type DocumentViewState,
} from "@/contexts/document-view";
import { documentPath, withActingTaskContext } from "@/lib/entity-urls";
import { sidebarNestedRowIndent, sidebarSectionLabel } from "@/lib/sidebar-vocab";
import { stripMarkdownForDisplay } from "@/lib/strip-markdown";
import { cn } from "@/lib/utils";
import { actionSurfaceIsVisible } from "@/lib/action-surface";

/** Matches the right sidebar's other artifact sections. */
const REVISION_HEAD = 5;

/**
 * `.sb-row`'s 26px box (4 + 18 + 4) WITHOUT its pointer cursor and hover fill.
 *
 * Those two belong to rows that open something, which is every `.sb-row` in the
 * task sidebar. A static fact, or a row whose control carries its own hover,
 * must not light up as a whole. No negative margin either — that exists solely
 * to bleed a hover fill out to the pane edge.
 */
const FACT_ROW = "flex min-w-0 items-center gap-2 py-1 text-13 leading-[18px]";

/**
 * A label/value fact.
 *
 * Deliberately NOT `.sb-row`: that primitive carries a pointer cursor and a
 * hover fill because everything wearing it in this sidebar opens something —
 * a task, a plan, a document, a diff. A fact you cannot click must not light up
 * under the pointer. It keeps `.sb-row`'s 26px box (4 + 18 + 4) so static and
 * clickable rows sit on one rhythm, and needs none of the negative margin,
 * which exists only to bleed a hover fill to the pane edge.
 *
 * Every fact in this panel fits one line, which is the test a fact has to pass
 * to be here: a value needing its own wrapped block is a value nobody is
 * reading off a 240px rail.
 */
function Fact({
  label,
  children,
  testId,
}: {
  label: string;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <div className={FACT_ROW}>
      <span className="shrink-0 text-t3">{label}</span>
      <span className="ml-auto min-w-0 truncate text-t1" data-testid={testId}>
        {children}
      </span>
    </div>
  );
}

/** `.sect` heading with an optional action pinned to its right edge. */
function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section>
      <div className="mb-1.5 flex items-center gap-1">
        <h3 className={cn(sidebarSectionLabel, "mb-0 min-w-0 flex-1 truncate")}>{title}</h3>
        {action}
      </div>
      <div className="flex flex-col gap-0.5">{children}</div>
    </section>
  );
}

/** Copies the document's URL. The header action for the Document section. */
function CopyLinkButton({ target }: { target: EntityTarget }) {
  const { policy } = useTenantHost();
  const [copied, setCopied] = useState(false);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-testid="document-copy-link"
            aria-label="Copy document link"
            className="iconbtn size-5 shrink-0"
            onClick={() => {
              const url = externalUrlFor(
                target,
                policy,
                policy.subdomains ? policy.canonicalOrigin : window.location.origin,
              );
              void navigator.clipboard.writeText(url).then(
                () => {
                  setCopied(true);
                  window.setTimeout(() => {
                    setCopied(false);
                  }, 1500);
                },
                () => {
                  toast.error("Could not copy the link");
                },
              );
            }}
          />
        }
      >
        {copied ? <Check className="size-3.5" /> : <Link2 className="size-3.5" />}
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-56">
        <span className="font-medium">Copy document link</span>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Revision history, folded like every other artifact list in this sidebar:
 * newest five, then a `SectionMoreRow` for the tail.
 *
 * One row per revision, and the row IS the link to that exact revision — the
 * same "the row is the action" contract the sidebar's document, plan and diff
 * rows keep. It carries the version, the rationale, and the date; the actor id
 * and the result ref were an expansion nobody could act on from here, and both
 * are on the revision page the row opens.
 */
function RevisionHistorySection({ view, viewId }: { view: DocumentViewState; viewId: string }) {
  const { document, actingTaskId } = view;
  const [tailOpen, setTailOpen] = useState(false);
  const { selectedRevisionId, selectRevision, editing } = useSelectedRevision(viewId);
  // The column reads the held revision, or the current one when nothing is
  // held. The open editor is not a revision, so no row is highlighted then.
  const shownRevisionId = editing ? null : (selectedRevisionId ?? document.revision.id);
  const history = trpc.document.revisions.useQuery({
    projectId: document.projectId,
    documentId: document.id,
    ...(actingTaskId ? { actingTaskId } : {}),
  });

  // `document.revisions` returns newest-first; the head is simply the first five.
  const revisions = history.data ?? [];
  const head = revisions.slice(0, REVISION_HEAD);
  const tail = revisions.slice(REVISION_HEAD);

  // No spinner: sidebar sections in this app wait by not existing yet, so a
  // heading never paints and then rearranges itself under the reader. Same
  // contract as the task panel's Documents, Changes and Memories sections.
  if (history.isLoading) return null;
  if (history.error) {
    return (
      <Section title="Revision history">
        <p role="alert" className="text-11 text-[var(--tone-error)]">
          {history.error.message}
        </p>
      </Section>
    );
  }
  if (revisions.length === 0) return null;

  // `.agent-chip`, the right sidebar's ONE selected-row treatment: a carve-out
  // tab merged into the content surface when held. Its `fit-content` width is
  // load-bearing for the same reason it is on agents — this row toggles what
  // the main column shows, and a full-width target turns a stray click in the
  // section into a silent view change.
  // Rows behind the fold step in under it, the way the left sidebar's done
  // rows nest under their toggle; the head rows sit on the section edge.
  const renderRevision = (revision: (typeof revisions)[number], folded: boolean) => {
    const selected = shownRevisionId === revision.id;
    return (
      <button
        key={revision.id}
        type="button"
        data-testid="document-revision-card"
        aria-pressed={selected}
        className={cn("agent-chip", folded && sidebarNestedRowIndent, selected && "sel")}
        title={`v${String(revision.version)} · ${new Date(revision.createdAt).toLocaleString()} · ${stripMarkdownForDisplay(revision.rationale, 500)}`}
        onClick={() => {
          if (!selected) selectRevision(revision.id);
        }}
      >
        {/* Mono on the version alone, not the whole chip as agents do: the
            rationale is prose — it is the only thing here anyone reads, and why
            each version exists is what a history is FOR. A version number and a
            date without it is a list of timestamps. */}
        <span className="shrink-0 font-mono text-t3">v{String(revision.version)}</span>
        <span className="min-w-0 truncate text-t1" data-testid="document-revision-rationale">
          {stripMarkdownForDisplay(revision.rationale, 200)}
        </span>
        <span className="shrink-0 font-mono text-t3" data-testid="document-revision-created-at">
          {new Date(revision.createdAt).toLocaleDateString()}
        </span>
      </button>
    );
  };

  return (
    <section data-testid="document-revision-history">
      <h3 className={sidebarSectionLabel}>Revision history</h3>
      <div className="flex flex-col gap-0.5">
        {head.map((revision) => renderRevision(revision, false))}
        <SectionMoreRow
          testId="document-revisions-more"
          noun="older"
          hiddenCount={tail.length}
          open={tailOpen}
          onToggle={() => {
            setTailOpen((current) => !current);
          }}
        />
        {tailOpen ? tail.map((revision) => renderRevision(revision, true)) : null}
      </div>
    </section>
  );
}

export interface AttachmentAccessProjection {
  projectId: string;
  documentId: string;
  actingTaskId: string | undefined;
  attachment:
    | { id: string; role: "reference" | "dependency"; agentAccess: "read" | "edit" }
    | null
    | undefined;
}

export interface AttachmentAccessDraft {
  /** Document, acting task, attachment, and stored values the draft was taken from. */
  key: string;
  role: "reference" | "dependency";
  agentAccess: "read" | "edit";
}

/**
 * Keep the unsaved role/access choice while the projection is the same
 * attachment with the same stored values; otherwise restart from the stored ones.
 */
export function attachmentAccessDraft(
  previous: AttachmentAccessDraft | null,
  projection: AttachmentAccessProjection | null,
): AttachmentAccessDraft {
  const attachment = projection?.attachment ?? null;
  const key = JSON.stringify([
    projection?.projectId ?? null,
    projection?.documentId ?? null,
    projection?.actingTaskId ?? null,
    attachment?.id ?? null,
    attachment?.role ?? null,
    attachment?.agentAccess ?? null,
  ]);
  if (previous?.key === key) return previous;
  return {
    key,
    role: attachment?.role ?? "reference",
    agentAccess: attachment?.agentAccess ?? "read",
  };
}

type AttachmentAction = "attach" | "access" | "detach";
interface AttachmentOwner {
  projectId: string;
  documentId: string;
  taskId: string;
}

/** The drawer's Details scroll, so a refusal under the buttons can land below the fold. */
function revealRefusal(node: HTMLElement | null) {
  node?.scrollIntoView({ block: "nearest" });
}

/**
 * The attachment actions — Attach / Update access / Detach with the role and
 * agent-access inputs they read — for the sidebar footer. Promote and Delete
 * are in the header's `DocumentActionsMenu`, beside Edit.
 */
export function DocumentMetaActions({ viewId }: { viewId: string }) {
  const view = useDocumentView(viewId);
  const utils = trpc.useUtils();
  const projection = view
    ? {
        projectId: view.document.projectId,
        documentId: view.document.id,
        actingTaskId: view.actingTaskId,
        attachment: view.document.attachment,
      }
    : null;
  const [storedDraft, setDraft] = useState(() => attachmentAccessDraft(null, projection));
  const owner = JSON.stringify([
    projection?.projectId,
    projection?.documentId,
    projection?.actingTaskId,
  ]);
  const actions = useRef<HTMLDivElement>(null);
  const [errors, setErrors] = useState<
    Partial<Record<AttachmentAction, { owner: string; message: string }>>
  >({});
  const [submitted, setSubmitted] = useState<{
    owner: string;
    baseKey: string;
    role: AttachmentAccessDraft["role"];
    agentAccess: AttachmentAccessDraft["agentAccess"];
  }>();
  const fresh = attachmentAccessDraft(storedDraft, projection);
  let draft = fresh;
  if (fresh !== storedDraft) {
    // The server advances the baseline for our own write. Keep any choices
    // made after submitting it; an unrelated attachment still resets the draft.
    if (
      submitted?.owner === owner &&
      submitted.baseKey === storedDraft.key &&
      fresh.role === submitted.role &&
      fresh.agentAccess === submitted.agentAccess
    ) {
      draft = {
        ...fresh,
        role: storedDraft.role === submitted.role ? fresh.role : storedDraft.role,
        agentAccess:
          storedDraft.agentAccess === submitted.agentAccess
            ? fresh.agentAccess
            : storedDraft.agentAccess,
      };
    }
    setSubmitted(undefined);
    setDraft(draft);
  }
  const { role, agentAccess } = draft;
  const setRole = (next: AttachmentAccessDraft["role"]) => {
    setDraft({ ...draft, role: next });
  };
  const setAgentAccess = (next: AttachmentAccessDraft["agentAccess"]) => {
    setDraft({ ...draft, agentAccess: next });
  };
  const projectId = view?.document.projectId ?? "";
  const documentId = view?.document.id ?? "";

  const refresh = async ({ projectId }: AttachmentOwner) => {
    await Promise.all([
      utils.document.list.invalidate({ projectId }),
      utils.document.groupCounts.invalidate({ projectId }),
      // By project: a drawer opened from a link reads the document by its
      // number, so its query holds no document id to match.
      utils.document.get.invalidate({ projectId }),
    ]);
  };
  function clearError(action: AttachmentAction) {
    setErrors((current) => ({ ...current, [action]: undefined }));
  }
  function reportFailure(action: AttachmentAction, target: AttachmentOwner, message: string) {
    const targetOwner = JSON.stringify([target.projectId, target.documentId, target.taskId]);
    const host = actions.current;
    if (host?.dataset.attachmentOwner === targetOwner && action !== "detach") {
      setSubmitted((current) => (current?.owner === targetOwner ? undefined : current));
    }
    if (
      host?.dataset.attachmentOwner === targetOwner &&
      actionSurfaceIsVisible(
        host.querySelector<HTMLElement>(`[data-attachment-action="${action}"]`),
      )
    ) {
      setErrors((current) => ({ ...current, [action]: { owner: targetOwner, message } }));
    } else toast.error(message);
  }
  const attach = trpc.document.attach.useMutation({
    onSuccess: async (_result, target) => {
      await refresh(target);
      toast.success("Document attached to task");
    },
    onError: (error, target) => {
      reportFailure("attach", target, error.message);
    },
  });
  const updateAccess = trpc.document.updateAttachmentAccess.useMutation({
    onSuccess: (_result, target) => refresh(target),
    onError: (error, target) => {
      reportFailure("access", target, error.message);
    },
  });
  const detach = trpc.document.detach.useMutation({
    onSuccess: async (_result, target) => {
      await refresh(target);
      toast.success("Document detached from task");
    },
    onError: (error, target) => {
      reportFailure("detach", target, error.message);
    },
  });

  const accessWrite = useAsyncWrite({
    key: `${documentId}:${view?.actingTaskId ?? ""}:access`,
    write: updateAccess.mutateAsync,
  });

  if (!view || !documentHasPanelActions(view) || view.actingTaskId === undefined) return null;
  const { document, actingTaskId } = view;
  const primaryAction = document.attachment ? "access" : "attach";
  const visibleActions: AttachmentAction[] = document.attachment
    ? ["access", "detach"]
    : ["attach"];

  return (
    <>
      <div className="mb-1 flex flex-col gap-0.5">
        <div className={FACT_ROW}>
          <span className="shrink-0 text-t3">Role</span>
          <Select
            value={role}
            onValueChange={(value) => {
              if (value === "reference" || value === "dependency") setRole(value);
            }}
          >
            <SelectTrigger
              size="sm"
              aria-label={`Attachment role for ${document.title}`}
              {...accessWrite.asyncProps}
              className="async-outer ml-auto h-6 w-28 border-transparent bg-transparent hover:bg-bubble"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="reference">Reference</SelectItem>
              <SelectItem value="dependency">Dependency</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className={FACT_ROW}>
          <span className="shrink-0 text-t3">Agent access</span>
          <Select
            value={agentAccess}
            onValueChange={(value) => {
              if (value === "read" || value === "edit") setAgentAccess(value);
            }}
          >
            <SelectTrigger
              size="sm"
              aria-label={`Agent access for ${document.title}`}
              {...accessWrite.asyncProps}
              className="async-outer ml-auto h-6 w-28 border-transparent bg-transparent hover:bg-bubble"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="read">Read</SelectItem>
              <SelectItem value="edit">Edit</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      <div
        ref={actions}
        data-attachment-owner={owner}
        className="flex flex-wrap justify-around gap-x-2"
      >
        <button
          type="button"
          className="sb-action"
          disabled={attach.isPending || accessWrite.state === "saving"}
          data-attachment-action={primaryAction}
          onClick={() => {
            clearError(primaryAction);
            setSubmitted({ owner, baseKey: draft.key, role, agentAccess });
            // An existing attachment keeps the revision it consumed: updating
            // role or access never advances the agent-visible revision.
            if (document.attachment) {
              void accessWrite.track(
                updateAccess
                  .mutateAsync({
                    projectId,
                    documentId,
                    taskId: actingTaskId,
                    role,
                    agentAccess,
                  })
                  .then(
                    () => ({ ok: true }),
                    () => ({ ok: false }),
                  ),
              );
              return;
            }
            attach.mutate({
              projectId,
              documentId,
              taskId: actingTaskId,
              revisionId: document.revision.id,
              role,
              agentAccess,
            });
          }}
        >
          <PendingIcon
            pending={attach.isPending || accessWrite.state === "saving"}
            icon={document.attachment ? Check : Link2}
            className="size-3.5"
          />
          {document.attachment ? "Update access" : "Attach to task"}
        </button>
        {document.attachment ? (
          <button
            type="button"
            className="sb-action"
            disabled={detach.isPending}
            data-attachment-action="detach"
            onClick={() => {
              clearError("detach");
              detach.mutate({ projectId, documentId, taskId: actingTaskId });
            }}
          >
            <PendingIcon pending={detach.isPending} icon={Unlink2} className="size-3.5" />
            Detach
          </button>
        ) : null}
      </div>
      {visibleActions.map((action) => {
        const entry = errors[action];
        return entry?.owner === owner ? (
          <p
            key={action}
            ref={revealRefusal}
            role="alert"
            className="mt-1 scroll-mb-4 text-13 text-destructive wrap-anywhere"
            data-testid="document-mutation-refusal"
          >
            {entry.message}
          </p>
        ) : null;
      })}
    </>
  );
}

/**
 * What is true ABOUT a document, beside the document itself.
 *
 * Reads what the mounted editor published rather than fetching: see
 * `contexts/document-view`. Designed against the rail's 240px FLOOR, not its
 * 288px default.
 *
 * Deliberately NOT everything the record holds. Kind is already a badge beside
 * the title; the body's length is visible by scrolling; the revision ULID and
 * the result ref are identifiers no one reads off a wall, and retention only
 * means something at the moment it refuses a delete — which it says then, in
 * the refusal.
 */
export function DocumentMetaPanel({
  viewId,
  variant = "sidebar",
}: {
  viewId: string;
  variant?: "sidebar" | "drawer";
}) {
  const { taskPath } = useEntityUrls();
  const view = useDocumentView(viewId);
  const [drawerOpen, setDrawerOpen] = useState(false);
  if (!view) return null;
  const { document, accountSlug, projectSlug, actingTaskId } = view;
  const providerBacking = document.backing.kind === "provider" ? document.backing : null;
  const mirror = document.canvasMirror;

  const body = (
    <div
      className={cn(
        "flex flex-col gap-6",
        // The drawer's editor below owns the scrolling; an open Details must
        // not take its height, so it scrolls within a cap of its own.
        variant === "drawer" && "max-h-[40vh] overflow-y-auto px-5 py-4",
      )}
    >
      <Section
        title="Document"
        action={
          <CopyLinkButton
            target={{
              accountSlug,
              canonicalPath: withActingTaskContext(
                documentPath(accountSlug, projectSlug, document.seq),
                actingTaskId,
              ),
            }}
          />
        }
      >
        <Fact label="Placement">
          {document.placement === "library" ? "Library" : "Task document"}
        </Fact>
        <Fact label="Updated" testId="document-updated-at">
          {new Date(document.updatedAt).toLocaleString()}
        </Fact>
        {/* Access is acting-task-relative, and the acting task comes from the
            route that opened this document — a task's Documents row, or a
            `?actingTaskId=` link. There is no picker: attaching a document to
            a task is something you do FROM the task, where the relationship
            already lives, not by choosing a task out of a list on the
            document. */}
        <Fact label="Agent access">{document.access.edit ? "Edit" : "Read only"}</Fact>
        {document.attachment ? <Fact label="Attached as">{document.attachment.role}</Fact> : null}
        {document.task ? (
          // A real `.sb-row`: this one navigates, so the hover fill is earned.
          <TaskLink
            data-testid="document-task-link"
            className="sb-row"
            href={taskPath(accountSlug, projectSlug, document.task.number)}
            title={`produced by #${String(document.task.number)} ${document.task.title}`}
          >
            <span className="shrink-0 text-t3">Produced by</span>
            <span className="ml-auto shrink-0 font-mono text-11 text-t3">
              →#{String(document.task.number)}
            </span>
            <span className="min-w-0 truncate text-t1">{document.task.title}</span>
          </TaskLink>
        ) : document.sourceTask.deleted && document.sourceTask.wire ? (
          <Fact label="Source" testId="document-deleted-source">
            {document.sourceTask.wire} · {document.sourceTask.title ?? "Deleted source task"} ·
            deleted
          </Fact>
        ) : null}
      </Section>

      {providerBacking ? (
        <section data-testid="document-provider-live-details">
          <h3 className={sidebarSectionLabel}>Provider</h3>
          <p
            className="mb-1.5 text-11 text-t3"
            data-testid={
              view.activeEditableCanvas
                ? "document-provider-editable"
                : "document-provider-read-only"
            }
          >
            {view.activeEditableCanvas
              ? `Edits are merged with the live ${providerBacking.integrationName} Canvas. Slack read-back becomes the saved revision.`
              : `Native editing and deletion are unavailable while the live ${providerBacking.integrationName} binding exists.`}
          </p>
          <DocumentProviderDetailsView
            layout="stack"
            provider={
              view.providerStopped
                ? { ...providerBacking, availability: "unavailable" }
                : providerBacking
            }
            access={document.access}
            retention={document.retention}
          />
        </section>
      ) : null}

      {mirror ? (
        <Section
          title="Canvas"
          action={
            view.mirrorDegraded ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      data-testid="document-canvas-remirror"
                      aria-label="Republish canvas"
                      className="iconbtn size-5 shrink-0 text-[var(--tone-attention)]"
                      disabled={view.rebuildPending}
                      onClick={view.rebuildCanvas}
                    />
                  }
                >
                  <PendingIcon
                    pending={view.rebuildPending}
                    icon={RefreshCw}
                    className="size-3.5"
                  />
                </TooltipTrigger>
                {/* One flex child, not two: `TooltipContent` is an
                    `inline-flex … items-center`, so sibling spans lay out side
                    by side and neither can shrink below its content. The
                    machine reason string stays out of here — it is already the
                    Mirror row's value, and it is not a sentence. */}
                <TooltipContent side="bottom" className="max-w-56">
                  <span className="flex flex-col gap-0.5">
                    <span className="font-medium">Republish canvas</span>
                    <span className="text-t3">
                      Mirroring stopped. Republishing abandons the current canvas and provisions a
                      new one from this document.
                    </span>
                  </span>
                </TooltipContent>
              </Tooltip>
            ) : null
          }
        >
          <Fact label="Mirror">{mirror.status.replaceAll("_", " ")}</Fact>
        </Section>
      ) : null}

      <RevisionHistorySection view={view} viewId={viewId} />

      {/* The drawer has no footer to put them in, so it keeps the attachment
          actions with the facts. On the page they render in the sidebar footer. */}
      {variant === "drawer" ? <DocumentMetaActions viewId={viewId} /> : null}
    </div>
  );

  if (variant === "drawer") {
    return (
      <section className="shrink-0 border-b border-line" data-testid="document-meta-panel">
        <button
          type="button"
          className="sect flex w-full cursor-pointer items-center gap-2 px-5 py-3 text-left hover:text-t1"
          aria-expanded={drawerOpen}
          onClick={() => {
            setDrawerOpen((current) => !current);
          }}
        >
          Details
          <span className="ml-auto text-11 text-t3">{drawerOpen ? "Hide" : "Show"}</span>
        </button>
        {drawerOpen ? body : null}
      </section>
    );
  }

  return <div data-testid="document-meta-panel">{body}</div>;
}
