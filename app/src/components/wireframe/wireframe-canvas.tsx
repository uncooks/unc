"use client";

import { useImperativeHandle, useRef, useState, type Ref, type PointerEvent } from "react";
import {
  absolute,
  createElement,
  duplicateElement,
  type ElementType,
  node,
  placeElement,
  ROOT_ID,
  type Placement,
  type Point,
  type WireframeElement,
} from "./model";
import styles from "./wireframe.module.css";
import { elementAppearance, type WireframeTheme } from "./appearance";
import { WireframeSurface } from "./wireframe-surface";
import { InlineEditor } from "./inline-editor";
import { measureHeading } from "./measure-heading";

interface Gesture {
  id: string;
  start: Point;
  pointer: Point;
  before: WireframeElement[];
  resizing: boolean;
  pointerId: number;
  placement: Placement | null;
  adding?: boolean;
  copying?: boolean;
}
export interface WireframeCanvasHandle {
  cancelGesture: () => void;
  measureHeading: (element: WireframeElement) => number;
  startAdding: (type: ElementType, event: PointerEvent<HTMLButtonElement>) => void;
}
export function WireframeCanvas({
  ref,
  elements,
  selected,
  onSelect,
  onCommit,
  theme,
}: {
  ref: Ref<WireframeCanvasHandle>;
  elements: WireframeElement[];
  selected: string;
  onSelect: (id: string) => void;
  onCommit: (elements: WireframeElement[]) => void;
  theme?: WireframeTheme;
}) {
  const canvas = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingCell, setEditingCell] = useState<{
    row: number;
    column: number;
    x: number;
    y: number;
    w: number;
    h: number;
  } | null>(null);
  /** A checkbox, radio, or toggle edits its label only, never the mark beside it. */
  const [editingLabel, setEditingLabel] = useState<{
    x: number;
    y: number;
    w: number;
    h: number;
    align: "left" | "right";
  } | null>(null);
  const editing = elements.find((n) => n.id === editingId);
  const editingAppearance = editing
    ? elementAppearance(editing, theme, editingCell?.row === -1 ? "table.header" : undefined)
    : undefined;
  const live = placement?.elements ?? elements;
  function cancelGesture() {
    const g = gesture.current;
    if (!g) return;
    gesture.current = null;
    setPlacement(null);
    if (canvas.current?.hasPointerCapture(g.pointerId))
      canvas.current.releasePointerCapture(g.pointerId);
  }
  useImperativeHandle(ref, () => ({
    cancelGesture,
    measureHeading: (n) => measureHeading(n, canvas.current, theme),
    startAdding(type, event) {
      const host = canvas.current,
        rect = host?.getBoundingClientRect();
      if (event.button !== 0 || !host || !rect) return;
      event.preventDefault();
      const n = createElement(type, ROOT_ID, crypto.randomUUID());
      n.x = Math.round(event.clientX - rect.left - n.w / 2);
      n.y = Math.round(event.clientY - rect.top - n.h / 2);
      gesture.current = {
        id: n.id,
        start: { x: event.clientX - rect.left, y: event.clientY - rect.top },
        pointer: { x: event.clientX, y: event.clientY },
        before: [...elements, n],
        resizing: false,
        pointerId: event.pointerId,
        placement: null,
        adding: true,
      };
      host.focus();
      host.setPointerCapture(event.pointerId);
    },
  }));
  function start(e: PointerEvent<HTMLDivElement>) {
    if (editingId) return;
    if (e.button !== 0 || !(e.target instanceof HTMLElement)) return;
    const target = e.target.closest<HTMLElement>("[data-wireframe-id]");
    const id = target?.dataset.wireframeId;
    if (!id) return;
    e.preventDefault();
    e.currentTarget.focus();
    onSelect(id);
    const resizing = e.target.hasAttribute("data-resize");
    if (id === ROOT_ID && !resizing) return;
    const copying = e.altKey && !resizing;
    const source = copying ? duplicateElement(elements, id) : { elements, id };
    const rect = e.currentTarget.getBoundingClientRect();
    gesture.current = {
      id: source.id,
      start: { x: e.clientX - rect.left, y: e.clientY - rect.top },
      pointer: { x: e.clientX, y: e.clientY },
      before: source.elements,
      copying,
      resizing,
      pointerId: e.pointerId,
      placement: null,
    };
  }
  function updatePlacement() {
    const g = gesture.current,
      rect = canvas.current?.getBoundingClientRect();
    if (!g || !rect) return;
    const { x: clientX, y: clientY } = g.pointer;
    if (g.adding) {
      const workspace = canvas.current?.parentElement?.getBoundingClientRect();
      if (
        !workspace ||
        clientX < Math.max(rect.left, workspace.left) ||
        clientX > Math.min(rect.right, workspace.right) ||
        clientY < Math.max(rect.top, workspace.top) ||
        clientY > Math.min(rect.bottom, workspace.bottom)
      ) {
        g.placement = null;
        setPlacement(null);
        return;
      }
    }
    const pointer = { x: clientX - rect.left, y: clientY - rect.top };
    const delta = { x: pointer.x - g.start.x, y: pointer.y - g.start.y };
    if (Math.hypot(delta.x, delta.y) < 3 && !g.placement) return;
    // Capturing on pointerdown retargets clicks to the canvas, hiding the
    // element from dblclick. Capture only once this becomes a drag.
    if (!canvas.current?.hasPointerCapture(g.pointerId))
      canvas.current?.setPointerCapture(g.pointerId);
    const result = placeElement(g.before, g.id, delta, pointer, g.resizing);
    g.placement = result;
    setPlacement(result);
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!g || g.pointerId !== e.pointerId) return;
    g.pointer = { x: e.clientX, y: e.clientY };
    updatePlacement();
  }
  function finish(e: PointerEvent<HTMLDivElement>, cancel = false) {
    const g = gesture.current;
    if (!g || g.pointerId !== e.pointerId) return;
    gesture.current = null;
    if (!cancel && g.placement) {
      onCommit(g.placement.elements);
      if (g.adding || g.copying) onSelect(g.id);
    }
    setPlacement(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId))
      e.currentTarget.releasePointerCapture(e.pointerId);
  }
  const target = placement?.target ? node(live, placement.target) : null;
  const targetPosition = target ? absolute(live, target) : null;
  return (
    <div className={styles.workspace} onScroll={updatePlacement}>
      <WireframeSurface
        surfaceRef={canvas}
        elements={live}
        theme={theme}
        mode="editor"
        selected={placement?.preview.id ?? selected}
        editing={editingLabel ? (editingId ?? undefined) : undefined}
        placement={placement}
        tabIndex={0}
        role="group"
        aria-label="Wireframe canvas"
        onDoubleClick={(e) => {
          if (!(e.target instanceof HTMLElement) || e.target.hasAttribute("data-resize")) return;
          const id = e.target.closest<HTMLElement>("[data-wireframe-id]")?.dataset.wireframeId;
          const n = elements.find((item) => item.id === id);
          if (
            !n ||
            n.type === "container" ||
            n.type === "dropdown" ||
            n.type === "image" ||
            n.type === "divider"
          ) {
            return;
          }
          const cell = e.target.closest<HTMLElement>("[data-table-column]");
          if (n.type === "table") {
            const rect = cell?.getBoundingClientRect(),
              host = canvas.current?.getBoundingClientRect();
            if (!cell || !rect || !host) return;
            setEditingCell({
              row: Number(cell.dataset.tableRow),
              column: Number(cell.dataset.tableColumn),
              x: rect.left - host.left,
              y: rect.top - host.top,
              w: rect.width,
              h: rect.height,
            });
          } else setEditingCell(null);
          if (n.type === "checkbox" || n.type === "radio" || n.type === "toggle") {
            const nodeElement = e.target.closest<HTMLElement>("[data-wireframe-id]");
            const label = nodeElement?.querySelector<HTMLElement>("[data-control-label]");
            const host = canvas.current?.getBoundingClientRect();
            if (!nodeElement || !label || !host) return;
            const rect = label.getBoundingClientRect(),
              nodeRect = nodeElement.getBoundingClientRect();
            // The label grows away from its mark: rightward to the element's
            // edge, or leftward from the mark on a right-aligned pair.
            const right = (n.labelPosition ?? "right") === "right";
            setEditingLabel({
              x: (right ? rect.left : nodeRect.left) - host.left,
              y: rect.top - host.top,
              w: right ? nodeRect.right - rect.left : rect.right - nodeRect.left,
              h: rect.height,
              align: right ? "left" : "right",
            });
          } else setEditingLabel(null);
          onSelect(n.id);
          setEditingId(n.id);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && gesture.current) {
            e.preventDefault();
            e.stopPropagation();
            cancelGesture();
          }
        }}
        onPointerDown={start}
        onPointerLeave={() => {
          if (gesture.current && !gesture.current.placement && !gesture.current.adding)
            gesture.current = null;
        }}
        onPointerMove={move}
        onPointerUp={(e) => {
          finish(e);
        }}
        onPointerCancel={(e) => {
          finish(e, true);
        }}
        onLostPointerCapture={(e) => {
          finish(e, true);
        }}
      >
        {editing && (
          <InlineEditor
            key={editing.id}
            value={
              editingCell
                ? ((editingCell.row === -1
                    ? editing.columns?.[editingCell.column]
                    : editing.rows?.[editingCell.row]?.[editingCell.column]) ?? "")
                : (editing.text ?? "")
            }
            kind={editing.type}
            multiline={editing.type === "p"}
            style={{
              left: absolute(elements, editing).x,
              top: absolute(elements, editing).y,
              width: editing.w,
              height: editing.h,
              paddingBlock:
                editing.type === "button" || editing.type === "input"
                  ? Math.max(
                      0,
                      (editing.h -
                        Number(editingAppearance?.fontSize ?? 13) *
                          Number(editingAppearance?.lineHeight ?? 1.6)) /
                        2 -
                        Number(editingAppearance?.borderWidth ?? 0),
                    )
                  : undefined,
              ...editingAppearance,
              backgroundColor: editingAppearance?.backgroundColor ?? "transparent",
              ...(editingLabel
                ? {
                    left: editingLabel.x,
                    top: editingLabel.y,
                    width: editingLabel.w,
                    height: editingLabel.h,
                    backgroundColor: "transparent",
                    borderRadius: 0,
                    borderWidth: 0,
                    padding: 0,
                    textAlign: editingLabel.align,
                  }
                : {}),
              ...(editingCell
                ? {
                    left: editingCell.x,
                    top: editingCell.y,
                    width: editingCell.w,
                    height: editingCell.h,
                    borderRadius: 0,
                    borderWidth: 0,
                    paddingInline: 10,
                    paddingBlock: Math.max(
                      0,
                      (editingCell.h -
                        Number(editingAppearance?.fontSize ?? 13) *
                          Number(editingAppearance?.lineHeight ?? 1.6)) /
                        2,
                    ),
                  }
                : {}),
            }}
            onFinish={(text) => {
              if (text !== null) {
                const previous = editingCell
                  ? editingCell.row === -1
                    ? editing.columns?.[editingCell.column]
                    : editing.rows?.[editingCell.row]?.[editingCell.column]
                  : editing.text;
                if (text !== previous)
                  onCommit(
                    elements.map((n) => {
                      if (n.id !== editing.id) return n;
                      if (!editingCell) return { ...n, text };
                      if (editingCell.row === -1)
                        return {
                          ...n,
                          columns: n.columns?.map((value, i) =>
                            i === editingCell.column ? text : value,
                          ),
                        };
                      return {
                        ...n,
                        rows: n.rows?.map((row, i) =>
                          i === editingCell.row
                            ? row.map((value, j) => (j === editingCell.column ? text : value))
                            : row,
                        ),
                      };
                    }),
                  );
              }
              setEditingCell(null);
              setEditingLabel(null);
              setEditingId(null);
            }}
          />
        )}
        {target && targetPosition && (
          <div
            className={styles.gutters}
            style={{
              left: targetPosition.x,
              top: targetPosition.y,
              width: target.w,
              height: target.h,
            }}
          >
            {["left", "right", "top", "bottom"].map((edge) => (
              <div
                key={edge}
                className={styles.gutter}
                data-edge={edge}
                data-active={placement?.edges.includes(edge)}
              />
            ))}
          </div>
        )}
        {placement?.matches.map((match) => {
          const a = absolute(live, placement.preview),
            other = node(live, match.other),
            b = absolute(live, other);
          const geometry =
            match.axis === "x"
              ? {
                  left: match.line,
                  top: Math.min(a.y, b.y) - 8,
                  width: 1,
                  height:
                    Math.max(a.y + placement.preview.h, b.y + other.h) - Math.min(a.y, b.y) + 16,
                }
              : {
                  top: match.line,
                  left: Math.min(a.x, b.x) - 8,
                  height: 1,
                  width:
                    Math.max(a.x + placement.preview.w, b.x + other.w) - Math.min(a.x, b.x) + 16,
                };
          return <div key={match.axis} className={styles.alignment} style={geometry} />;
        })}
      </WireframeSurface>
    </div>
  );
}
