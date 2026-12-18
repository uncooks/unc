"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { DiagramControls } from "@/components/diagram-controls";
import { useExpandedDiagram } from "@/components/diagram-dialog";
import { type DiagramOutcome, renderDiagrams } from "@/lib/markdown-diagram";
import { useSlackMentionMarkdown } from "@/components/chat/slack-user-names";
import { cn } from "@/lib/utils";
import { renderCachedMarkdown } from "@/lib/markdown-render-cache";
import { useProjectSlug } from "@/contexts/project-slugs";
import { useCustomLinkInterceptor } from "@/hooks/use-custom-link-interceptor";
import "./milkdown-editor.css";

/**
 * Read-only Markdown. The static counterpart to `MilkdownEditor`, and the
 * default for anything the reader cannot type into — transcript bubbles,
 * drawers, previews.
 *
 * Same wrapper (`.milkdown-wrap`) and same stylesheet (`.md-prose`) as the
 * editor, so the two render identically; see `markdown-render.ts` for the
 * handful of places where the parsers disagree and what is done about each.
 *
 * What it deliberately does NOT do, because these are what made a thousand
 * read-only bubbles expensive: no ProseMirror, no editor plugins, no `window`
 * listeners (the cmd-held link cursor is an editable-only affordance — a
 * read-only link already shows a pointer), and no per-instance artifact dialog
 * (one lives at the app layout, see `contexts/artifact-dialog.tsx`).
 */
export function MarkdownView({
  value,
  className,
  streaming,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  uploadLinkCurrent,
}: {
  value: string;
  className?: string;
  /**
   * A streaming preview: a subtle pulse, and the final message's row replaces
   * this one, so an expanded diagram opens in the app's shared dialog.
   */
  streaming?: boolean;
  projectId?: string;
  /** Task scope for agent links. Pass `null` explicitly to suppress route-task inheritance. */
  taskId?: string | null;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  uploadLinkCurrent?: () => boolean;
}) {
  // The bounded browser cache reuses parsed prose across task remounts. This
  // per-row memo also keeps live updates elsewhere from touching the DOM.
  //
  // The `{__html}` WRAPPER is memoized too, and that part is not an
  // optimization — it is correctness. React 19 diffs `dangerouslySetInnerHTML`
  // by reference (`updateProperties`: `nextValue === lastValue || setProp(…)`),
  // never by the string inside it, so a fresh object literal on every render
  // re-runs `domElement.innerHTML = html` with a byte-identical string and
  // replaces every child node. That destroys a text selection the user is in
  // the middle of making, and collapses any `Range` held over this prose —
  // which is exactly how plan region comments broke: `PlanReview` stores a
  // Range per comment to paint it via `CSS.highlights`, and the node swap left
  // every one of them empty. One object per distinct source, and the DOM
  // survives.
  const resolvedValue = useSlackMentionMarkdown(value);
  const linkInterceptor = useCustomLinkInterceptor({
    editable: false,
    projectId,
    taskId,
    repoUrl,
    defaultBranch,
    uploadLinkCurrent,
  });
  // Task pills into another project name its slug. The project is the one
  // links resolve against (the prop, else the route's); without one there is
  // nothing to compare against.
  const contextProjectSlug = useProjectSlug(linkInterceptor.effectiveProjectId);
  const dangerousHtml = useMemo(
    () => ({ __html: renderCachedMarkdown(resolvedValue, contextProjectSlug) }),
    [resolvedValue, contextProjectSlug],
  );

  // Diagrams render after mount, into the DOM the memoized HTML produced; the
  // `{__html}` object is unchanged, so React never resets them.
  // Each block gets its corner controls through a portal into the block. A
  // new value replaces the blocks and their portals; the expanded diagram's
  // dialog is this view's (or the app's, while streaming), so it stays open
  // through that.
  const proseRef = useRef<HTMLDivElement>(null);
  const hasDiagrams = dangerousHtml.__html.includes('class="md-diagram"');
  const [diagrams, setDiagrams] = useState<DiagramOutcome[]>([]);
  const expanded = useExpandedDiagram(streaming === true);
  useEffect(() => {
    const root = proseRef.current;
    if (!root || !hasDiagrams) return;
    let current = true;
    void renderDiagrams(root).then((outcomes) => {
      if (current) setDiagrams(outcomes);
    });
    return () => {
      current = false;
      setDiagrams([]);
    };
  }, [dangerousHtml, hasDiagrams]);

  return (
    <div
      className={cn("milkdown-wrap min-w-0", streaming && "animate-pulse", className)}
      onMouseDownCapture={linkInterceptor.onMouseDownCapture}
      onClickCapture={linkInterceptor.onClickCapture}
      onTouchStartCapture={linkInterceptor.onTouchStartCapture}
      onTouchEndCapture={linkInterceptor.onTouchEndCapture}
      onTouchMoveCapture={linkInterceptor.onTouchMoveCapture}
    >
      {/* The rendered HTML comes from our own parser with `html: false`, so
          markup in the source is escaped rather than injected — see
          `markdown-render.ts`. */}
      <div ref={proseRef} className="md-prose" dangerouslySetInnerHTML={dangerousHtml} />
      {diagrams.map((diagram, i) =>
        diagram.el.isConnected
          ? createPortal(
              <DiagramControls
                source={diagram.source}
                error={diagram.error}
                onExpand={() => {
                  expanded.expand(diagram.el, diagram.source);
                }}
              />,
              diagram.el,
              String(i),
            )
          : null,
      )}
      {expanded.dialog}
    </div>
  );
}
