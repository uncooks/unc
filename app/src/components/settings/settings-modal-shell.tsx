"use client";

import * as React from "react";
import { ArrowLeft, X } from "lucide-react";

import { cn } from "@/lib/utils";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

/**
 * The settings-modal shell: a wide dialog with a vertical side-nav rail on the
 * left and a scrollable content pane on the right. Project, organization,
 * and account settings all use this shell.
 *
 * A sub-flow (add server, create runtime, invite member, …) does NOT open a
 * second dialog — that would stack a dialog on a dialog. Instead a section calls
 * `useSettingsSubview().open({title, content})` and the content pane swaps to it
 * in place with a back arrow, reusing the same create forms onboarding renders
 * on its own settings-shaped surface. The subview auto-closes when the active tab changes.
 */

export interface SettingsModalTab {
  value: string;
  label: string;
  icon: React.ReactNode;
  /** Widens the dialog while this tab is active. For a tab whose content has an
   *  irreducible width — the analytics memory table is 13 columns that all have
   *  to be readable at once. Declared per tab rather than raised for all of
   *  them: at the wide cap a settings form is a column of controls stranded in
   *  the middle of a very large empty dialog. */
  wide?: boolean;
  /** Sits at the foot of the rail, separated from the run of tabs above it.
   *  The `wide` tab takes this: parked at the bottom it is a destination you
   *  step into and back out of, so the dialog resizes on those two moves alone
   *  instead of every time you cross it on the way somewhere else. */
  bottom?: boolean;
  /** Places the tab under this group label. Ignored on a bottom tab. */
  group?: string;
}

interface SettingsSubview {
  title: React.ReactNode;
  /** One line under the title: the state of the thing being edited. */
  subtitle?: React.ReactNode;
  /** Right end of the header: actions that apply at once rather than on Save. */
  action?: React.ReactNode;
  onBack?: () => void;
  content: React.ReactNode;
  /** While the stack is open the covered tab panels are inert, and leaving an
   *  entry returns focus to the control that opened it. Read from the bottom
   *  entry; a pushed entry inherits it. */
  isolateCovered?: boolean;
}

type SettingsSubviewHeader = Pick<SettingsSubview, "title" | "subtitle" | "action">;

interface SettingsSubviewEntry extends SettingsSubview {
  id: number;
  /** The focused control when the entry opened; a menu item maps to its menu's trigger. */
  opener: HTMLElement | null;
}

function focusedOpener(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const focused = document.activeElement;
  if (!(focused instanceof HTMLElement) || focused === document.body) return null;
  const menu = focused.closest<HTMLElement>('[role="menu"]');
  if (!menu?.id) return focused;
  const trigger = [...document.querySelectorAll<HTMLElement>("[aria-controls]")].find(
    (element) => element.getAttribute("aria-controls") === menu.id,
  );
  return trigger ?? focused;
}

function canTakeFocus(element: HTMLElement) {
  return (
    element.isConnected &&
    !element.matches(":disabled") &&
    element.closest("[inert], [hidden]") === null
  );
}

interface SettingsSubviewApi {
  /** Present only inside a subview body. */
  entryId?: number;
  open: (view: SettingsSubview) => number;
  push: (view: SettingsSubview) => number;
  /** An id fences dismissal to the current top entry. */
  pop: (entryId?: number) => void;
  close: (entryId?: number) => void;
  updateHeader: (header: SettingsSubviewHeader) => void;
  isOpen: boolean;
}

const SettingsSubviewContext = React.createContext<SettingsSubviewApi | null>(null);

/**
 * Opens a subview whose content can dismiss only its own entry: a late
 * completion after Back, or after another subview replaced it, closes nothing else.
 */
export function openOwnSubview(
  subview: Pick<SettingsSubviewApi, "open" | "close">,
  view: (dismiss: () => void) => SettingsSubview,
): number {
  let id = Number.NaN;
  id = subview.open(
    view(() => {
      subview.close(id);
    }),
  );
  return id;
}

/** Push an in-place panel (with a back arrow) into the settings modal instead of
 *  opening a nested dialog. Returns null outside a settings modal. */
export function useSettingsSubview(): SettingsSubviewApi | null {
  return React.useContext(SettingsSubviewContext);
}

