"use client";

import { useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { codeBlockSchema } from "@milkdown/kit/preset/commonmark";
import type { Node as PMNode } from "@milkdown/kit/prose/model";
import { $view } from "@milkdown/kit/utils";
import { type DiagramDiffSegment, DiagramDiffBlock } from "@/components/diagram-diff-block";
import { MarkdownDiff } from "@/components/markdown-diff";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useCustomLinkInterceptor } from "@/hooks/use-custom-link-interceptor";
import { DIFF_MARK_NAME } from "@/lib/milkdown-diff";
import { useProjectSlug } from "@/contexts/project-slugs";

interface PlanDiffViewProps {
  /** A containing drawer can own scrolling across multiple field diffs. */
  scrollable?: boolean;
  oldContent: string;
  newContent: string;
  projectId?: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
}

/** A mermaid block's node view element, waiting for its `DiagramDiffBlock`. */
interface DiagramHost {
  id: number;
  el: HTMLElement;
  segments: DiagramDiffSegment[];
}

/**
 * The live mermaid node views. ProseMirror creates and destroys them outside
 * React, so the editor reports them here and `PlanDiffInner` portals a
 * `DiagramDiffBlock` into each, keeping one React tree.
 */
function createDiagramHostStore() {
  let hosts: readonly DiagramHost[] = [];
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => hosts,
    add: (host: DiagramHost) => {
      hosts = [...hosts, host];
      emit();
    },
    remove: (id: number) => {
      hosts = hosts.filter((host) => host.id !== id);
      emit();
    },
  };
}

type DiagramHostStore = ReturnType<typeof createDiagramHostStore>;

let nextHostId = 0;

/** A diffed code block's text as runs, each with its diff mark kind. */
function diffSegments(node: PMNode): DiagramDiffSegment[] {
  const segments: DiagramDiffSegment[] = [];
  node.forEach((child) => {
    const mark = child.marks.find((m) => m.type.name === DIFF_MARK_NAME);
    const kind = mark ? (mark.attrs.kind === "deleted" ? "deleted" : "inserted") : null;
    segments.push({ text: child.text ?? "", kind });
  });
  return segments;
}

/**
 * Code blocks in the diff: a `mermaid` block becomes a host for a
 * `DiagramDiffBlock`; any other renders as the schema's own `pre > code`.
 * The diff doc is replaced wholesale and never edited, so a node view is
 * rebuilt rather than updated.
 */
function diagramCodeBlockView(store: DiagramHostStore) {
  return $view(codeBlockSchema.node, () => (node) => {
    const language = typeof node.attrs.language === "string" ? node.attrs.language : "";
    if (language !== "mermaid") {
      const pre = document.createElement("pre");
      if (language) pre.dataset.language = language;
      const code = document.createElement("code");
      pre.append(code);
      return { dom: pre, contentDOM: code, update: () => false };
    }
    const dom = document.createElement("div");
    dom.contentEditable = "false";
    const id = ++nextHostId;
    store.add({ id, el: dom, segments: diffSegments(node) });
    return {
      dom,
      update: () => false,
      // The block is React's: its toggle and buttons take their own events,
      // and its DOM changes are not ProseMirror content.
      stopEvent: () => true,
      ignoreMutation: () => true,
      destroy: () => {
        store.remove(id);
      },
    };
  });
}

function PlanDiffInner({
  oldContent,
  newContent,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
}: PlanDiffViewProps) {
  const [diagramStore] = useState(createDiagramHostStore);
  const [extensions] = useState(() => [diagramCodeBlockView(diagramStore)].flat());
  const diagramHosts = useSyncExternalStore(
    diagramStore.subscribe,
    diagramStore.snapshot,
    diagramStore.snapshot,
  );
  const linkInterceptor = useCustomLinkInterceptor({
    editable: false,
    projectId,
    taskId,
    repoUrl,
    defaultBranch,
  });
  // Labeled task pills into another project name its slug, as in the plan view.
  const refContextSlug = useProjectSlug(linkInterceptor.effectiveProjectId);
  return (
    <MarkdownDiff
      oldContent={oldContent}
      newContent={newContent}
      policy="app"
      refContextSlug={refContextSlug}
      extensions={extensions}
      captureHandlers={{
        onMouseDownCapture: linkInterceptor.onMouseDownCapture,
        onClickCapture: linkInterceptor.onClickCapture,
        onTouchStartCapture: linkInterceptor.onTouchStartCapture,
        onTouchEndCapture: linkInterceptor.onTouchEndCapture,
        onTouchMoveCapture: linkInterceptor.onTouchMoveCapture,
      }}
    >
      {diagramHosts.map((host) =>
        createPortal(<DiagramDiffBlock segments={host.segments} />, host.el, String(host.id)),
      )}
    </MarkdownDiff>
  );
}

/**
 * Rich markdown diff between two plan versions, rendered read-only with
 * Milkdown: inserted text highlighted, deleted text struck-through, everything
 * else rendered as normal markdown.
 */
export function PlanDiffView(props: PlanDiffViewProps) {
  const content = (
    <div className="px-4 pt-4 pb-4">
      <PlanDiffInner {...props} />
    </div>
  );
  return props.scrollable === false ? (
    content
  ) : (
    <ScrollArea className="min-h-0 flex-1">{content}</ScrollArea>
  );
}
