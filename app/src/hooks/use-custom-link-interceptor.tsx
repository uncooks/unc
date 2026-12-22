"use client";

import {
  useCallback,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { toast } from "sonner";
import { errorDetail } from "@/lib/error-text";
import { trpc } from "@/components/providers";
import { useArtifactDialogContext } from "@/contexts/artifact-dialog";
import { useRouteEntities } from "@/contexts/route-entities";
import { useMemoryLinkContext } from "@/contexts/memory-link";
import { useRoleLinkContext } from "@/contexts/role-link";
import { useSettingsModal } from "@/contexts/settings-modal";
import { useUncLink } from "@/contexts/unc-link";
import { useDocumentDiffDrawer } from "@/contexts/document-diff-drawer";
import { CUSTOM_LINK_PROTOCOL_RE, parseCustomLink, type CustomLink } from "@/lib/custom-link";
import { resolveFileLinkUrl } from "@/lib/repo-blob-url";
import { repositoryFileUrl, type RepositoryFileLinks } from "@/lib/task-repository-pair";
import { useProjectSlugs } from "@/contexts/project-slugs";
import { resolveUncProjectId, unopenableProjectMessage } from "@/lib/ref-project";

const ROLE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface CustomLinkInterceptorOptions {
  editable: boolean;
  projectId?: string;
  /** null explicitly suppresses route-task inheritance for project-level drafts. */
  taskId?: string | null;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  /** Where file references open; overrides `repoUrl` and `defaultBranch`. */
  fileLinks?: RepositoryFileLinks;
  uploadLinkCurrent?: () => boolean;
}

interface CustomLinkInterceptorResult {
  effectiveProjectId?: string;
  effectiveTaskId?: string;
  onMouseDownCapture: (event: ReactMouseEvent<HTMLElement>) => void;
  onClickCapture: (event: ReactMouseEvent<HTMLElement>) => void;
  onTouchStartCapture: (event: ReactTouchEvent<HTMLElement>) => void;
  onTouchEndCapture: () => void;
  onTouchMoveCapture: () => void;
}

function closestAnchor(target: EventTarget | null): HTMLAnchorElement | null {
  return target instanceof Element ? target.closest("a") : null;
}

/** Release only the source editor's focus and selection before a drawer takes over. */
function releaseEditorSelection(anchor: HTMLAnchorElement): void {
  const editor = anchor.closest<HTMLElement>(".ProseMirror");
  if (!editor) return;
  const doc = anchor.ownerDocument;
  const active = doc.activeElement;
  if (active instanceof HTMLElement && editor.contains(active)) active.blur();
  const selection = doc.getSelection();
  if (
    selection &&
    (editor.contains(selection.anchorNode) || editor.contains(selection.focusNode))
  ) {
    selection.removeAllRanges();
  }
}

/**
 * A click resolution that never settles is the one failure a `.catch` cannot
 * see: no rejection, no dialog, no change to the pill — indistinguishable from
 * a click the app ignored. Bounding the wait converts it into the same message
 * every other failure produces.
 */
const RESOLVE_TIMEOUT_MS = 10_000;

function withResolveTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => {
      clearTimeout(timer);
    }),
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`timed out after ${String(RESOLVE_TIMEOUT_MS / 1000)}s`));
      }, RESOLVE_TIMEOUT_MS);
    }),
  ]);
}

interface OpenCustomLinkScope {
  projectId?: string;
  /** null explicitly suppresses route-task inheritance for project-level drafts. */
  taskId?: string | null;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  /**
   * Where file references open: one repository pair's browser address at its
   * branch, or `inert` while there is none. Overrides `repoUrl` and
   * `defaultBranch`.
   */
  fileLinks?: RepositoryFileLinks;
  uploadLinkCurrent?: () => boolean;
}

export type OpenCustomLink = (
  link: CustomLink,
  modifiers: { metaKey: boolean; ctrlKey: boolean },
  href: string,
) => void;

/**
 * Opens a parsed custom link the way a click on it in prose does: the drawer
 * stack for canonical entity refs, the role drawer for agent refs, the file viewer for uploads
 * and a repository tab for files. Explicit scope wins; route params fill omissions.
 */