function SettingsSubviewBody({
  entry,
  active,
  api,
  updateEntryHeader,
}: {
  entry: SettingsSubviewEntry;
  active: boolean;
  api: SettingsSubviewApi;
  updateEntryHeader: (entryId: number | undefined, header: SettingsSubviewHeader) => void;
}) {
  const scopedApi = React.useMemo<SettingsSubviewApi>(
    () => ({
      ...api,
      entryId: entry.id,
      updateHeader: (header) => {
        updateEntryHeader(entry.id, header);
      },
    }),
    [api, entry.id, updateEntryHeader],
  );
  return (
    <div
      hidden={!active}
      className="min-h-0 flex-1 overflow-y-auto px-4 pt-2 pb-4 sm:px-6 sm:pt-3 sm:pb-6"
      data-testid={active ? "settings-subview-content" : undefined}
    >
      <SettingsSubviewContext.Provider value={scopedApi}>
        {entry.content}
      </SettingsSubviewContext.Provider>
    </div>
  );
}

export function SettingsModalShell({
  open,
  onOpenChange,
  title,
  tabs,
  tab,
  onTabChange,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: React.ReactNode;
  tabs: readonly SettingsModalTab[];
  tab: string;
  onTabChange: (tab: string) => void;
  /** One `<SettingsModalPanel value=…>` per tab. */
  children: React.ReactNode;
}) {
  const [stack, setStack] = React.useState<SettingsSubviewEntry[]>([]);
  const nextSubviewId = React.useRef(0);
  const subview = stack.at(-1);
  const subviewBackRef = React.useRef<HTMLButtonElement>(null);
  const contentPaneRef = React.useRef<HTMLDivElement>(null);
  /** Set when an isolating entry leaves: where focus goes once the stack commits. */
  const returnFocus = React.useRef<{ opener: HTMLElement | null } | null>(null);
  const activeTabIsWide = tabs.find((t) => t.value === tab)?.wide === true;
  const ungroupedTabs = tabs.filter((t) => !t.bottom && t.group === undefined);
  const bottomTabs = tabs.filter((t) => t.bottom);
  // Rail order is ungrouped tabs, groups in first-mention order, then bottom tabs.
  const groups = [
    ...new Set(
      tabs
        .filter((t) => !t.bottom)
        .map((t) => t.group)
        .filter((g): g is string => g !== undefined),
    ),
  ].map((name) => ({
    name,
    tabs: tabs.filter((t) => !t.bottom && t.group === name),
  }));

  const isSubviewOpen = subview !== undefined;
  const updateEntryHeader = React.useCallback(
    (entryId: number | undefined, header: SettingsSubviewHeader) => {
      setStack((current) => {
        const id = entryId ?? current.at(-1)?.id;
        if (!current.some((entry) => entry.id === id)) return current;
        return current.map((entry) => (entry.id === id ? { ...entry, ...header } : entry));
      });
    },
    [],
  );
  const subviewApi = React.useMemo<SettingsSubviewApi>(
    () => ({
      open: (view) => {
        const id = ++nextSubviewId.current;
        const opener = focusedOpener();
        setStack((current) => [{ ...view, id, opener: current[0]?.opener ?? opener }]);
        return id;
      },
      push: (view) => {
        const id = ++nextSubviewId.current;
        const opener = focusedOpener();
        setStack((current) => [
          ...current,
          {
            ...view,
            id,
            opener,
            isolateCovered: view.isolateCovered ?? current[0]?.isolateCovered,
          },
        ]);
        return id;
      },
      pop: (entryId) => {
        setStack((current) => {
          const top = current.at(-1);
          if (!top || (entryId !== undefined && top.id !== entryId)) return current;
          returnFocus.current = top.isolateCovered ? { opener: top.opener } : null;
          return current.slice(0, -1);
        });
      },
      close: (entryId) => {
        setStack((current) => {
          const top = current.at(-1);
          if (!top || (entryId !== undefined && top.id !== entryId)) return current;
          returnFocus.current = current[0]?.isolateCovered ? { opener: current[0].opener } : null;
          return [];
        });
      },
      isOpen: isSubviewOpen,
      updateHeader: (header) => {
        updateEntryHeader(undefined, header);
      },
    }),
    [isSubviewOpen, updateEntryHeader],
  );

  // A subview belongs to the tab that opened it — switching tabs drops it.
  // Adjusted during render (the recommended pattern) rather than in an effect,
  // which would paint one stale frame and trip the cascading-render lint.
  const [subviewTab, setSubviewTab] = React.useState(tab);
  if (tab !== subviewTab) {
    setSubviewTab(tab);
    setStack([]);
  }

  // Entering a subview changes the active surface without opening a new
  // dialog. Put keyboard focus on its navigation control, not its first field:
  // auto-focusing the field made every create/edit view jump into editing and
  // opened the software keyboard on touch devices.
  // An isolating entry hands focus back to its opener when it leaves; if the
  // opener is gone or unusable, to the revealed Back, else the visible panel.
  const activeSubviewId = subview?.id;
  React.useEffect(() => {
    const leaving = returnFocus.current;
    returnFocus.current = null;
    const opener = leaving?.opener;
    if (opener && canTakeFocus(opener)) {
      opener.focus({ preventScroll: true });
      return;
    }
    if (activeSubviewId !== undefined) {
      subviewBackRef.current?.focus({ preventScroll: true });
      return;
    }
    if (leaving)
      contentPaneRef.current
        ?.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')
        ?.focus({ preventScroll: true });
  }, [activeSubviewId]);
  const isolateCovered = stack[0]?.isolateCovered === true;

  const renderTrigger = (t: SettingsModalTab) => (
    <TabsTrigger
      key={t.value}
      value={t.value}
      data-testid={`settings-modal-tab-${t.value}`}
      // `flex-none` beats the trigger's base `flex-1`: with the list owning the
      // rail's full height, that would have each tab grow to fill it.
      className={cn("flex-none", t.bottom && "mt-auto")}
    >
      {t.icon}
      {t.label}
    </TabsTrigger>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        // The base grid/gap/padding/rounding are overridden: this dialog is a
        // two-pane flex box whose content pane owns the only scroll. Mobile is
        // full-screen (square, edge-to-edge); from `sm` up it's a centred dialog
        // capped at ~92vw / 1040px so data-dense tabs (such as the memory
        // graph) get room while wide tables still scroll internally; a tab
        // marked `wide` raises that cap to 1440px for as long as it is active.
        // Every width/rounding MUST carry the `sm:` prefix — tailwind-merge won't
        // dedupe a plain utility against the base `sm:max-w-sm`.
        className={cn(
          "flex h-[100svh] max-h-[100svh] w-full max-w-full flex-col gap-0 overflow-clip rounded-none p-0 shadow-[var(--shadow-lg)] sm:h-[min(85svh,760px)] sm:w-[92vw] sm:rounded-[var(--radius-12)]",
          activeTabIsWide ? "sm:max-w-[1440px]" : "sm:max-w-[1040px]",
        )}
        // No corner X. It is absolutely positioned over the content pane, which
        // is the modal's only scroller — so it sits on top of whatever scrolls
        // through the top-right corner, and every settings section floats its
        // add action at exactly that spot. On DESKTOP Esc and the backdrop are
        // the way out; mobile is full-screen with neither, so the mobile
        // header strip below carries its own close button.
        showCloseButton={false}
      >
        {/* The visible rail label is the bare scope name ("Example organization",
            "Account"); the accessible name still has to say what the dialog
            IS, so the word lives here instead of in every caller's title. */}
        <DialogTitle className="sr-only">{title} settings</DialogTitle>
        <SettingsSubviewContext.Provider value={subviewApi}>
          <Tabs
            orientation="vertical"
            value={tab}
            onValueChange={(v) => {
              if (typeof v === "string") onTabChange(v);
            }}
            className="flex min-h-0 flex-1 flex-col gap-0 sm:flex-row"
          >
            {/* Mobile: title + a Select tab-picker (the side rail doesn't fit a
                phone). Hidden from `sm` up, where the rail takes over. */}
            <div className="flex flex-col gap-2 border-b border-[var(--line)] p-3 sm:hidden">
              {/* Mobile MUST keep a close control. The dialog is full-screen
                  here, so it covers its own backdrop — there is nothing to tap
                  outside it — and there is no Esc key. This strip is real
                  layout above the scroller, not the absolute corner X, so
                  nothing ever passes under it. */}
              <div className="flex items-center gap-1">
                <span className="sect min-w-0 flex-1 truncate">{title}</span>
                <button
                  type="button"
                  className="iconbtn -mr-1 size-7 shrink-0"
                  aria-label="Close settings"
                  data-testid="settings-modal-close"
                  onClick={() => {
                    onOpenChange(false);
                  }}
                >
                  <X className="size-4" />
                </button>
              </div>
              {tabs.length > 0 ? (
                <Select
                  value={tab}
                  onValueChange={(v) => {
                    if (typeof v !== "string") return;
                    onTabChange(v);
                  }}
                >
                  <SelectTrigger size="sm" aria-label="Settings section" className="w-full">
                    <SelectValue>{tabs.find((t) => t.value === tab)?.label ?? tab}</SelectValue>
                  </SelectTrigger>
                  {/* Same order as the desktop rail: tabs, groups, bottom tabs. */}
                  <SelectContent>
                    {ungroupedTabs.map((t) => (
                      <SelectItem key={t.value} value={t.value}>
                        {t.label}
                      </SelectItem>
                    ))}
                    {groups.map((g) => (
                      <React.Fragment key={g.name}>
                        {g.tabs.map((t) => (
                          <SelectItem key={t.value} value={t.value}>
                            {g.name}: {t.label}
                          </SelectItem>
                        ))}
                      </React.Fragment>
                    ))}
                    {bottomTabs.map((t) => (
                      <SelectItem key={t.value} value={t.value}>
                        {t.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : null}
            </div>

            {/* Desktop: vertical side-nav rail */}
            <div className="hidden w-56 shrink-0 flex-col gap-1 border-r border-[var(--line)] bg-[var(--bubble)]/30 p-3 sm:flex">
              {/* `.sect`, the same caps micro-label the left sidebar uses to
                  name an org group — the rail is chrome, and the tab list
                  below it is what the eye is meant to land on. */}
              <div className="sect truncate px-2.5 pt-1 pb-0.5">{title}</div>
              {/* `flex-1` so the list owns the rail's remaining height — that is
                  what `mt-auto` on a `bottom` tab pushes against. */}
              <TabsList
                variant="chrome"
                className="w-full flex-1 items-stretch justify-start gap-0.5"
              >
                {ungroupedTabs.map(renderTrigger)}
                {groups.map((g) => (
                  <React.Fragment key={g.name}>
                    <div className="sect truncate px-2.5 pt-4 pb-1">{g.name}</div>
                    {g.tabs.map(renderTrigger)}
                  </React.Fragment>
                ))}
                {bottomTabs.map(renderTrigger)}
              </TabsList>
            </div>

            {/* Content pane — the modal's only scroller. `min-w-0` so a wide
                child (e.g. a `SettingsTable` with its own `overflow-x-auto`) can
                scroll internally instead of forcing the pane past the dialog.
                `relative` anchors the subview overlay. */}
            <div
              ref={contentPaneRef}
              className="@container/settings relative flex min-h-0 min-w-0 flex-1 flex-col"
            >
              {/* Tab panels stay MOUNTED under the subview overlay — a sub-flow
                  must not discard the panel's transient UI state (expanded rows,
                  archived disclosures, scroll). The overlay covers them
                  opaquely; an isolating stack also takes them out of the tab
                  order and the accessibility tree. */}
              <div className="flex min-h-0 min-w-0 flex-1 flex-col" inert={isolateCovered}>
                {children}
              </div>
              {subview ? (
                <div className="absolute inset-0 z-10 flex flex-col bg-popover">
                  <div className="flex items-center gap-2 border-b border-[var(--line)] px-4 py-3">
                    <button
                      ref={subviewBackRef}
                      type="button"
                      className="iconbtn size-7"
                      onClick={() => {
                        if (subview.onBack) subview.onBack();
                        else subviewApi.pop();
                      }}
                      aria-label="Back"
                      data-testid="settings-modal-back"
                    >
                      <ArrowLeft className="size-4" />
                    </button>
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span
                        className="text-14 font-semibold text-[var(--t1)]"
                        data-testid="settings-subview-title"
                      >
                        {subview.title}
                      </span>
                      {subview.subtitle != null ? (
                        <span className="text-12 text-[var(--t3)]">{subview.subtitle}</span>
                      ) : null}
                    </div>
                    {subview.action}
                  </div>
                  {/* Half padding on top: the header rule above already
                      separates, and the first `SettingsRow` brings its own
                      `py-2` inside a 48px box, so a full 24px on top of that
                      opened every subview with a band of empty white. */}
                  {stack.map((entry) => (
                    <SettingsSubviewBody
                      key={entry.id}
                      entry={entry}
                      active={entry.id === subview.id}
                      api={subviewApi}
                      updateEntryHeader={updateEntryHeader}
                    />
                  ))}
                </div>
              ) : null}
            </div>
          </Tabs>
        </SettingsSubviewContext.Provider>
      </DialogContent>
    </Dialog>
  );
}

/** One tab's content pane. Scrolls independently; sections flow. */
export function SettingsModalPanel({
  value,
  className,
  children,
  ...rest
}: Omit<React.ComponentProps<typeof TabsContent>, "value"> & { value: string }) {
  return (
    <TabsContent
      value={value}
      className={cn("min-h-0 flex-1 overflow-y-auto p-4 outline-none sm:p-6", className)}
      {...rest}
    >
      {children}
    </TabsContent>
  );
}
