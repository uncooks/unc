import { useRef, type PointerEvent } from "react";
import {
  X,
  ImageIcon,
  Table2,
  Plus,
  SquareDashed,
  Heading,
  AlignLeft,
  AlignCenter,
  AlignRight,
  RectangleEllipsis,
  TextCursorInput,
  ListCollapse,
  CheckSquare,
  CircleDot,
  ToggleLeft,
  Minus,
  Link as LinkIcon,
  Tag,
  type LucideIcon,
} from "lucide-react";
import {
  children,
  displayName,
  elementTypes,
  dropdownOptions,
  dropdownValue,
  ROOT_ID,
  type ElementType,
  type WireframeElement,
} from "./model";
import { Textarea } from "@/components/ui/textarea";
import styles from "./wireframe.module.css";

const icons: Record<ElementType, LucideIcon> = {
  container: SquareDashed,
  h: Heading,
  p: AlignLeft,
  button: RectangleEllipsis,
  input: TextCursorInput,
  dropdown: ListCollapse,
  image: ImageIcon,
  table: Table2,
  checkbox: CheckSquare,
  radio: CircleDot,
  toggle: ToggleLeft,
  divider: Minus,
  link: LinkIcon,
  badge: Tag,
};
const paletteGroups: readonly { label: string; types: ElementType[] }[] = [
  { label: "Layout", types: ["container", "divider"] },
  { label: "Text", types: ["h", "p", "link", "badge"] },
  {
    label: "Forms",
    types: ["button", "input", "dropdown", "checkbox", "radio", "toggle"],
  },
  { label: "Content", types: ["image", "table"] },
];
function ElementIcon({ type }: { type: ElementType }) {
  const Icon = icons[type];
  return <Icon className={styles.elementIcon} strokeWidth={1.75} aria-hidden />;
}
export function WireframePalette({
  onDragStart,
}: {
  onDragStart: (type: ElementType, event: PointerEvent<HTMLButtonElement>) => void;
}) {
  return (
    <div className={styles.paletteGroups}>
      {paletteGroups.map((group) => (
        <section key={group.label}>
          <h3 className="sect">{group.label}</h3>
          <div className={styles.palette}>
            {group.types.map((type) => (
              <button
                type="button"
                key={type}
                onPointerDown={(event) => {
                  onDragStart(type, event);
                }}
                title={`Drag ${elementTypes[type].toLowerCase()} onto the canvas`}
              >
                <ElementIcon type={type} />
                {elementTypes[type]}
              </button>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
export function WireframeLayers({
  elements,
  selected,
  onSelect,
  onDelete,
  parent = null,
  depth = 0,
}: {
  elements: WireframeElement[];
  selected: string;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
  parent?: string | null;
  depth?: number;
}) {
  return (
    <div className={styles.layers}>
      {children(elements, parent).map((n) => (
        <div key={n.id}>
          <div className={styles.layerRow} data-selected={selected === n.id}>
            <button
              className={styles.layerSelect}
              type="button"
              aria-pressed={selected === n.id}
              style={{ paddingLeft: 8 + depth * 12 }}
              onClick={() => {
                onSelect(n.id);
              }}
            >
              <ElementIcon type={n.type} />
              <span className={styles.layerLabel}>{displayName(n)}</span>
            </button>
            {n.id !== ROOT_ID && (
              <button
                type="button"
                className={`flex size-5 shrink-0 items-center justify-center rounded text-t3 hover:text-t1 ${styles.layerDelete}`}
                aria-label={`Delete ${displayName(n)}`}
                title="Delete element"
                onClick={() => {
                  onDelete(n.id);
                }}
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
          <WireframeLayers
            elements={elements}
            selected={selected}
            onSelect={onSelect}
            onDelete={onDelete}
            parent={n.id}
            depth={depth + 1}
          />
        </div>
      ))}
    </div>
  );
}
export function WireframeInspector({
  element: n,
  onEdit,
}: {
  element: WireframeElement;
  onEdit: (patch: Partial<WireframeElement>, merge?: boolean) => void;
}) {
  const editing = useRef(false);
  function updateContent(value: string) {
    onEdit(
      n.type === "container" || n.type === "table" ? { name: value } : { text: value },
      editing.current,
    );
    editing.current = true;
  }
  return (
    <>
      <h2 className="sect">{elementTypes[n.type]}</h2>
      {n.type !== "divider" && (
        <label className={styles.field}>
          {n.type === "container" || n.type === "table"
            ? "Name"
            : n.type === "dropdown"
              ? "Options · one per line"
              : n.type === "input"
                ? "Value"
                : n.type === "image"
                  ? "Description"
                  : n.type === "button"
                    ? "Label"
                    : "Content"}
          {n.type === "p" || n.type === "dropdown" ? (
            <Textarea
              key={`${n.id}-text`}
              rows={3}
              value={n.text ?? ""}
              onFocus={() => {
                editing.current = false;
              }}
              onChange={(e) => {
                updateContent(e.target.value);
              }}
            />
          ) : (
            <input
              key={`${n.id}-name`}
              className="field"
              value={(n.type === "container" || n.type === "table" ? n.name : n.text) ?? ""}
              onFocus={() => {
                editing.current = false;
              }}
              onChange={(e) => {
                updateContent(e.target.value);
              }}
            />
          )}
        </label>
      )}
      {n.type === "table" && <TableInspector element={n} onEdit={onEdit} />}
      {(["h", "p", "button", "input", "dropdown", "link"] as ElementType[]).includes(n.type) && (
        <div className={styles.field}>
          <span>Text alignment</span>
          <div className={styles.alignmentControls} role="group" aria-label="Text alignment">
            {(["left", "center", "right"] as const).map((align) => {
              const Icon = { left: AlignLeft, center: AlignCenter, right: AlignRight }[align];
              return (
                <button
                  key={align}
                  type="button"
                  className="iconbtn size-7"
                  aria-label={`Align ${align}`}
                  aria-pressed={
                    (n.textAlign ?? (n.type === "button" ? "center" : "left")) === align
                  }
                  onClick={() => {
                    onEdit({ textAlign: align });
                  }}
                >
                  <Icon className="size-4" />
                </button>
              );
            })}
          </div>
        </div>
      )}
      {n.type === "h" && (
        <label className={styles.field}>
          Level
          <select
            className="field"
            value={n.headingLevel ?? "h1"}
            onChange={(e) => {
              const value = e.target.value;
              if (value === "h1" || value === "h2" || value === "h3")
                onEdit({ headingLevel: value });
            }}
          >
            <option value="h1">H1</option>
            <option value="h2">H2</option>
            <option value="h3">H3</option>
          </select>
        </label>
      )}
      {n.type === "p" && (
        <label className={styles.field}>
          Text style
          <select
            className="field"
            value={n.tone ?? "main"}
            onChange={(e) => {
              onEdit({ tone: e.target.value === "secondary" ? "secondary" : "main" });
            }}
          >
            <option value="main">Main</option>
            <option value="secondary">Secondary</option>
          </select>
        </label>
      )}
      {n.type === "button" && (
        <label className={styles.field}>
          Variant
          <select
            className="field"
            value={n.variant ?? "primary"}
            onChange={(e) => {
              const value = e.target.value;
              if (
                value === "primary" ||
                value === "secondary" ||
                value === "text" ||
                value === "destructive" ||
                value === "warning" ||
                value === "success"
              )
                onEdit({ variant: value });
            }}
          >
            <option value="primary">Primary</option>
            <option value="secondary">Secondary</option>
            <option value="text">Text</option>
            <option value="destructive">Destructive</option>
            <option value="warning">Warning</option>
            <option value="success">Success</option>
          </select>
        </label>
      )}
      {(n.type === "input" || n.type === "dropdown") && (
        <label className={styles.field}>
          Placeholder
          <input
            className="field"
            value={n.placeholder ?? ""}
            onFocus={() => {
              editing.current = false;
            }}
            onChange={(e) => {
              onEdit({ placeholder: e.target.value }, editing.current);
              editing.current = true;
            }}
          />
        </label>
      )}
      {n.type === "dropdown" && (
        <label className={styles.field}>
          Selected option
          <select
            className="field"
            value={dropdownValue(n)}
            onChange={(e) => {
              onEdit({ selectedOption: e.target.value });
            }}
          >
            <option value="">Placeholder</option>
            {dropdownOptions(n).map((option, i) => (
              <option key={i} value={option}>
                {option}
              </option>
            ))}
          </select>
        </label>
      )}
      {(n.type === "checkbox" || n.type === "radio" || n.type === "toggle") && (
        <label className={styles.field}>
          Label position
          <select
            className="field"
            value={n.labelPosition ?? "right"}
            onChange={(e) => {
              onEdit({ labelPosition: e.target.value === "left" ? "left" : "right" });
            }}
          >
            <option value="right">Right</option>
            <option value="left">Left</option>
          </select>
        </label>
      )}
      {(n.type === "checkbox" || n.type === "radio" || n.type === "toggle") && (
        <label className={styles.checkbox}>
          <input
            type="checkbox"
            checked={n.checked ?? false}
            onChange={(e) => {
              onEdit({ checked: e.target.checked });
            }}
          />
          {n.type === "radio" ? "Selected" : n.type === "toggle" ? "On" : "Checked"}
        </label>
      )}
      {n.type === "divider" && (
        <label className={styles.field}>
          Orientation
          <select
            className="field"
            value={n.orientation ?? "horizontal"}
            onChange={(e) => {
              const orientation = e.target.value === "vertical" ? "vertical" : "horizontal";
              if (orientation !== (n.orientation ?? "horizontal")) {
                onEdit({ orientation, w: n.h, h: n.w });
              }
            }}
          >
            <option value="horizontal">Horizontal</option>
            <option value="vertical">Vertical</option>
          </select>
        </label>
      )}
      {n.type === "link" && (
        <label className={styles.field}>
          Destination
          <input
            className="field"
            value={n.href ?? "#"}
            onFocus={() => {
              editing.current = false;
            }}
            onChange={(e) => {
              onEdit({ href: e.target.value }, editing.current);
              editing.current = true;
            }}
          />
        </label>
      )}
      {n.type === "badge" && (
        <label className={styles.field}>
          Variant
          <select
            className="field"
            value={n.variant ?? "neutral"}
            onChange={(e) => {
              const value = e.target.value;
              if (
                value === "neutral" ||
                value === "info" ||
                value === "success" ||
                value === "warning" ||
                value === "destructive"
              ) {
                onEdit({ variant: value });
              }
            }}
          >
            <option value="neutral">Neutral</option>
            <option value="info">Info</option>
            <option value="success">Success</option>
            <option value="warning">Warning</option>
            <option value="destructive">Destructive</option>
          </select>
        </label>
      )}
      {(
        ["button", "input", "dropdown", "checkbox", "radio", "toggle", "link"] as ElementType[]
      ).includes(n.type) && (
        <label className={styles.checkbox}>
          <input
            type="checkbox"
            checked={n.disabled ?? false}
            onChange={(e) => {
              onEdit({ disabled: e.target.checked });
            }}
          />
          Disabled
        </label>
      )}
      <div className={styles.pair}>
        {(["w", "h"] as const).map((axis) => (
          <label key={`${n.id}-${axis}-${String(n[axis])}`} className={styles.field}>
            {axis === "w" ? "Width" : "Height"}
            <input
              className="field"
              type="number"
              min={axis === "w" ? 30 : 24}
              defaultValue={n[axis]}
              onBlur={(e) => {
                const value = e.target.valueAsNumber;
                if (Number.isFinite(value) && value !== n[axis])
                  onEdit({ [axis]: Math.max(axis === "w" ? 30 : 24, Math.round(value)) });
              }}
            />
          </label>
        ))}
      </div>
    </>
  );
}

function TableInspector({
  element: n,
  onEdit,
}: {
  element: WireframeElement;
  onEdit: (patch: Partial<WireframeElement>, merge?: boolean) => void;
}) {
  const editing = useRef(false);
  const columns = n.columns ?? ["Column"],
    rows = n.rows ?? [];
  function edit(patch: Partial<WireframeElement>) {
    onEdit(patch, editing.current);
    editing.current = true;
  }
  return (
    <>
      <label className={styles.checkbox}>
        <input
          type="checkbox"
          checked={n.showHeader !== false}
          onChange={(e) => {
            onEdit({ showHeader: e.target.checked });
          }}
        />
        Header row
      </label>
      <div className={styles.tableInspector}>
        <span className="sect">Columns</span>
        {columns.map((column, index) => (
          <div className={styles.tableEditorRow} key={index}>
            <input
              className="field"
              aria-label={`Column ${index + 1}`}
              value={column}
              onFocus={() => {
                editing.current = false;
              }}
              onChange={(e) => {
                edit({
                  columns: columns.map((value, i) => (i === index ? e.target.value : value)),
                });
              }}
            />
            <button
              type="button"
              className="iconbtn size-7 shrink-0 text-[var(--tone-error)]"
              aria-label={`Delete column ${index + 1}`}
              disabled={columns.length === 1}
              onClick={() => {
                onEdit({
                  columns: columns.filter((_, i) => i !== index),
                  rows: rows.map((row) => row.filter((_, i) => i !== index)),
                });
              }}
            >
              <X className="size-3.5" />
            </button>
          </div>
        ))}
        <button
          type="button"
          className={styles.tableAdd}
          disabled={columns.length >= 12}
          onClick={() => {
            onEdit({
              columns: [...columns, `Column ${columns.length + 1}`],
              rows: rows.map((row) => [...row, ""]),
            });
          }}
        >
          <Plus size={14} />
          Add column
        </button>
        {rows.map((row, rowIndex) => (
          <fieldset key={rowIndex} className={styles.tableEditorRecord}>
            <legend>
              <span className={styles.tableRowHeader}>
                <span>Row {rowIndex + 1}</span>
                <button
                  type="button"
                  className="iconbtn size-7 text-[var(--tone-error)]"
                  aria-label={`Delete row ${rowIndex + 1}`}
                  onClick={() => {
                    onEdit({ rows: rows.filter((_, i) => i !== rowIndex) });
                  }}
                >
                  <X className="size-3.5" />
                </button>
              </span>
            </legend>
            {row.map((cell, colIndex) => (
              <input
                key={colIndex}
                className="field"
                aria-label={`Row ${rowIndex + 1}, column ${colIndex + 1}`}
                placeholder={columns[colIndex]}
                value={cell}
                onFocus={() => {
                  editing.current = false;
                }}
                onChange={(e) => {
                  edit({
                    rows: rows.map((r, i) =>
                      i === rowIndex
                        ? r.map((value, j) => (j === colIndex ? e.target.value : value))
                        : r,
                    ),
                  });
                }}
              />
            ))}
          </fieldset>
        ))}
        <button
          type="button"
          className={styles.tableAdd}
          disabled={rows.length >= 100}
          onClick={() => {
            onEdit({ rows: [...rows, columns.map(() => "")] });
          }}
        >
          <Plus size={14} />
          Add row
        </button>
      </div>
    </>
  );
}
