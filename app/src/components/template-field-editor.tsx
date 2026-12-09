"use client";

import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { SlashProvider } from "@milkdown/kit/plugin/slash";
import type { PayloadSchema } from "@/server/db/json-types";
import { EVENT_ENVELOPE_SCHEMA } from "@/server/integrations/routing/template-language/schema";
import {
  insertPlaceholder,
  placeholderAutocomplete,
  PlaceholderBridge,
  placeholderPlugins,
  placeholderPathValidation,
  placeholderQueryRange,
  listTemplatePathOptions,
} from "@/lib/milkdown-placeholder";
import { milkdownPopoverPositioning, repositionMilkdownPopover } from "@/lib/milkdown-floating";
import { MilkdownEditor, type MilkdownComposerHandle } from "@/components/milkdown-editor";
import { cn } from "@/lib/utils";

export const TemplateEventSchemaContext = createContext<PayloadSchema>(EVENT_ENVELOPE_SCHEMA);

export interface TemplateFieldEditorProps {
  value: string;
  onChange: (value: string) => void;
  schema: PayloadSchema;
  eventSchema?: PayloadSchema;
  taskSchema?: PayloadSchema;
  disabled?: boolean;
  singleLine?: boolean;
  placeholder?: string;
  testId?: string;
  /** Gives save actions access to the live, non-debounced document. */
  composerRef?: React.RefObject<MilkdownComposerHandle | null>;
}

export function TemplateFieldEditor({
  value,
  onChange,
  schema,
  eventSchema: suppliedEventSchema,
  taskSchema,
  singleLine,
  placeholder,
  testId,
  composerRef,
  disabled = false,
}: TemplateFieldEditorProps) {
  const contextEventSchema = useContext(TemplateEventSchemaContext);
  const eventSchema = suppliedEventSchema ?? contextEventSchema;
  const [bridge] = useState(() => new PlaceholderBridge());
  const plugins = useMemo(
    () => [
      ...placeholderPlugins,
      placeholderPathValidation(bridge),
      ...placeholderAutocomplete(bridge),
    ],
    [bridge],
  );
  const options = useMemo(
    () => listTemplatePathOptions(schema, eventSchema, { task: taskSchema }),
    [schema, eventSchema, taskSchema],
  );
  useEffect(() => {
    bridge.setPayloadSchema(schema);
  }, [bridge, schema]);
  useEffect(() => {
    bridge.setEventSchema(eventSchema);
  }, [bridge, eventSchema]);
  useEffect(() => {
    bridge.setTaskSchema(taskSchema);
  }, [bridge, taskSchema]);
  const menu = useRef<HTMLDivElement>(null);
  const [show, setShow] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const rows = options.filter(({ path }) => path.toLowerCase().includes(query.toLowerCase()));
  const active = Math.min(selected, Math.max(0, rows.length - 1));
  const live = useRef({ show, rows, active });
  useEffect(() => {
    live.current = { show, rows, active };
  });

  useEffect(() => {
    const content = menu.current;
    if (!content) return;
    const provider = new SlashProvider({
      content,
      trigger: "{",
      debounce: 50,
      ...milkdownPopoverPositioning(),
      shouldShow: (view) =>
        view.editable && bridge.armed && placeholderQueryRange(view.state) !== null,
    });
    provider.onShow = () => {
      setShow(true);
      setSelected(0);
    };
    provider.onHide = () => {
      setShow(false);
    };
    bridge.setProvider(provider);
    bridge.setViewHandler((view) => {
      setQuery(placeholderQueryRange(view.state)?.query ?? "");
    });
    return () => {
      provider.destroy();
      bridge.setProvider(null);
      bridge.setViewHandler(null);
    };
  }, [bridge]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      const { show, rows, active } = live.current;
      const view = bridge.view;
      if (!show || !view?.hasFocus()) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        bridge.provider?.hide();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopImmediatePropagation();
        setSelected(
          rows.length
            ? (active + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length
            : 0,
        );
      } else if (event.key === "Enter" && rows[active]) {
        event.preventDefault();
        event.stopImmediatePropagation();
        insertPlaceholder(view, rows[active].path);
        bridge.provider?.hide();
      }
    };
    window.addEventListener("keydown", keydown, true);
    return () => {
      window.removeEventListener("keydown", keydown, true);
    };
  }, [bridge]);
  useEffect(() => {
    if (show && bridge.view && menu.current) {
      repositionMilkdownPopover(bridge.view, menu.current);
      menu.current
        .querySelector(`[data-placeholder-index="${String(active)}"]`)
        ?.scrollIntoView({ block: "nearest" });
    }
  }, [show, rows.length, active, bridge]);

  return (
    <div data-testid={testId}>
      <MilkdownEditor
        value={value}
        composerRef={composerRef}
        onChange={onChange}
        editable={!disabled}
        singleLine={singleLine}
        extraPlugins={plugins}
        placeholder={placeholder}
        ariaLabel={placeholder ?? "Template text"}
      />
      <div
        ref={menu}
        role="listbox"
        aria-label="Template paths"
        data-testid="template-placeholder-menu"
        className={cn(
          "floating dense fixed z-50 max-h-64 min-w-48 overflow-y-auto p-1",
          !show && "invisible pointer-events-none",
        )}
      >
        {rows.map(({ path, description }, index) => (
          <button
            key={path}
            type="button"
            role="option"
            aria-label={path}
            aria-selected={index === active}
            data-placeholder-index={index}
            className={cn(
              "block w-full rounded px-2 py-1 text-left",
              index === active && "bg-accent",
            )}
            onMouseDown={(event) => {
              event.preventDefault();
              if (bridge.view) insertPlaceholder(bridge.view, path);
              bridge.provider?.hide();
            }}
          >
            <span className="block font-mono text-xs">{path}</span>
            {description ? (
              <span className="block text-xs text-muted-foreground">{description}</span>
            ) : null}
          </button>
        ))}
        {rows.length === 0 && (
          <div className="px-2 py-1 text-xs text-muted-foreground">No matching paths</div>
        )}
      </div>
    </div>
  );
}
