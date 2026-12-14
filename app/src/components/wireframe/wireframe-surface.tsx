"use client";

import { ImageIcon } from "lucide-react";
import type { CSSProperties, HTMLAttributes, ReactNode, Ref } from "react";
import {
  elementAppearance,
  elementControlPaint,
  RESOLVED_WIREFRAME_PAINT,
  type WireframeTheme,
} from "./appearance";
import {
  children,
  displayName,
  dropdownOptions,
  dropdownValue,
  node,
  position,
  ROOT_ID,
  type Placement,
  type WireframeElement,
} from "./model";
import styles from "./wireframe.module.css";

export type WireframeSurfaceMode = "editor" | "viewer";

export function WireframeElementView({
  element: n,
  theme,
}: {
  element: WireframeElement;
  theme?: WireframeTheme;
}) {
  const textStyle = elementAppearance(n, theme);
  const controlPaint = elementControlPaint(n, theme);
  const labelStyle: CSSProperties = {
    ...textStyle,
    backgroundColor: undefined,
    borderColor: undefined,
    borderRadius: undefined,
    borderStyle: undefined,
    borderWidth: undefined,
  };
  switch (n.type) {
    case "h": {
      const Tag = n.headingLevel ?? "h1";
      return <Tag style={textStyle}>{n.text}</Tag>;
    }
    case "p":
      return (
        <p style={textStyle} data-tone={n.tone ?? "main"}>
          {n.text}
        </p>
      );
    case "button":
      return (
        <button
          type="button"
          tabIndex={-1}
          data-variant={n.variant ?? "primary"}
          style={textStyle}
          disabled={n.disabled}
        >
          {n.text}
        </button>
      );
    case "input":
      return (
        <input
          value={n.text ?? ""}
          placeholder={n.placeholder}
          style={textStyle}
          disabled={n.disabled}
          readOnly
          tabIndex={-1}
          aria-label={displayName(n)}
        />
      );
    case "dropdown":
      return (
        <select
          value={dropdownValue(n)}
          style={textStyle}
          disabled={n.disabled}
          onChange={(event) => {
            event.preventDefault();
          }}
          tabIndex={-1}
          aria-label={displayName(n)}
        >
          <option value="">{n.placeholder ?? ""}</option>
          {dropdownOptions(n).map((text, i) => (
            <option key={i} value={text}>
              {text}
            </option>
          ))}
        </select>
      );
    case "image":
      return (
        <div
          className={styles.imagePlaceholder}
          style={textStyle}
          role="img"
          aria-label={n.text?.trim() ? n.text : "Image"}
        >
          <ImageIcon aria-hidden />
          <span>{n.text}</span>
        </div>
      );
    case "table":
      return (
        <div className={styles.tableFrame} style={textStyle}>
          <table aria-label={displayName(n)}>
            {n.showHeader !== false && (
              <thead
                style={{
                  ...elementAppearance(n, theme, "table.header"),
                  borderWidth: 0,
                  borderRadius: 0,
                }}
              >
                <tr>
                  {n.columns?.map((column, i) => (
                    <th key={i} scope="col" data-table-row={-1} data-table-column={i}>
                      {column}
                    </th>
                  ))}
                </tr>
              </thead>
            )}
            <tbody>
              {n.rows?.map((row, i) => (
                <tr key={i}>
                  {row.map((cell, j) => (
                    <td key={j} data-table-row={i} data-table-column={j}>
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "checkbox":
    case "radio":
      return (
        <div
          className={styles.choiceControl}
          data-label-position={n.labelPosition ?? "right"}
          data-kind={n.type}
          data-checked={n.checked ? true : undefined}
          role={n.type}
          aria-checked={n.checked ?? false}
          aria-disabled={n.disabled ? true : undefined}
          style={labelStyle}
        >
          <span
            className={styles.choiceMark}
            aria-hidden
            style={{
              width: RESOLVED_WIREFRAME_PAINT.controlMark.size,
              height: RESOLVED_WIREFRAME_PAINT.controlMark.size,
              borderColor: controlPaint.borderColor ?? RESOLVED_WIREFRAME_PAINT.controlMark.border,
              borderWidth: controlPaint.borderWidth ?? 1,
              backgroundColor:
                controlPaint.backgroundColor ??
                (n.checked
                  ? RESOLVED_WIREFRAME_PAINT.controlMark.checkedFill
                  : RESOLVED_WIREFRAME_PAINT.controlMark.uncheckedFill),
              borderRadius:
                n.type === "radio"
                  ? RESOLVED_WIREFRAME_PAINT.radio.radius
                  : RESOLVED_WIREFRAME_PAINT.checkbox.radius,
              color: controlPaint.color ?? RESOLVED_WIREFRAME_PAINT.controlMark.checkedGlyph,
            }}
          >
            {n.checked && (n.type === "radio" ? <i /> : <span>✓</span>)}
          </span>
          <span className={styles.controlLabel} data-control-label>
            {n.text}
          </span>
        </div>
      );
    case "toggle":
      return (
        <div
          className={styles.toggleControl}
          data-label-position={n.labelPosition ?? "right"}
          role="switch"
          aria-checked={n.checked ?? false}
          aria-disabled={n.disabled ? true : undefined}
          style={labelStyle}
        >
          <span
            className={styles.toggleTrack}
            data-checked={n.checked ? true : undefined}
            style={{
              width: RESOLVED_WIREFRAME_PAINT.toggle.trackWidth,
              height: RESOLVED_WIREFRAME_PAINT.toggle.trackHeight,
              padding: RESOLVED_WIREFRAME_PAINT.toggle.inset,
              backgroundColor:
                controlPaint.backgroundColor ??
                (n.checked
                  ? RESOLVED_WIREFRAME_PAINT.toggle.on
                  : RESOLVED_WIREFRAME_PAINT.toggle.off),
            }}
          >
            <i
              style={{
                width: RESOLVED_WIREFRAME_PAINT.toggle.thumbSize,
                height: RESOLVED_WIREFRAME_PAINT.toggle.thumbSize,
                backgroundColor: RESOLVED_WIREFRAME_PAINT.toggle.thumb,
              }}
            />
          </span>
          <span className={styles.controlLabel} data-control-label>
            {n.text}
          </span>
        </div>
      );
    case "divider":
      return (
        <div
          className={styles.dividerControl}
          data-orientation={n.orientation ?? "horizontal"}
          role="separator"
          aria-orientation={n.orientation ?? "horizontal"}
          style={textStyle}
        >
          <span
            style={{
              backgroundColor:
                controlPaint.backgroundColor ??
                controlPaint.borderColor ??
                RESOLVED_WIREFRAME_PAINT.divider.color,
            }}
          />
        </div>
      );
    case "link":
      return (
        <span
          className={styles.linkControl}
          role="link"
          aria-disabled={n.disabled ? true : undefined}
          style={{
            ...textStyle,
            textDecoration: RESOLVED_WIREFRAME_PAINT.link.textDecoration,
          }}
        >
          {n.text}
        </span>
      );
    case "badge":
      return (
        <span
          className={styles.badgeControl}
          data-variant={n.variant ?? "neutral"}
          style={textStyle}
        >
          {n.text}
        </span>
      );
    case "container":
      return null;
  }
}

function SurfaceElement({
  element: n,
  elements,
  selected,
  editing,
  placement,
  theme,
  mode,
}: {
  element: WireframeElement;
  elements: WireframeElement[];
  selected?: string;
  editing?: string;
  placement?: Placement | null;
  theme?: WireframeTheme;
  mode: WireframeSurfaceMode;
}) {
  const p = position(elements, n);
  return (
    <div
      data-wireframe-id={n.id}
      className={`${styles.node} ${n.type === "container" ? styles.container : ""}`}
      data-selected={mode === "editor" && selected === n.id ? true : undefined}
      data-editing={editing === n.id ? true : undefined}
      data-root={n.id === ROOT_ID}
      data-matched={placement?.matches.some((match) => match.other === n.id) ? true : undefined}
      style={{
        ...(n.type === "container" ? elementAppearance(n, theme) : {}),
        left: p.x,
        top: p.y,
        width: n.w,
        height: n.h,
      }}
    >
      <div className={styles.visual}>
        <WireframeElementView element={n} theme={theme} />
      </div>
      {children(elements, n.id).map((child) => (
        <SurfaceElement
          key={child.id}
          element={child}
          elements={elements}
          selected={selected}
          editing={editing}
          placement={placement}
          theme={theme}
          mode={mode}
        />
      ))}
      {mode === "editor" && selected === n.id && <div data-resize className={styles.resize} />}
    </div>
  );
}

export function WireframeSurface({
  elements,
  theme,
  mode = "viewer",
  selected,
  editing,
  placement,
  surfaceRef,
  children: overlays,
  ...surfaceProps
}: {
  elements: WireframeElement[];
  theme?: WireframeTheme;
  mode?: WireframeSurfaceMode;
  selected?: string;
  /** The element whose text the inline editor is replacing. */
  editing?: string;
  placement?: Placement | null;
  surfaceRef?: Ref<HTMLDivElement>;
  children?: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, "children">) {
  const root = node(elements, ROOT_ID);
  return (
    <div
      {...surfaceProps}
      ref={surfaceRef}
      className={`${styles.canvas} ${surfaceProps.className ?? ""}`}
      data-wireframe-capture-root
      data-wireframe-mode={mode}
      style={{ width: root.w, height: root.h, ...surfaceProps.style }}
    >
      <SurfaceElement
        element={root}
        elements={elements}
        selected={selected}
        editing={editing}
        placement={placement}
        theme={theme}
        mode={mode}
      />
      {overlays}
    </div>
  );
}
