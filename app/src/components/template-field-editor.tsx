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
  fixedTemplatePlugins,
  type FixedTemplateToken,
} from "@/lib/milkdown-placeholder";
import {
  MenuDismissal,
  milkdownPopoverPositioning,
  repositionMilkdownPopover,
} from "@/lib/milkdown-floating";
import { MilkdownEditor, type MilkdownComposerHandle } from "@/components/milkdown-editor";
import { useEventCallback } from "@/hooks/use-event-callback";
import { cn } from "@/lib/utils";

export const TemplateEventSchemaContext = createContext<PayloadSchema>(EVENT_ENVELOPE_SCHEMA);

export interface TemplateFieldEditorProps {
  value: string;
  onChange: (value: string) => void;
  schema?: PayloadSchema;
  /** Mount-stable tokens for a plain, non-Markdown template. */
  tokens?: readonly FixedTemplateToken[];
  onSubmit?: () => void;
  onSuggestionsOpenChange?: (open: boolean) => void;
  ariaLabel?: string;
  eventSchema?: PayloadSchema;
  taskSchema?: PayloadSchema;
  disabled?: boolean;
  singleLine?: boolean;
  placeholder?: string;
  testId?: string;
  /** Gives save actions access to the live, non-debounced document. */
  composerRef?: React.RefObject<MilkdownComposerHandle | null>;
}

const EMPTY_SCHEMA: PayloadSchema = { type: "object" };

export function TemplateFieldEditor({
  value,
  onChange,
  schema = EMPTY_SCHEMA,
  tokens,
  onSubmit,
  onSuggestionsOpenChange,
  ariaLabel,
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
  const [bridge] = useState(() => new PlaceholderBridge(tokens));
  const plugins = useMemo(
    () => [
      ...(bridge.fixedValidPath ? fixedTemplatePlugins(bridge.fixedValidPath) : placeholderPlugins),
      placeholderPathValidation(bridge),
      ...placeholderAutocomplete(bridge),
    ],
    [bridge],
  );
  const options = useMemo(
    () => tokens ?? listTemplatePathOptions(schema, eventSchema, { task: taskSchema }),
    [tokens, schema, eventSchema, taskSchema],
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
  const [dismissal] = useState(() => new MenuDismissal());
  const notifySuggestions = useEventCallback((open: boolean) => onSuggestionsOpenChange?.(open));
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
    let open = false;
    const provider = new SlashProvider({
      content,
      trigger: "{",
      debounce: 50,
      ...milkdownPopoverPositioning(),
      shouldShow: (view) =>
        view.editable &&
        bridge.armed &&
        (!bridge.fixedValidPath || (view.hasFocus() && !dismissal.holds(view.state))) &&
        placeholderQueryRange(view.state) !== null,
    });
    provider.onShow = () => {
      setShow(true);
      setSelected(0);
      if (!open) {
        open = true;
        notifySuggestions(true);
      }
    };
    provider.onHide = () => {
      setShow(false);
      if (open) {
        open = false;
        notifySuggestions(false);
      }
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
  }, [bridge, dismissal, notifySuggestions]);

  const submit = useEventCallback(() => onSubmit?.());
  const canSubmit = onSubmit !== undefined;
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      const { show, rows, active } = live.current;
      const view = bridge.view;
      if (!view?.hasFocus()) return;
      if (canSubmit && (event.isComposing || view.composing)) return;
      if (!show) {
        if (canSubmit && view.editable && event.key === "Enter") {
          event.preventDefault();
          event.stopImmediatePropagation();
          submit();
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (bridge.fixedValidPath) dismissal.dismiss(view.state);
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
        insertPlaceholder(view, rows[active].path, bridge.fixedValidPath);
        bridge.provider?.hide();
      }
    };
    window.addEventListener("keydown", keydown, true);
    return () => {
      window.removeEventListener("keydown", keydown, true);
    };
  }, [bridge, canSubmit, dismissal, submit]);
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
        onBlur={
          bridge.fixedValidPath
            ? () => {
                if (bridge.view) dismissal.dismiss(bridge.view.state);
                bridge.provider?.hide();
              }
            : undefined
        }
        editable={!disabled}
        singleLine={singleLine}
        extraPlugins={plugins}
        placeholder={placeholder}
        ariaLabel={ariaLabel ?? placeholder ?? "Template text"}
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
              if (bridge.view) insertPlaceholder(bridge.view, path, bridge.fixedValidPath);
              bridge.provider?.hide();
            }}
          >
            <span className="block font-mono text-xs">{tokens ? `{${path}}` : path}</span>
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
