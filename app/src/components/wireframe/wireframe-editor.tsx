"use client";

import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { CircleHelp, Redo2, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DialogTitle } from "@/components/ui/dialog";
import { SidebarResizeHandle } from "@/components/ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  createWireframeDocument,
  descendants,
  node,
  nudgeElement,
  headingHeight,
  resizeNode,
  ROOT_ID,
  wireframeCopy,
  type WireframeDocument,
  type WireframeElement,
} from "./model";
import { WireframeCanvas, type WireframeCanvasHandle } from "./wireframe-canvas";
import { WireframeInspector, WireframeLayers, WireframePalette } from "./wireframe-panels";
import styles from "./wireframe.module.css";

const SIDEBAR_DEFAULT_WIDTH = 190;
const SIDEBAR_MIN_WIDTH = 160;
const SIDEBAR_MAX_WIDTH = 360;

export interface WireframeHistory {
  past: WireframeDocument[];
  present: WireframeDocument;
  future: WireframeDocument[];
}

export function useWireframeHistory(initialDocument?: WireframeDocument) {
  return useState<WireframeHistory>(() => ({
    past: [],
    present: structuredClone(initialDocument ?? createWireframeDocument()),
    future: [],
  }));
}

export function WireframeEditor({
  state,
  toolbarActions,
  status,
}: {
  state: ReturnType<typeof useWireframeHistory>;
  toolbarActions?: ReactNode;
  status?: ReactNode;
}) {
  const [history, setHistory] = state;
  const canvasRef = useRef<WireframeCanvasHandle>(null);
  const [selected, setSelected] = useState(ROOT_ID);
  const [sidebarTab, setSidebarTab] = useState<"components" | "layers">("components");
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT_WIDTH);
  const document = history.present;
  const elements = document.elements;
  const root = node(elements, ROOT_ID);
  const selection = elements.find((element) => element.id === selected) ?? root;

  function commitDocument(next: WireframeDocument, merge = false) {
    canvasRef.current?.cancelGesture();
    setHistory((current) => ({
      past: merge ? current.past : [...current.past, current.present],
      present: structuredClone(next),
      future: [],
    }));
  }

  function commit(next: WireframeElement[], merge = false) {
    const fitted = next.map((element) => {
      if (element.type !== "h") return element;
      const previous = elements.find((item) => item.id === element.id);
      if (
        previous &&
        previous.w === element.w &&
        previous.text === element.text &&
        previous.headingLevel === element.headingLevel
      ) {
        return element;
      }
      const h =
        canvasRef.current?.measureHeading(element) ??
        headingHeight(element.headingLevel ?? "h1", element.text);
      const parent = next.find((item) => item.id === element.parent);
      return {
        ...element,
        h,
        ...(element.pinY === "both" && parent ? { bottom: parent.h - element.y - h } : {}),
      };
    });
    commitDocument(wireframeCopy(fitted, document.theme), merge);
  }

  function undo() {
    canvasRef.current?.cancelGesture();
    setHistory((current) => {
      const previous = current.past.at(-1);
      return previous
        ? {
            past: current.past.slice(0, -1),
            present: previous,
            future: [current.present, ...current.future],
          }
        : current;
    });
  }

  function redo() {
    canvasRef.current?.cancelGesture();
    setHistory((current) => {
      const next = current.future[0];
      return next
        ? {
            past: [...current.past, current.present],
            present: next,
            future: current.future.slice(1),
          }
        : current;
    });
  }

  function edit(patch: Partial<WireframeElement>, merge = false) {
    const next = structuredClone(elements);
    const element = node(next, selection.id);
    if (patch.w !== undefined || patch.h !== undefined) {
      resizeNode(next, element, patch.w ?? element.w, patch.h ?? element.h);
      if (element.parent) {
        const parent = node(next, element.parent);
        if (element.pin === "both") element.right = parent.w - element.x - element.w;
        if (element.pinY === "both") element.bottom = parent.h - element.y - element.h;
      }
    }
    const fields = { ...patch };
    delete fields.w;
    delete fields.h;
    Object.assign(element, fields);
    commit(next, merge);
  }

  function remove(id = selection.id) {
    if (id === ROOT_ID) return;
    const target = node(elements, id);
    const ids = new Set([id, ...descendants(elements, id)]);
    commit(elements.filter((element) => !ids.has(element.id)));
    if (ids.has(selection.id)) setSelected(target.parent ?? ROOT_ID);
  }

  return (
    <div
      className={styles.editor}
      onKeyDown={(event) => {
        if (
          event.target instanceof HTMLElement &&
          (event.target.closest("input,textarea,select") || event.target.isContentEditable)
        ) {
          return;
        }
        const arrows: Record<string, [number, number]> = {
          ArrowLeft: [-1, 0],
          ArrowRight: [1, 0],
          ArrowUp: [0, -1],
          ArrowDown: [0, 1],
        };
        const direction = arrows[event.key];
        if (direction && !event.metaKey && !event.ctrlKey && !event.altKey) {
          event.preventDefault();
          event.stopPropagation();
          if (selection.id !== ROOT_ID) {
            const step = event.shiftKey ? 10 : 1;
            commit(nudgeElement(elements, selection.id, direction[0] * step, direction[1] * step));
          }
          return;
        }
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
          event.preventDefault();
          event.stopPropagation();
          if (event.shiftKey) redo();
          else undo();
        }
        if (event.key === "Delete" || event.key === "Backspace") {
          event.preventDefault();
          remove();
        }
      }}
    >
      <div className={styles.toolbar}>
        {/* The root frame's name, edited in the inspector. */}
        <DialogTitle className={styles.title}>
          {root.name?.trim() ? root.name : "Untitled wireframe"}
        </DialogTitle>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className="iconbtn size-7 shrink-0 text-t3"
                aria-label="Editor help"
              />
            }
          >
            <CircleHelp className="size-4" />
          </TooltipTrigger>
          <TooltipContent side="bottom" className="max-w-64">
            Drag components onto the canvas. Alt-drag to copy. Resize from the corner. Snap to
            nearby elements.
          </TooltipContent>
        </Tooltip>
        <div>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Undo"
            disabled={!history.past.length}
            onClick={undo}
          >
            <Undo2 />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Redo"
            disabled={!history.future.length}
            onClick={redo}
          >
            <Redo2 />
          </Button>
        </div>
        <div className={styles.toolbarStatus}>{status}</div>
        <div className={styles.toolbarActions}>{toolbarActions}</div>
      </div>
      <div
        className={styles.body}
        style={{ "--wireframe-sidebar-width": `${String(sidebarWidth)}px` } as CSSProperties}
      >
        <div className={styles.sidebarCell}>
          <aside className={styles.sidebar}>
            <div className={styles.sidebarTabs} role="tablist" aria-label="Wireframe sidebar">
              {(["components", "layers"] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={sidebarTab === tab}
                  onClick={() => {
                    setSidebarTab(tab);
                  }}
                >
                  {tab === "components" ? "Components" : "Layers"}
                </button>
              ))}
            </div>
            {sidebarTab === "components" ? (
              <WireframePalette
                onDragStart={(type, event) => {
                  canvasRef.current?.startAdding(type, event);
                }}
              />
            ) : (
              <WireframeLayers
                elements={elements}
                selected={selection.id}
                onSelect={setSelected}
                onDelete={remove}
              />
            )}
          </aside>
          <SidebarResizeHandle
            side="left"
            widthPx={sidebarWidth}
            onResize={setSidebarWidth}
            minWidth={SIDEBAR_MIN_WIDTH}
            maxWidth={SIDEBAR_MAX_WIDTH}
            className="max-[700px]:hidden"
          />
        </div>
        <WireframeCanvas
          ref={canvasRef}
          theme={document.theme}
          elements={elements}
          selected={selection.id}
          onSelect={setSelected}
          onCommit={commit}
        />
        <aside className={styles.inspector}>
          <WireframeInspector key={selection.id} element={selection} onEdit={edit} />
        </aside>
      </div>
    </div>
  );
}