export function useOpenCustomLink({
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  fileLinks,
  uploadLinkCurrent,
}: OpenCustomLinkScope): {
  effectiveProjectId?: string;
  effectiveTaskId?: string;
  openCustomLink: OpenCustomLink;
} {
  const {
    projectId: routeProjectId,
    projectSlug: routeProjectSlug,
    taskId: routeTaskId,
  } = useRouteEntities();
  const projectSlugs = useProjectSlugs();
  const { openProjectSettings } = useSettingsModal();
  const effectiveProjectId = projectId ?? routeProjectId;
  const canInheritRouteTask =
    taskId !== null && (projectId === undefined || projectId === routeProjectId);
  const effectiveTaskId =
    taskId === null ? undefined : (taskId ?? (canInheritRouteTask ? routeTaskId : undefined));

  const memoryLink = useMemoryLinkContext();
  const roleLink = useRoleLinkContext();
  const uncLink = useUncLink();
  const documentDiff = useDocumentDiffDrawer();
  const fileDialog = useArtifactDialogContext();
  const utils = trpc.useUtils();

  const openCustomLink = useCallback<OpenCustomLink>(
    (link: CustomLink, modifiers: { metaKey: boolean; ctrlKey: boolean }, href: string) => {
      /**
       * Missing scope is the OTHER way a live-looking link acts dead, and it is
       * where the last rounds of this hid: an agent-written memory rendered in
       * project settings has a project but no task, so every task-scoped kind
       * silently returned. A drawer that declines to render is not feedback.
       */
      const reportMissingScope = (kind: string, scope: "project" | "task") => {
        toast.error(`No ${scope} context for this ${kind} link`, { description: href });
      };
      switch (link.kind) {
        case "user":
          // Person refs identify a mention, not a navigation destination.
          return;
        case "memory":
          if (!effectiveProjectId || !memoryLink) {
            reportMissingScope("memory", "project");
            return;
          }
          memoryLink.openMemoryLink(link.seq, { projectId: effectiveProjectId });
          return;
        case "documentProposal":
          if (!documentDiff) {
            toast.error("Document proposals can't be opened from this view", {
              description: href,
            });
            return;
          }
          void withResolveTimeout(
            utils.document.proposalContext.fetch({
              proposalRef: href,
              ...(effectiveProjectId === undefined ? {} : { contextProjectId: effectiveProjectId }),
            }),
          )
            .then((context) => {
              documentDiff.openDocumentProposalDiff({
                projectId: context.projectId,
                taskId: context.taskId,
                proposalRef: href,
              });
            })
            .catch((error) => {
              toast.error(`Could not open document proposal: ${errorDetail(error)}`, {
                description: href,
              });
            });
          return;
        case "unc": {
          // Every kind opens the same drawer, addressed by the ref. The two
          // conditions that are known BEFORE anything opens still toast — a
          // malformed href above, and an unresolvable project here — so the
          // missing-row drawer only ever renders for a project the reader can
          // actually see. Everything else is the drawer's to render.
          const uncProjectId = resolveUncProjectId(
            link.ref.projectSlug,
            effectiveProjectId,
            routeProjectId,
            routeProjectSlug,
            projectSlugs,
          );
          if (!uncProjectId) {
            toast.error(unopenableProjectMessage(link.ref.projectSlug), {
              description: href,
            });
            return;
          }
          if (!uncLink) {
            toast.error("References can't be opened from this view", { description: href });
            return;
          }
          // A surface's `effectiveTaskId` is its OWN task: the task body passes
          // `taskId={task.id}` into its `MarkdownView`, and the Result body does
          // the same, so a document ref clicked inside a drawer for task B
          // carries B, not the route's task A. Passing it unconditionally hands
          // a cross-project document a task id from another project; dropping
          // it opens a task-owned document read-only and without its
          // attach/detach metadata. Both are wrong in the same place.
          uncLink.openUncRef(href, {
            projectId: uncProjectId,
            actingTaskId: uncProjectId === effectiveProjectId ? effectiveTaskId : undefined,
            // The surface's own task in any project: comments on an exact
            // revision it wrote go to its coordinator. Never used to read the
            // ref's own project.
            reviewTask:
              effectiveProjectId !== undefined && effectiveTaskId !== undefined
                ? { projectId: effectiveProjectId, taskId: effectiveTaskId }
                : undefined,
          });
          return;
        }
        case "agent": {
          if (!effectiveProjectId) {
            reportMissingScope("agent", "project");
            return;
          }
          if (ROLE_UUID_RE.test(link.identifier)) {
            // Plain click → the in-place role drawer; modifier click → the full
            // settings modal on the Workflows tab (settings are no longer a route,
            // so there's no separate URL/new-tab target).
            if (roleLink && !modifiers.metaKey && !modifiers.ctrlKey) {
              roleLink.openRoleLink(link.identifier, {
                projectId: effectiveProjectId,
                taskId: effectiveTaskId,
              });
              return;
            }
            openProjectSettings(effectiveProjectId, "workflows");
            return;
          }
          if (!effectiveTaskId) {
            reportMissingScope("agent", "task");
            return;
          }
          const taskIdForAgent = effectiveTaskId;
          // Resolve a wire name within this task and open the agent's role drawer,
          // or report a miss. Modifier clicks use the same resolution: a wire
          // name has no distinct page destination to open in another tab.
          // Agent UUID links do have two destinations and honor the modifier.
          void withResolveTimeout(
            utils.task.agentSlice.fetch({ projectId: effectiveProjectId, taskId: taskIdForAgent }),
          )
            .then((slice) => {
              const match = slice.agents.find((row) => row.wireName === link.identifier);
              if (!match) {
                toast.error("Agent not found on this task", { description: href });
                return;
              }
              if (roleLink) {
                roleLink.openRoleLink(match.roleId, {
                  projectId: effectiveProjectId,
                  taskId: taskIdForAgent,
                  wireName: match.wireName,
                });
                return;
              }
              openProjectSettings(effectiveProjectId, "workflows");
            })
            .catch((error) => {
              toast.error(`Could not load this task's agents: ${errorDetail(error)}`, {
                description: href,
              });
            });
          return;
        }
        case "upload":
          if (fileDialog) fileDialog.openUpload(link.uploadId);
          else toast.error("Uploads can't be opened from this view", { description: href });
          return;
        case "file": {
          // A scoped editor opens only its confirmed pair. An inert reference
          // renders without an href, so a click reaching here opens nothing.
          if (fileLinks !== undefined) {
            const scopedUrl =
              fileLinks === "inert" ? null : repositoryFileUrl(fileLinks, link.path);
            if (scopedUrl) window.open(scopedUrl, "_blank", "noopener,noreferrer");
            return;
          }
          if (uploadLinkCurrent && (!uploadLinkCurrent() || !repoUrl || !defaultBranch)) {
            toast.error("This upload’s repository link is unavailable", { description: href });
            return;
          }
          const blobUrl = resolveFileLinkUrl({ repoUrl, defaultBranch, path: link.path });
          if (blobUrl) {
            window.open(blobUrl, "_blank", "noopener,noreferrer");
          } else {
            toast.error("This project has no repository to open the file in", {
              description: href,
            });
          }
        }
      }
    },
    [
      defaultBranch,
      documentDiff,
      fileDialog,
      fileLinks,
      uploadLinkCurrent,
      effectiveProjectId,
      effectiveTaskId,
      openProjectSettings,
      projectSlugs,
      routeProjectId,
      routeProjectSlug,
      memoryLink,
      repoUrl,
      roleLink,
      uncLink,
      utils.task.agentSlice,
      utils.document.proposalContext,
    ],
  );

  return { effectiveProjectId, effectiveTaskId, openCustomLink };
}

