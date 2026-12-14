"use client";

import { useEffect, type DOMAttributes, type ReactNode } from "react";
import {
  Editor,
  rootCtx,
  defaultValueCtx,
  editorViewCtx,
  editorViewOptionsCtx,
  parserCtx,
  schemaCtx,
} from "@milkdown/kit/core";
import type { MilkdownPlugin } from "@milkdown/kit/ctx";
import { Milkdown, MilkdownProvider, useEditor } from "@milkdown/react";
import { commonmark } from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";
import { markdownDiffPlugins, type MarkdownDiffPolicy } from "@/lib/markdown-diff-schema";
import { diffChangedBlocks, diffMarkdownDocs } from "@/lib/milkdown-diff";
import { setRefPillContext } from "@/lib/milkdown-ref-pill";
import "@/components/milkdown-editor.css";

export type { MarkdownDiffPolicy };

/** What a `changedOnly` diff had nothing to draw for. */
export type MarkdownDiffOutcome = "no_visible_change";

export interface MarkdownDiffProps {
  oldContent: string;
  newContent: string;
  policy: MarkdownDiffPolicy;
  /** Only the changed blocks, with a gap between changed ranges. */
  changedOnly?: boolean;
  /** A `changedOnly` diff had nothing to draw; `null` once it has. */
  onOutcome?: (outcome: MarkdownDiffOutcome | null) => void;
  /** Labeled task pills into another project name its slug. */
  refContextSlug?: string | null;
  /** Host plugins, registered last (a code block view). */
  extensions?: readonly MilkdownPlugin[];
  /** Host DOM handlers on the wrapper (the app's link interceptor). */
  captureHandlers?: Pick<
    DOMAttributes<HTMLDivElement>,
    | "onMouseDownCapture"
    | "onClickCapture"
    | "onTouchStartCapture"
    | "onTouchEndCapture"
    | "onTouchMoveCapture"
  >;
  /** Rendered beside the editor (portals into node views). */
  children?: ReactNode;
}

function MarkdownDiffInner({
  oldContent,
  newContent,
  policy,
  changedOnly = false,
  onOutcome,
  refContextSlug = null,
  extensions = [],
  captureHandlers,
  children,
}: MarkdownDiffProps) {
  const embed = policy === "embed";
  const { loading, get: getEditor } = useEditor(
    (root) =>
      Editor.make()
        .config((ctx) => {
          ctx.set(rootCtx, root);
          // The app renders the new content first, so an unexpected diff
          // failure degrades to it; the embed renders nothing before the diff.
          ctx.set(defaultValueCtx, embed ? "" : newContent);
          ctx.update(editorViewOptionsCtx, (prev) => ({
            ...prev,
            editable: () => false,
            // `md-prose` is what the shared prose stylesheet keys on — see
            // `milkdown-editor.css`.
            attributes: { spellcheck: "false", class: "md-prose" },
          }));
        })
        .use(commonmark)
        // Must follow `commonmark`: the later registration of a schema wins.
        .use(markdownDiffPlugins(policy, changedOnly))
        .use(gfm)
        .use([...extensions]),
    [],
  );

  // Compute the merged diff doc and swap it into the editor.
  useEffect(() => {
    if (loading) return;
    const editor = getEditor();
    if (!editor) return;
    // Milkdown marks its view DOM as a textbox; this one is read-only content.
    editor.action((ctx) => {
      const dom = ctx.get(editorViewCtx).dom;
      dom.setAttribute("role", "document");
      dom.setAttribute("aria-readonly", "true");
    });
    try {
      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const parser = ctx.get(parserCtx);
        const schema = ctx.get(schemaCtx);
        const oldDoc = parser(oldContent);
        const newDoc = parser(newContent);
        const merged = changedOnly
          ? diffChangedBlocks(schema, oldDoc, newDoc)
          : diffMarkdownDocs(schema, oldDoc, newDoc);
        onOutcome?.(typeof merged === "string" ? merged : null);
        if (typeof merged === "string") return;
        const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, merged.content);
        view.dispatch(tr);
      });
    } catch {
      // Keep what is rendered on any parse/diff error.
    }
  }, [loading, getEditor, oldContent, newContent, changedOnly, onOutcome]);

  useEffect(() => {
    if (loading) return;
    const editor = getEditor();
    if (!editor) return;
    try {
      editor.action((ctx) => {
        setRefPillContext(ctx.get(editorViewCtx), refContextSlug);
      });
    } catch {
      // Editor may not be ready yet
    }
  }, [loading, getEditor, refContextSlug]);

  // `text-sm text-t1` mirrors how PlanReview renders a plan.
  return (
    <div className="milkdown-wrap min-w-0 text-sm text-t1" {...captureHandlers}>
      <Milkdown />
      {children}
    </div>
  );
}

/**
 * Rich markdown diff, rendered read-only with Milkdown: inserted text
 * highlighted, deleted text struck through, everything else as normal
 * markdown. Provider-free: `PlanDiffView` adds the app's links and diagrams,
 * the Slack embed uses it as is.
 */
export function MarkdownDiff(props: MarkdownDiffProps) {
  return (
    <MilkdownProvider>
      <MarkdownDiffInner {...props} />
    </MilkdownProvider>
  );
}