/**
 * Shared custom-protocol behavior for every Markdown renderer. Explicit scope
 * wins; route params fill omissions for project/task pages and settings.
 */
export function useCustomLinkInterceptor({
  editable,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  fileLinks,
  uploadLinkCurrent,
}: CustomLinkInterceptorOptions): CustomLinkInterceptorResult {
  const { effectiveProjectId, effectiveTaskId, openCustomLink } = useOpenCustomLink({
    projectId,
    taskId,
    repoUrl,
    defaultBranch,
    fileLinks,
    uploadLinkCurrent,
  });
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressNextClickHrefRef = useRef<string | null>(null);

  const cancelLongPress = useCallback(() => {
    if (!longPressTimerRef.current) return;
    clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = null;
  }, []);

  const onMouseDownCapture = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    const anchor = closestAnchor(event.target);
    if (event.button !== 0 || !anchor?.classList.contains("md-ref")) return;
    // Stop ProseMirror from selecting the atom before its link activates.
    // Touchstart stays uncancelled so a drag over a pill can still scroll.
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const onClickCapture = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      const anchor = closestAnchor(event.target);
      if (!anchor) return;
      const href = anchor.getAttribute("href") ?? "";
      if (!href) return;

      if (suppressNextClickHrefRef.current === href) {
        suppressNextClickHrefRef.current = null;
        event.preventDefault();
        return;
      }

      const customLink = parseCustomLink(href);
      if (CUSTOM_LINK_PROTOCOL_RE.test(href)) {
        // Always cancel browser navigation for recognized custom schemes.
        event.preventDefault();
        // THE INVARIANT: a recognized scheme renders as a live, styled link, so
        // activating it opens or reports, except identity-only person refs. This is the one
        // place every kind's malformed input converges: a task number of zero,
        // an over-long digit run, or a nonnumeric memory ID, for example.
        // Report instead of widening the parser or letting the live-looking link do nothing.
        if (!customLink) {
          toast.error("This link is not a valid reference", { description: href });
          return;
        }
        // A pill (`a.md-ref`) is an atom: the caret cannot land inside it, so
        // a plain click or tap opens it even while editing. Only a link-mark
        // link, whose text the user may be editing, needs the modifier.
        const requiresModifierWhileEditing =
          editable &&
          !anchor.classList.contains("md-ref") &&
          (customLink.kind === "memory" ||
            customLink.kind === "documentProposal" ||
            (customLink.kind === "unc" &&
              (customLink.ref.kind === "task" ||
                customLink.ref.kind === "todo" ||
                customLink.ref.kind === "document" ||
                customLink.ref.kind === "documentRevision" ||
                customLink.ref.kind === "wireframe" ||
                customLink.ref.kind === "wireframeRevision")));
        if (requiresModifierWhileEditing && !event.metaKey && !event.ctrlKey) {
          return;
        }
        event.stopPropagation();
        releaseEditorSelection(anchor);
        openCustomLink(customLink, event, href);
        return;
      }

      if (!editable || event.metaKey || event.ctrlKey) {
        event.preventDefault();
        window.open(href, "_blank", "noopener,noreferrer");
      }
    },
    [editable, openCustomLink],
  );

  const onTouchStartCapture = useCallback(
    (event: ReactTouchEvent<HTMLElement>) => {
      cancelLongPress();
      const anchor = closestAnchor(event.target);
      // A tap already opens a pill, so it needs no long press.
      if (!anchor || anchor.classList.contains("md-ref")) return;
      const href = anchor.getAttribute("href") ?? "";
      const customLink = parseCustomLink(href);
      const supportsLongPress =
        customLink?.kind === "user" ||
        customLink?.kind === "memory" ||
        customLink?.kind === "documentProposal" ||
        (customLink?.kind === "unc" &&
          (customLink.ref.kind === "task" ||
            customLink.ref.kind === "todo" ||
            customLink.ref.kind === "document" ||
            customLink.ref.kind === "documentRevision" ||
            customLink.ref.kind === "wireframe" ||
            customLink.ref.kind === "wireframeRevision")) ||
        (customLink?.kind === "agent" && ROLE_UUID_RE.test(customLink.identifier));
      if (!customLink || !supportsLongPress) return;
      longPressTimerRef.current = setTimeout(() => {
        longPressTimerRef.current = null;
        suppressNextClickHrefRef.current = href;
        releaseEditorSelection(anchor);
        openCustomLink(customLink, { metaKey: false, ctrlKey: false }, href);
      }, 500);
    },
    [cancelLongPress, openCustomLink],
  );

  return {
    effectiveProjectId,
    effectiveTaskId,
    onMouseDownCapture,
    onClickCapture,
    onTouchStartCapture,
    onTouchEndCapture: cancelLongPress,
    onTouchMoveCapture: cancelLongPress,
  };
}
