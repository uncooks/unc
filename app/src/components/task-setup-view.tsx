"use client";

import { useToolchainsPreparing } from "@/hooks/use-toolchains-preparing";

import { TaskNavigationComplete } from "@/contexts/task-navigation";

import { CommandRetryControl } from "@/components/command-retry-control";

import { useNormalizedTaskSnapshot } from "@/hooks/use-task-entity-cache";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { toast } from "sonner";
import { signedCommitsBaseMessage } from "@/lib/connection-label";
import {
  AlignLeft,
  Archive,
  Code2,
  FileText,
  GitBranchPlus,
  MessageSquareText,
  Play,
  RotateCcw,
} from "lucide-react";
import { trpc } from "@/components/providers";
import { useEntityUrls } from "@/contexts/tenant-host";
import { unescapeMarkdownText } from "@/lib/markdown-render";
import { useRouteEntities } from "@/contexts/route-entities";
import { usePendingArchives } from "@/contexts/sidebar-scope";
import { useTasksPaneArchiveTarget } from "@/components/app-sidebar-left";
import { useTaskNavigate } from "@/components/task-link";
import type { InsertRef, MilkdownComposerHandle } from "@/components/milkdown-editor";
import { ProseInput, useProseUploads } from "@/components/prose-input";
import { useComposerUploadOwnership } from "@/hooks/use-composer-upload-ownership";
import { uploadIdsInMarkdown } from "@/lib/composer-upload-ownership";
import { Button } from "@/components/ui/button";
import { PendingIcon } from "@/components/ui/pending-icon";
import { useAsyncControl, useAsyncWrite, type AsyncState } from "@/hooks/use-async-control";
import { useTaskSettingSources } from "@/hooks/use-task-setting-source";
import { useTaskWorkerOverrides, type WorkerRoleEdit } from "@/hooks/use-task-worker-overrides";
import { createAsyncConfirmation } from "@/lib/async-value-core";
import { AsyncWriteQueue } from "@/lib/async-write-queue";
import type { TaskDeliveryCode, TaskKind, ValidationEffort } from "@/server/db/schema";
import { TaskPageSkeleton } from "@/components/task-page-skeleton";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SETTINGS_ROW_STACK_NARROW } from "@/components/ui/settings";
import { cn } from "@/lib/utils";
import { RuntimeSelect, type RuntimeRow } from "@/components/runtime-select";
import { isManagerKind } from "@/lib/manager-task";
import { WorkflowSelect, type WorkflowOption } from "@/components/workflow-select";
import {
  ChildWorkflowEffortControl,
  ChildWorkflowsSelect,
  CollabChildWorkflowGroup,
  useCollabChildProjects,
  type ChildWorkflowOption,
} from "@/components/child-workflows-select";
import { effortOptions, ValidationEffortControl } from "@/components/validation-effort-control";
import { taskSupportsValidation } from "@/lib/validation-effort";
import {
  canEditTaskIdentity,
  firstWorkflowFor,
  identityForWorkflow,
  identityType,
  offeredTypes,
  workflowChoiceApplicable,
  workflowIdentityKind,
  workflowMatchesType,
  type TaskIdentityType,
} from "@/lib/task-identity-options";
import { PICKER_EDGE_END, PickerButton, PickerPencil } from "@/components/ui/picker-trigger";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  codeUnavailableReason,
  defaultRepositoryPair,
  goalBaseProvisionCandidate,
  grantLineMessage,
  grantMatches,
  missingBranchMessage,
  REPOSITORY_CHANGED,
  REPOSITORY_UNAVAILABLE,
  REPOSITORY_UNVERIFIED,
  repositoryAccessMessage,
  repositoryAccessProblem,
  repositoryCheckInput,
  repositoryErrorCode,
  repositoryErrorOutcome,
  repositoryFileLinkTarget,
  repositoryReadScope,
  repositoryRemote,
  repositoryResponseMatches,
  repositoryRowLayout,
  resolveRepositoryPair,
  retryRepositoryRead,
  samePair,
  savedRepositoryPair,
  type RepositoryFileLinks,
  type RepositoryFileSource,
  type RepositoryPair,
  type RepositoryPairDraft,
  type RepositoryRemote,
  type RepositorySetup,
  type TypedBaseIntent,
  writtenTypedIntent,
} from "@/lib/task-repository-pair";
import { isChildConfigKey } from "@/lib/child-workflow-keys";
import type { AgentConfig } from "@/server/db/json-types";
import { defaultAgentPrefs, resolveSetupAgentPrefs, type AgentPrefs } from "@/lib/agent-prefs";
import { useFileDrop } from "@/hooks/use-file-drop";
import { useTaskCommand } from "@/hooks/use-task-command";
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import { freshRead, useTaskRepositorySetup } from "@/hooks/use-task-repository-setup";
import { repositoryReadQueryKey } from "@/lib/repository-read-witness";
import { useQueryClient } from "@tanstack/react-query";
import {
  repositoryAccessKey,
  repositoryAccessLedger,
  useRepositoryAccess,
  useRepositoryPairVerdict,
  useRepositoryReadFreshness,
} from "@/lib/repository-access-ledger";
import { useTaskHeavySlices } from "@/hooks/use-task-heavy-slices";
import { FileDropOverlay } from "@/components/file-drop-overlay";
import {
  codeDeliverableBlockedReason,
  showGitControls,
  baseBranchValidation,
} from "@/lib/task-ui-capabilities";
import {
  missingTaskActionReason,
  renderedTaskAction,
  resolveAbandonActionIdentityAttempt,
  taskActionAttemptAfterFailure,
  type AbandonActionIdentityAttempt,
} from "@/lib/task-state/client-actions";
import {
  buildTaskSetupFieldUpdate,
  nextSetupFieldsShown,
  SetupTextWriter,
  registerSetupConfigQueue,
  registerSetupTextWriter,
  SETUP_TEXT_FIELDS,
  type SetupFieldsShown,
  type TaskSetupFieldUpdate,
  type TaskSetupTextField,
} from "@/lib/task-setup-edits";

import { TaskExternalConversationLink } from "@/components/task-external-conversation-link";
import { TaskLabelSelect } from "@/components/task-label-select";
import {
  RelatedChainLinks,
  TreeGlyph,
  treeLineIndentPx,
  useRelatedTaskChain,
} from "@/components/related-task-chain";
import { useNoteTaskSeen } from "@/hooks/use-mark-task-seen";

class SetupGeneration {
  private revision = 0;
  current = () => this.revision;
  bump = () => {
    this.revision += 1;
  };
}

interface BranchDraft {
  value: string;
  typeIntent: number;
  /** The typed intent live when this draft was made, if any. */
  intentId?: number;
  /**
   * A project with remotes: the remote the draft selects, the saved pair the
   * edit started from, and how many own repository writes had been
   * acknowledged then. A later acknowledgement moves the basis to that
   * write's expected pair.
   */
  repository?: { remoteId: string; fallback: string; basis: RepositoryPair | null; acks: number };
}

interface BranchSubmission extends BranchDraft {
  draft: BranchDraft;
}

function sameBranchDraft(a: BranchDraft | undefined, b: BranchDraft): boolean {
  return (
    a?.value === b.value &&
    a.typeIntent === b.typeIntent &&
    a.repository?.remoteId === b.repository?.remoteId
  );
}

/**
 * How Go's repository step ended: `scalar` leaves the project-level checks to
 * the start itself, `verified` read the task's pair fresh and found nothing
 * blocking, `restart` saw the state move under it, and `stop` reported why
 * Go cannot start. A checked pair carries `admit`, which says at the last
 * moment before the start is queued whether the verdict still holds.
 */
type RepositoryGate =
  | "scalar"
  | "restart"
  | "stop"
  | { expectedCardChangeSeq: number; admit: () => boolean };

function sameIdentity(a: RepositorySetup["identity"], b: RepositorySetup["identity"]) {
  return a.workflowId === b.workflowId && a.kind === b.kind && a.deliveryCode === b.deliveryCode;
}

/** Keep the displayed identity and selection across restarts of the same Go press. */
interface StartAttempt {
  identity: RepositorySetup["identity"];
  /** Undefined if no converted setup was displayed at press time; null is a known empty selection. */
  readonly pair: RepositoryPair | null | undefined;
  acks: number;
  rereads: number;
}

const TASK_SETUP_SLICES = ["taskMeta", "validation", "projectSetup"] as const;
const PINNED_RUNTIME_UNAVAILABLE =
  "Pinned to a runtime you can't use. A member assigned to that runtime must start this task.";

/**
 * The title wraps to its available width, including in browsers without
 * field-sizing. 22/30 sits above the 11–18 type scale on purpose: it is the
 * page's one heading.
 */
function SetupTitle({
  value,
  readOnly,
  onChange,
  onBlur,
  asyncState,
}: {
  asyncState: AsyncState;
  value: string;
  readOnly: boolean;
  onChange: (value: string) => void;
  onBlur: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const field = ref.current;
    if (!field) return;
    const resize = () => {
      field.style.height = "0px";
      field.style.height = `${String(field.scrollHeight)}px`;
    };
    resize();
    let width = field.clientWidth;
    const observer = new ResizeObserver(() => {
      if (field.clientWidth === width) return;
      width = field.clientWidth;
      resize();
    });
    observer.observe(field);
    return () => {
      observer.disconnect();
    };
  }, [value]);

  return (
    <textarea
      ref={ref}
      rows={1}
      aria-label="Task title"
      data-testid="task-setup-title"
      data-async={asyncState}
      readOnly={readOnly}
      className="block w-full min-w-0 resize-none overflow-hidden border-0 bg-transparent p-0 text-[22px] leading-[30px] font-semibold tracking-[-0.01em] text-t1 outline-none"
      value={value}
      onChange={(event) => {
        onChange(event.target.value.replace(/[\r\n]+/g, " "));
      }}
      onBlur={onBlur}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
    />
  );
}

/** The brief stores hard line breaks (`\\` + newline) as plain newlines. */
function normalizeBriefMarkdown(markdown: string): string {
  return markdown.replace(/\\\n/g, "\n");
}

/** Owned uploads against the live editors when a save was built. */
interface SetupUploadSnapshot {
  owned: string[];
  unreferenced: string[];
  pending: boolean;
}

/**
 * Upload refs appended to `text` as their own paragraph, so a final code
 * fence, table or list cannot absorb them.
 */
function appendUploadRefs(text: string, markdown: string): string {
  const body = text.trimEnd();
  if (!body) return markdown;
  const closer = openFenceCloser(body);
  return `${body}${closer === null ? "" : `\n${closer}`}\n\n${markdown}`;
}

/**
 * The line that closes a top-level fenced code block left open at the end of
 * `markdown`, or null. A fence nested in a list item or quote ends with its
 * container, which the paragraph after a blank line closes.
 */
function openFenceCloser(markdown: string): string | null {
  let open: { char: string; length: number } | null = null;
  for (const line of markdown.split("\n")) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    const run = match[1] ?? "";
    const rest = match[2] ?? "";
    const char = run.charAt(0);
    if (open === null) {
      // A backtick fence's info string cannot contain a backtick.
      if (char === "`" && rest.includes("`")) continue;
      open = { char, length: run.length };
    } else if (char === open.char && run.length >= open.length && rest.trim() === "") {
      open = null;
    }
  }
  return open === null ? null : open.char.repeat(open.length);
}

/**
 * The live text of a field's editor when it differs from `shown`, the value it
 * was rendered with; null when it does not or no editor is mounted.
 */
function unreportedEdit(
  handle: MilkdownComposerHandle | null,
  field: TaskSetupTextField,
  shown: string,
): string | null {
  if (!handle) return null;
  const markdown = handle.getMarkdown();
  const live = field === "brief" ? normalizeBriefMarkdown(markdown) : markdown;
  return unchangedInEditor(handle, field, live, shown) ? null : live;
}

/**
 * Whether `value`, read from a field's editor, still says what is stored.
 * The editor writes Markdown in its own canonical form, so a stored value it
 * would rewrite (list markers, escapes) compares through `roundTrip`.
 */
function unchangedInEditor(
  handle: MilkdownComposerHandle | null,
  field: TaskSetupTextField,
  value: string,
  stored: string,
): boolean {
  if (value === stored) return true;
  if (!handle) return false;
  const canonical = handle.roundTrip(stored);
  return value === (field === "brief" ? normalizeBriefMarkdown(canonical) : canonical);
}

/**
 * The brief/content editing surface — one string, because the two editors are
 * the same surface showing different fields and must not drift.
 *
 * Flush with the column: the box's border sits on the column edges like every
 * other element on the page, and the text is inset by the box's own padding.
 * All the prose rules (leading, headings, code, lists) come from
 * `milkdown-editor.css`, keyed on `.md-prose`. The hairline is permanent and is
 * the whole affordance — the only thing marking the text as editable.
 */
const EDITOR_SURFACE =
  "async-target text-15 leading-6 text-t1 rounded-[var(--radius-12)] border border-[var(--line)] px-3.5 py-3";

const EDITOR_PLACEHOLDER =
  "Describe the task. / to insert or format, # to reference, or drop files here.";

/**
 * One configuration row: label (plus a one-line explanation, only where the
 * control alone does not say what it does) at the left, its control at the
 * right. The settings shape uses a minimum height so an
 * appearing control never shifts layout, no horizontal dividers, groups
 * separated by a `.sect` label and spacing. Setup is a pre-flight checklist
 * read top-to-bottom before Go, so the rows stay on the page rather than
 * behind a settings-style modal.
 */
function SetupRow({
  label,
  description,
  htmlFor,
  stack = "box",
  compact = false,
  children,
}: {
  label: string;
  description?: ReactNode;
  /** Set for rows whose control is a labelable element (the switches). */
  htmlFor?: string;
  /**
   * When the row stacks label over control below `sm`.
   *
   * `"box"` (default) is `SETTINGS_ROW_STACK_NARROW`: it stacks when the
   * control is a box by its slot.
   *
   * `"never"` keeps a picker value beside its label: Runtime, Workflow,
   * Subtasks and Base branch are a word or two of text, and the cell shrinks
   * so the value truncates instead of pushing the label out.
   *
   * `"phone"` always stacks below `sm`, for a control that matches no slot arm
   * and is still too wide to share a phone line: Validate's 4-segment dial
   * left its description one word per line.
   */
  stack?: "box" | "never" | "phone";
  /** 40px rows: Execution's single-line picker rows. Behavior's are 44px. */
  compact?: boolean;
  children: ReactNode;
}) {
  return (
    // The narrow-stack rule is `SettingsRow`'s, imported rather than restated:
    // this is the same shape.
    <div
      data-setup-row=""
      className={cn(
        "flex items-center justify-between gap-6 py-1",
        compact ? "min-h-10" : "min-h-11",
        stack === "box"
          ? SETTINGS_ROW_STACK_NARROW
          : stack === "phone"
            ? "max-sm:flex-col max-sm:items-stretch max-sm:gap-1.5"
            : // A row that never stacks has to fit both columns at 390px, and
              // 24px of gutter between a wrapping description and its value is
              // a luxury there.
              "max-sm:gap-3",
      )}
    >
      {/* Beside a value that wraps, a short label keeps its line: it gives no
          ground until it reaches its share of the row. */}
      <div
        className={cn("flex min-w-0 flex-col gap-0.5", stack === "never" && "shrink-0 max-w-[55%]")}
      >
        {htmlFor ? (
          <label htmlFor={htmlFor} className="cursor-pointer text-14 text-t1">
            {label}
          </label>
        ) : (
          <span className="text-14 text-t1">{label}</span>
        )}
        {description ? <span className="text-13 text-t3">{description}</span> : null}
      </div>
      {/* No width of its own: stacked, the row's `items-stretch` sizes this
          cell to the row, and on one line `shrink-0` sizes it to its content.
          A non-stacking row is the exception — it never gets a line to itself,
          so the cell has to be able to give ground (`min-w-0`, shrinkable) and
          let the trigger's own `truncate` engage instead of pushing the label
          out of the column. */}
      <div
        className={cn(
          "flex items-center gap-2",
          stack !== "never"
            ? "shrink-0"
            : // Floored at a share of the row on a phone: flexbox distributes
              // the squeeze in proportion to each column's content width, so an
              // unfloored value gives way before a long label does.
              "min-w-0 max-sm:min-w-[45%] max-sm:justify-end",
        )}
      >
        {children}
      </div>
    </div>
  );
}

// 16px below `md`: iOS Safari zooms into any smaller field on focus.
const BRANCH_INPUT =
  "h-7 w-45 max-w-full min-w-0 rounded-[var(--radius-8)] async-border border border-[var(--line-strong)] bg-content px-2 font-mono text-16 text-t1 outline-none md:text-13 placeholder:text-t3 focus-visible:[outline:var(--focus-ring)] focus-visible:[outline-offset:-1px] disabled:cursor-not-allowed disabled:opacity-50";
const BRANCH_INPUT_INVALID = "border-[var(--tone-error)] text-[var(--tone-error)]";
/**
 * Held: an unverified setup keeps the value and an open editor on screen, with
 * focus where it was, but takes no edits until it is read again.
 */
const HELD_CONTROL = "cursor-not-allowed opacity-50 hover:bg-transparent";
/**
 * A value at rest that wraps on a phone instead of clipping, so a long name
 * stays readable there. From `sm` it keeps the row's one line, truncated, the
 * whole value in its title and accessible name.
 */
const WRAPPED_VALUE =
  "h-auto min-h-7 whitespace-normal py-1 text-right sm:h-7 sm:py-0 sm:whitespace-nowrap";
const WRAPPED_TEXT = "min-w-0 wrap-anywhere sm:truncate";
/**
 * From `sm`, a value with a line beside it takes its share of the row, 1 to
 * the line's 2, and truncates past it; whichever needs less leaves the rest
 * to the other.
 */
const SHARED_VALUE = "sm:max-w-max sm:flex-[1_1_0%]";
/** From `sm`, one line whose `NamedText` name truncates and nothing else. */
const TRUNCATING_LINE = "sm:flex sm:min-w-0 sm:overflow-hidden sm:whitespace-nowrap";

/**
 * A sentence naming a branch. Inline it wraps as one text; inside
 * `TRUNCATING_LINE` the words around the name keep their width and the name
 * truncates, so a long name never hides what the sentence says.
 */
function NamedText({ text, name }: { text: string; name: string | null }) {
  if (!name) return text;
  // The name as a word: a branch name has no spaces, and a sentence quotes it
  // or sets it off with spaces, so a name inside another word is not it.
  const bound = (char: string | undefined) => char === undefined || char === " " || char === '"';
  let at = text.indexOf(name);
  while (at >= 0 && !(bound(text[at - 1]) && bound(text[at + name.length]))) {
    at = text.indexOf(name, at + 1);
  }
  if (at < 0) return text;
  return (
    <>
      <span className="sm:shrink-0 sm:whitespace-pre">{text.slice(0, at)}</span>
      <span className="sm:min-w-0 sm:truncate" data-name="">
        {name}
      </span>
      <span className="sm:shrink-0 sm:whitespace-pre">{text.slice(at + name.length)}</span>
    </>
  );
}

/**
 * The base branch: a typed value, so at rest it is the picker look with a
 * pencil, showing the branch the task will actually be cut from. A click opens
 * an input holding the override (empty means the project default). Blur or
 * Enter returns to rest; Escape restores the value it opened with. An invalid
 * branch keeps the input on screen in the error colour, since the value at
 * rest would hide what needs fixing.
 *
 * With `pair` (one remote of a project with remotes), focus moving into the
 * row's notices keeps the input open, Enter commits a draft held back during
 * recovery and does nothing while held, and Escape is the parent's cancel.
 */
function BaseBranchField({
  value,
  defaultBranch,
  disabled,
  invalid,
  onChange,
  asyncState,
  wrap = false,
  share = false,
  held = false,
  pair,
}: {
  asyncState: AsyncState;
  /** The override being edited; `""` is "use the project default". */
  value: string;
  defaultBranch: string | null;
  disabled: boolean;
  invalid: boolean;
  onChange: (next: string) => void;
  /** Wrap a long value at rest on a phone instead of truncating it. */
  wrap?: boolean;
  /** A line sits beside the value at rest (see `SHARED_VALUE`). */
  share?: boolean;
  /** Shown and focusable, but takes no edits (see `HELD_CONTROL`). */
  held?: boolean;
  pair?: {
    /** The row's notices: focus there stays inside the open field. */
    boundary: RefObject<HTMLElement | null>;
    onOpen: () => void;
    onCommit: () => void;
    onCancel: (openedWith: string) => void;
  };
}) {
  const [editing, setEditing] = useState(false);
  // 16px below `md`: iOS Safari zooms into any smaller field on focus.
  const openedWith = useRef(value);
  const inputRef = useRef<HTMLInputElement>(null);
  const boundary = pair?.boundary;
  const inside = (node: EventTarget | null) =>
    node instanceof Node &&
    (inputRef.current?.contains(node) === true || boundary?.current?.contains(node) === true);
  // Leaving the notices for anywhere but the input closes the field.
  useEffect(() => {
    const notices = boundary?.current;
    if (!editing || !notices) return;
    const leave = (event: FocusEvent) => {
      if (!inside(event.relatedTarget)) setEditing(false);
    };
    notices.addEventListener("focusout", leave);
    return () => {
      notices.removeEventListener("focusout", leave);
    };
  });
  const begin = () => {
    openedWith.current = value;
    pair?.onOpen();
    setEditing(true);
  };
  const trimmed = value.trim();
  const effective = trimmed.length > 0 ? trimmed : (defaultBranch ?? "default");

  if (!editing && !invalid) {
    return (
      <PickerButton
        disabled={disabled}
        aria-disabled={held || undefined}
        aria-label={`Base branch: ${effective}`}
        title={wrap ? effective : undefined}
        data-testid="task-setup-base-branch"
        data-async={asyncState}
        className={cn(
          PICKER_EDGE_END,
          "font-mono text-13",
          wrap && WRAPPED_VALUE,
          share && SHARED_VALUE,
          held && HELD_CONTROL,
        )}
        onClick={() => {
          if (held) return;
          begin();
        }}
      >
        <span className={wrap ? WRAPPED_TEXT : "min-w-0 truncate"}>{effective}</span>
        <PickerPencil />
      </PickerButton>
    );
  }
  return (
    <input
      ref={inputRef}
      // A click on the value means "edit it"; the field takes focus as it opens.
      // eslint-disable-next-line jsx-a11y/no-autofocus
      autoFocus={editing}
      type="text"
      spellCheck={false}
      autoComplete="off"
      aria-label="Base branch"
      aria-invalid={invalid}
      data-testid="task-setup-base-branch"
      disabled={disabled}
      readOnly={held}
      aria-disabled={held || undefined}
      data-async={asyncState}
      value={value}
      placeholder={defaultBranch ?? "default"}
      onChange={(event) => {
        onChange(event.target.value);
      }}
      onFocus={() => {
        if (!editing && !held) begin();
      }}
      onBlur={(event) => {
        if (pair && inside(event.relatedTarget)) return;
        setEditing(false);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          if (pair) {
            if (held) return;
            pair.onCommit();
          }
          event.currentTarget.blur();
        } else if (event.key === "Escape") {
          event.preventDefault();
          if (pair) pair.onCancel(openedWith.current);
          else onChange(openedWith.current);
          event.currentTarget.blur();
        }
      }}
      className={cn(BRANCH_INPUT, invalid && BRANCH_INPUT_INVALID, held && HELD_CONTROL)}
    />
  );
}

/**
 * The base branch of a task in a project with several remotes: `remote/branch`
 * at rest, in the picker look with a pencil. A click opens one group: the
 * shared remote picker, then the inline branch input. Choosing a remote takes
 * its default branch, and a blank branch means that default. The pair is
 * committed on Enter or when focus leaves the group; the open remote popup is
 * portaled but counts as inside, and so do the row's notices with their
 * Retry. Escape restores the pair the group opened with and writes nothing;
 * inside the popup it only closes the popup. While held, leaving the group
 * and Enter neither commit nor close; Escape still discards. `onCommit` says
 * whether the commit is explicit (Enter) or the group was left.
 */
function RepositoryPairField({
  remotes,
  value,
  disabled,
  held,
  invalid,
  share,
  asyncState,
  boundary,
  onOpen,
  onChange,
  onCommit,
  onCancel,
}: {
  remotes: readonly RepositoryRemote[];
  /** The pair shown: the draft, a pending Type change's preview, or the saved pair. */
  value: RepositoryPairDraft;
  disabled: boolean;
  /** Shown, open or closed, and focusable, but takes no edits (see `HELD_CONTROL`). */
  held: boolean;
  invalid: boolean;
  /** A line sits beside the pair at rest (see `SHARED_VALUE`). */
  share: boolean;
  asyncState: AsyncState;
  /** The row's notices: focus there stays inside the open group. */
  boundary: RefObject<HTMLElement | null>;
  onOpen: () => void;
  /** `typed` is a branch edit; a remote pick is not. */
  onChange: (next: RepositoryPairDraft, typed: boolean) => void;
  onCommit: (explicit: boolean) => void;
  onCancel: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const groupRef = useRef<HTMLDivElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const restRef = useRef<HTMLButtonElement>(null);
  const selectOpen = useRef(false);
  const focusRest = useRef(false);
  // A press that moves focus out commits at once, but the editor keeps its
  // layout until the press ends: its caption collapsing under a pointer that
  // is still down would move the press's target, and the click would miss.
  const pressed = useRef(false);
  const releaseClose = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!editing) return;
    const down = () => {
      pressed.current = true;
    };
    const up = () => {
      pressed.current = false;
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    return () => {
      pressed.current = false;
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
    };
  }, [editing]);
  useEffect(() => () => releaseClose.current?.(), []);
  const remote = remotes.find((candidate) => candidate.id === value.remoteId);
  const branch = value.branch.trim() || (remote?.defaultBranch ?? "");
  const remoteName = remote?.name ?? "unavailable remote";
  useEffect(() => {
    if (editing || !focusRest.current) return;
    focusRest.current = false;
    restRef.current?.focus();
  }, [editing]);
  const open = () => {
    if (editing || held) return;
    onOpen();
    setEditing(true);
  };
  /** Enter commits and Escape cancels, both handing focus to the value; leaving commits. */
  const close = (how: "enter" | "escape" | "leave") => {
    if (how === "escape") onCancel();
    else onCommit(how === "enter");
    focusRest.current = how !== "leave";
    setEditing(false);
  };
  /** Commit now; collapse once the press that took focus away is released. */
  const commitOnRelease = () => {
    onCommit(false);
    const settle = () => {
      window.removeEventListener("pointerup", settle);
      window.removeEventListener("pointercancel", settle);
      releaseClose.current = null;
      // Focus came back into the editor while the press was held: stay open.
      if (!inside(document.activeElement)) setEditing(false);
    };
    releaseClose.current = () => {
      window.removeEventListener("pointerup", settle);
      window.removeEventListener("pointercancel", settle);
    };
    window.addEventListener("pointerup", settle);
    window.addEventListener("pointercancel", settle);
  };
  const inside = (node: EventTarget | null) =>
    node instanceof Node &&
    (groupRef.current?.contains(node) === true ||
      popupRef.current?.contains(node) === true ||
      boundary.current?.contains(node) === true);
  /** Focus left the group, its popup and the notices. */
  const leave = () => {
    if (held) return;
    if (pressed.current) commitOnRelease();
    else close("leave");
  };
  // Leaving the notices is leaving the group.
  useEffect(() => {
    const notices = boundary.current;
    if (!editing || !notices) return;
    const left = (event: FocusEvent) => {
      if (!selectOpen.current && !inside(event.relatedTarget)) leave();
    };
    notices.addEventListener("focusout", left);
    return () => {
      notices.removeEventListener("focusout", left);
    };
  });

  // Open or closed follows editing alone; a missing branch only marks the value.
  if (!editing) {
    return (
      <PickerButton
        ref={restRef}
        disabled={disabled}
        aria-disabled={held || undefined}
        aria-invalid={invalid || undefined}
        aria-label={`Base branch: ${remoteName}/${branch}`}
        title={`${remoteName}/${branch}`}
        data-testid="task-setup-base-branch"
        data-async={asyncState}
        className={cn(
          PICKER_EDGE_END,
          "font-mono text-13",
          WRAPPED_VALUE,
          share && SHARED_VALUE,
          held && HELD_CONTROL,
        )}
        onClick={open}
      >
        <span className={WRAPPED_TEXT}>
          {remote ? remote.name : <span className="text-t3">unavailable</span>}/{branch}
        </span>
        <PickerPencil />
      </PickerButton>
    );
  }
  return (
    <div className="flex min-w-0 max-w-full flex-col items-end gap-1">
      <div
        ref={groupRef}
        data-testid="task-setup-base-pair"
        className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5"
        onFocus={open}
        onBlur={(event) => {
          if (selectOpen.current || inside(event.relatedTarget)) return;
          leave();
        }}
        onKeyDown={(event) => {
          // The popup is portaled: its keys bubble here through React but
          // belong to the popup.
          if (!(event.target instanceof Node) || !groupRef.current?.contains(event.target)) return;
          if (event.key === "Escape") {
            event.preventDefault();
            close("escape");
          } else if (
            event.key === "Enter" &&
            event.target instanceof HTMLInputElement &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            if (!held) close("enter");
          }
        }}
      >
        <Select
          value={value.remoteId}
          disabled={disabled}
          readOnly={held}
          onOpenChange={(next) => {
            selectOpen.current = next;
          }}
          onValueChange={(next) => {
            if (typeof next !== "string" || next === value.remoteId) return;
            const picked = remotes.find((candidate) => candidate.id === next);
            if (picked) onChange({ remoteId: picked.id, branch: picked.defaultBranch }, false);
          }}
        >
          <SelectTrigger
            variant="picker"
            aria-label="Remote"
            data-testid="task-setup-base-remote"
            data-async={asyncState}
            aria-disabled={held || undefined}
            className={cn("font-mono text-13", held && HELD_CONTROL)}
          >
            <SelectValue className="min-w-0">
              {() =>
                remote ? (
                  <span className="min-w-0 truncate">{remote.name}</span>
                ) : (
                  <span className="text-t3">Remote unavailable</span>
                )
              }
            </SelectValue>
          </SelectTrigger>
          <SelectContent ref={popupRef} align="end">
            {remotes.map((candidate) => (
              <SelectItem key={candidate.id} value={candidate.id} className="font-mono text-13">
                {/* Remote names can share a long prefix: wrap, never clip. */}
                <span className="min-w-0 whitespace-normal wrap-anywhere">{candidate.name}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <input
          // A click on the value means "edit it"; the field takes focus as it opens.
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          type="text"
          spellCheck={false}
          autoComplete="off"
          aria-label="Base branch"
          aria-invalid={invalid}
          data-testid="task-setup-base-branch"
          disabled={disabled}
          readOnly={held}
          aria-disabled={held || undefined}
          data-async={asyncState}
          value={value.branch}
          placeholder={remote?.defaultBranch ?? "default"}
          onChange={(event) => {
            onChange({ remoteId: value.remoteId, branch: event.target.value }, true);
          }}
          className={cn(BRANCH_INPUT, invalid && BRANCH_INPUT_INVALID, held && HELD_CONTROL)}
        />
      </div>
      <span
        className="max-w-full text-right text-12 text-t3 wrap-anywhere"
        data-testid="task-setup-base-pair-caption"
      >
        Push and open PR against {remoteName}/{branch}.
      </span>
    </div>
  );
}

/**
 * Retry on a Base branch line: it reads again and never commits. Pressed, it
 * stays pending, with focus, until its read settles. A pointer press does not
 * take focus, so an open editor keeps it. Unmounted while it has focus (its
 * line went), it hands focus to the Base branch control.
 */
function BaseBranchRetry({
  pending,
  onRetry,
  handoff,
  testId,
}: {
  pending: boolean;
  onRetry: (button: HTMLElement) => Promise<void>;
  /** Where focus goes when the focused Retry unmounts. */
  handoff: () => HTMLElement | null;
  testId?: string;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const target = useRef(handoff);
  useLayoutEffect(() => {
    target.current = handoff;
  }, [handoff]);
  useLayoutEffect(() => {
    const node = button.current;
    return () => {
      // Focus moved elsewhere first stays where it is.
      if (node !== null && document.activeElement === node) target.current()?.focus();
    };
  }, []);
  return (
    <Button
      ref={button}
      size="xs"
      variant="outline"
      data-testid={testId}
      aria-disabled={pending || undefined}
      onMouseDown={(event) => {
        event.preventDefault();
      }}
      onClick={(event) => {
        if (!pending) void onRetry(event.currentTarget);
      }}
    >
      <PendingIcon pending={pending} icon={RotateCcw} className="size-3" />
      Retry
    </Button>
  );
}

/** The row's line for a branch check whose answer is no verdict. */
const BRANCH_NOT_CHECKED = "Branch not checked";

/** A pair as one comparable key. */
function pairKey(pair: RepositoryPair): string {
  return `${pair.remoteId}\n${pair.baseBranch}`;
}

/**
 * The `#` tree source and file-link destination the setup editors get, stable
 * while their serialized inputs are: a new object would re-run the editors'
 * link handling on every render.
 */
function useEditorFileSources(
  filesKey: string | null,
  linkWebUrl: string | null,
  linkRef: string | null,
  isCurrent: () => boolean,
): { repoFiles: RepositoryFileSource | null; fileLinks: RepositoryFileLinks } {
  const repoFiles = useMemo(
    () => (filesKey ? (JSON.parse(filesKey) as RepositoryFileSource) : null),
    [filesKey],
  );
  const fileLinks = useMemo<RepositoryFileLinks>(
    () =>
      linkWebUrl !== null && linkRef !== null
        ? { webUrl: linkWebUrl, ref: linkRef, isCurrent }
        : "inert",
    [linkWebUrl, linkRef, isCurrent],
  );
  return { repoFiles, fileLinks };
}

function SetupChildEffort({
  workflow,
  projectId,
  taskId,
  value,
  queue,
  disabled,
  guard,
  parentKind,
}: {
  workflow: ChildWorkflowOption;
  /** Absent keeps the goal contract on the server. */
  parentKind?: "collab";
  projectId: string;
  taskId: string;
  value: ValidationEffort | null;
  queue: AsyncWriteQueue;
  disabled: boolean;
  guard: () => void;
}) {
  const scope = { projectId, taskId };
  const utils = trpc.useUtils();
  const settings = useTaskSettingSources(projectId, taskId);
  const mutation = trpc.task.setGoalChildValidationEffort.useMutation({
    onSuccess: () => {
      void utils.task.taskMetaSlice.invalidate(scope, { refetchType: "none" });
    },
  });
  const effort = useAsyncControl({
    key: `child-effort:${workflow.id}`,
    value,
    queue,
    ...settings.meta(() => {
      const task = settings.readMeta();
      return task ? (task.goalChildValidationEffort?.[workflow.id] ?? null) : undefined;
    }),
    commit: async (next) => {
      guard();
      await mutation.mutateAsync({
        ...scope,
        workflowId: workflow.id,
        effort: next,
        ...(parentKind ? { parentKind } : {}),
      });
    },
  });
  return (
    <ChildWorkflowEffortControl
      workflowName={workflow.name}
      value={effort.value}
      onChange={(next) => void effort.set(next)}
      asyncState={effort.state}
      disabled={disabled}
    />
  );
}

const TYPE_LABELS: Record<TaskIdentityType, { label: string; aria: string }> = {
  code: { label: "Code", aria: "Code type" },
  answer: { label: "Other", aria: "Other type" },
  collab: { label: "Collab", aria: "Collab type" },
};

export function TaskSetupView({ projectId, taskId }: { projectId: string; taskId: string }) {
  return <TaskSetupFields key={taskId} projectId={projectId} taskId={taskId} />;
}

function TaskSetupFields({ projectId, taskId }: { projectId: string; taskId: string }) {
  const { projectPath } = useEntityUrls();
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const { accountSlug, projectSlug } = useRouteEntities();
  const utils = trpc.useUtils();

  // -- Data ------------------------------------------------------------------
  // Consolidated task-detail snapshot (replaces task.get + sidebarContext).
  const { data: snapshot } = useNormalizedTaskSnapshot({ projectId, taskId });
  const heavySlices = useTaskHeavySlices({
    projectId,
    taskId,
    snapshot,
    slices: TASK_SETUP_SLICES,
  });
  const sidebarData = heavySlices.data;
  const task = sidebarData?.task ?? null;
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  const codeDeliverableAvailable = showGitControls({
    deliveryCode: "required",
    repoUrl: project?.repoUrl ?? null,
  });
  // Readiness never changes the task's intent; it blocks Code work until the
  // project's connection is ready, with the problem copy as the reason.
  const codeBlockedReason = project
    ? codeDeliverableBlockedReason({ repoUrl: project.repoUrl, connection: project.connection })
    : null;
  const codeBlockedId = useId();
  const invalidateSnapshot = useCallback(
    () => utils.task.snapshot.invalidate({ projectId, taskId }),
    [utils, projectId, taskId],
  );

  // -- Runtime list ----------------------------------------------------------
  const { data: runtimeList } = trpc.runtime.listForProject.useQuery({ projectId });
  const selectableRuntimes: RuntimeRow[] = useMemo(() => runtimeList ?? [], [runtimeList]);
  const hasRuntimes = selectableRuntimes.length > 0;
  // A routed child waits in setup already pinned (a goal child to its goalie's
  // runtime): Start runs there, whatever the viewer's saved preference.
  const pinnedRuntimeId = task?.runtimeId ?? null;
  const pinnedRuntimeUnavailable =
    pinnedRuntimeId !== null &&
    runtimeList !== undefined &&
    !selectableRuntimes.some((runtime) => runtime.id === pinnedRuntimeId);
  // A goal child inherits its goalie's local branch, which first start resolves
  // through the goal; origin has no say in it.
  const goalChild = task?.goalTaskId != null;
  // A goal replacement starts from its source Result snapshot.
  const replacementStart = goalChild ? (sidebarData?.replacementStart ?? null) : null;

  // -- Edit state ------------------------------------------------------------
  const [editTitle, setEditTitle] = useState<string | null>(null);
  const [editBrief, setEditBrief] = useState<string | null>(null);
  const [editDesc, setEditDesc] = useState<string | null>(null);
  // The live documents. `editBrief`/`editDesc` run 200ms behind the caret, so
  // a save started by a click reads these instead.
  const briefEditorRef = useRef<MilkdownComposerHandle | null>(null);
  const contentEditorRef = useRef<MilkdownComposerHandle | null>(null);
  // The slice texts the editors show while no draft owns them. A new slice
  // reaches them one layout pass late: the change flush runs 200ms behind the
  // caret, so an editor can hold typing it has not reported yet, and that
  // typing becomes the draft before the new value would replace it.
  const [shownSlice, setShownSlice] = useState<{ brief: string; content: string } | null>(null);
  const sliceBrief = task?.brief;
  const sliceContent = task?.content;
  useLayoutEffect(() => {
    if (sliceBrief === undefined || sliceContent === undefined) return;
    if (shownSlice?.brief === sliceBrief && shownSlice.content === sliceContent) return;
    if (shownSlice) {
      if (editBrief === null && shownSlice.brief !== sliceBrief) {
        const typed = unreportedEdit(briefEditorRef.current, "brief", shownSlice.brief);
        if (typed !== null) setEditBrief(typed);
      }
      if (editDesc === null && shownSlice.content !== sliceContent) {
        const typed = unreportedEdit(contentEditorRef.current, "content", shownSlice.content);
        if (typed !== null) setEditDesc(typed);
      }
    }
    setShownSlice({ brief: sliceBrief, content: sliceContent });
  }, [sliceBrief, sliceContent, shownSlice, editBrief, editDesc]);
  const savedDocumentRefs = useRef(new Set<string>());
  const selectedDocumentRefsRef = useRef<string[]>([]);
  useEffect(() => {
    selectedDocumentRefsRef.current = [];
  }, [taskId]);
  const selectDocument = useCallback((ref: string) => {
    const current = selectedDocumentRefsRef.current;
    if (!current.includes(ref)) selectedDocumentRefsRef.current = [...current, ref];
  }, []);
  // A picked document whose last pill went stops riding along with saves; the
  // server then revokes it once the text no longer cites it.
  const dropRemovedDocumentRefs = useCallback((hrefs: string[]) => {
    for (const href of hrefs) savedDocumentRefs.current.delete(href);
    selectedDocumentRefsRef.current = selectedDocumentRefsRef.current.filter(
      (ref) => !hrefs.includes(ref),
    );
  }, []);

  // Uploads the brief/content editors created. One whose pill goes before any
  // save never appears in saved text, so every save reports them and the
  // server detaches the unreferenced ones.
  const uploadOwnership = useComposerUploadOwnership(`setup:${taskId}`);
  // Owned ids the last successful save sent without a pill.
  const sentUnreferencedUploadsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    sentUnreferencedUploadsRef.current = new Set();
  }, [taskId]);

  // -- Base branch override ---------------------------------------------------
  // Free-text override of the project's default branch, persisted via
  // `task.update`. Empty is always valid ("use project default"); a non-empty
  // value is checked against origin (debounced) so Go can be disabled upfront
  // instead of surfacing as an opaque failure once the task actually starts.
  const [editBaseBranch, setEditBaseBranch] = useState<BranchDraft | null>(null);
  const scope = { projectId, taskId };

  // -- Repository pair ---------------------------------------------------------
  // `task.repositorySetup` decides the mode. A project without remotes keeps
  // the scalar branch above; one with remotes reads and saves the task's
  // (remote, branch) pair against the card revision. Until the read confirms
  // which, the row is disabled and the editors offer no files and open no file
  // references.
  const repository = useTaskRepositorySetup({
    projectId,
    taskId,
    cardVersion: snapshot?.task.version,
  });
  const repositorySetup = repository.data;
  const repositoryMode: "unknown" | "legacy" | "converted" =
    repositorySetup === undefined
      ? "unknown"
      : !repositorySetup.legacy
        ? "converted"
        : repository.current
          ? "legacy"
          : "unknown";
  const converted = repositoryMode === "converted" ? (repositorySetup ?? null) : null;
  // With remotes, the task's own setup says whether Code has Git to work on;
  // the project summary decides only without remotes, and for the Type choices.
  const codeGitAvailable = repositoryMode === "converted" || codeDeliverableAvailable;
  // Until the setup proves a project without remotes, the Base branch row
  // shows: disabled, and with a failed read's Retry.
  const baseRowGitAvailable = repositoryMode !== "legacy" || codeDeliverableAvailable;
  const repositoryLayout = converted ? repositoryRowLayout(converted) : null;
  // A branch the user typed for this pair, kept for the goal provisioning
  // consent; see `goalBaseProvisionCandidate`.
  const [typedIntent, setTypedIntent] = useState<TypedBaseIntent | null>(null);
  // The live typed intent for async writes, which outlive their render.
  const typedIntentRef = useRef<TypedBaseIntent | null>(null);
  const intentIds = useRef(0);
  const setIntent = (next: TypedBaseIntent | null) => {
    typedIntentRef.current = next;
    setTypedIntent(next);
  };
  const [repositoryNotice, setRepositoryNotice] = useState<string | null>(null);
  // A pressed Retry: the setup's, or the branch check's for one pair with the
  // message its line had. Its line and button stay until the read settles.
  const [retrying, setRetrying] = useState<
    { kind: "setup" } | { kind: "check"; key: string; message: string } | null
  >(null);
  const retryingNow = useRef(false);
  const baseRowRef = useRef<HTMLDivElement>(null);
  const noticesRef = useRef<HTMLDivElement>(null);
  /** Base branch drafts that existed while the setup was held: none saves on its own. */
  const heldDrafts = useRef(new WeakSet<BranchDraft>());
  // The last own write that changed the pair: how many were acknowledged, the
  // pair it leaves saved, and whether a setup read has observed it since.
  const repositoryWrites = useRef<{
    acks: number;
    expected: RepositoryPair | null;
    /** The card revision the write was made against; a later read shows it. */
    seq: number;
    observed: boolean;
    draft?: BranchDraft;
  }>({ acks: 0, expected: null, seq: 0, observed: true });
  const pairEditOpened = useRef<BranchDraft | null>(null);
  const retiredDrafts = useRef(new WeakSet<BranchDraft>());
  /**
   * The pair saved as far as this view knows: its own write wins until a read
   * of a later card revision shows it, even if that read-back failed.
   */
  const acknowledgedPair = (setup: RepositorySetup) => {
    const writes = repositoryWrites.current;
    return writes.observed || setup.cardChangeSeq > writes.seq
      ? savedRepositoryPair(setup)
      : writes.expected;
  };
  // Only an acknowledged selection write here can move a draft or Go press
  // to another pair. A refreshed card from another tab cannot.
  const pairAfterWrites = (basis: RepositoryPair | null, acks: number) => {
    const writes = repositoryWrites.current;
    return writes.acks > acks ? writes.expected : basis;
  };
  // What the row renders of that write: its pair until a read observes it.
  const [unreadWrite, setUnreadWrite] = useState<{
    expected: RepositoryPair | null;
    seq: number;
  } | null>(null);
  const recordRepositoryWrite = (
    expected: RepositoryPair | null,
    seq: number,
    draft?: BranchDraft,
  ) => {
    const writes = repositoryWrites.current;
    repositoryWrites.current = { acks: writes.acks + 1, expected, seq, observed: false, draft };
    setUnreadWrite({ expected, seq });
  };
  const observeRepositoryWrite = async () => {
    const writes = repositoryWrites.current;
    try {
      await repository.fetchFresh();
      if (repositoryWrites.current === writes) {
        writes.observed = true;
        setUnreadWrite(null);
      }
    } catch {
      // The next write reads the setup again before it is sent.
    }
  };
  /** Every write on a pair starts from the setup as the server has it now. */
  const readRepositoryForWrite = async () => {
    try {
      return await repository.fetchFresh();
    } catch {
      throw new Error(REPOSITORY_UNVERIFIED);
    }
  };
  const settings = useTaskSettingSources(projectId, taskId);
  const branchMeta = settings.meta(() => {
    const meta = settings.readMeta();
    return meta ? (meta.baseBranch ?? "") : undefined;
  });
  const serverBranch = branchMeta.source.read() ?? task?.baseBranch ?? "";
  const serverType = task?.deliveryCode;
  const [observedType, setObservedType] = useState(serverType);
  const [clearedBranchRead, setClearedBranchRead] = useState<string | null>(null);
  const [latestTypeIntent, setLatestTypeIntent] = useState(0);
  const pendingAnswers = useRef(new Set<number>());
  const [observedBranchReset, setObservedBranchReset] = useState<{ through: number }>();
  // -- Brief/details toggle (only relevant when task has both) ---------------
  const [showBrief, setShowBrief] = useState(false);
  const [fieldsShown, setFieldsShown] = useState<SetupFieldsShown>({
    taskId,
    brief: false,
    content: false,
  });
  const nextFieldsShown = task ? nextSetupFieldsShown(fieldsShown, task) : fieldsShown;
  if (nextFieldsShown !== fieldsShown) setFieldsShown(nextFieldsShown);

  const [configGeneration] = useState(() => new SetupGeneration());
  const bumpGeneration = configGeneration.bump;
  const configQueue = useMemo(
    () => new AsyncWriteQueue({ onEnqueue: bumpGeneration }),
    [bumpGeneration],
  );
  const textWriter = useMemo(() => new SetupTextWriter(bumpGeneration), [bumpGeneration]);
  useEffect(() => registerSetupTextWriter(taskId, textWriter), [taskId, textWriter]);
  useEffect(() => registerSetupConfigQueue(taskId, configQueue), [taskId, configQueue]);
  // Branch and Type share a lane: a branch request already sent must
  // finish before the Answer write can clear that branch.
  const branchBaseline = useRef<{
    clearedThrough: number;
    acked?: BranchDraft & { draft?: BranchDraft };
    submitted?: BranchDraft;
    attempted?: BranchDraft;
    cancelConfirmation?: () => void;
  }>({ clearedThrough: -1 });
  const branchVersion = useRef(0);
  const [renderedBranchVersion, setRenderedBranchVersion] = useState(0);
  const publishBranchChange = () => {
    // Go must not flush a draft from a render preceding an asynchronous clear.
    branchVersion.current += 1;
    setRenderedBranchVersion(branchVersion.current);
    bumpGeneration();
  };
  const branchActive = useRef(false);
  useLayoutEffect(() => {
    const baseline = branchBaseline.current;
    branchActive.current = true;
    return () => {
      branchActive.current = false;
      baseline.cancelConfirmation?.();
    };
  }, []);
  const resetBranchBaseline = useCallback(
    (through: number) => {
      const baseline = branchBaseline.current;
      if (through < baseline.clearedThrough) return;
      baseline.clearedThrough = through;
      if (!baseline.acked || baseline.acked.typeIntent <= through) {
        baseline.cancelConfirmation?.();
        delete baseline.cancelConfirmation;
        baseline.acked = { value: "", typeIntent: through };
      }
      if (baseline.submitted && baseline.submitted.typeIntent <= through) delete baseline.submitted;
      if (!baseline.attempted || baseline.attempted.typeIntent <= through) {
        delete baseline.attempted;
        configQueue.clearFailure("base-branch");
      }
    },
    [configQueue],
  );
  const editGuard = () => {
    if (!readiness.canEditSettings) throw new Error("Task settings are not ready");
  };
  const invalidateMeta = () => {
    void utils.task.taskMetaSlice.invalidate(scope, { refetchType: "none" });
  };

  const noteTaskSeen = useNoteTaskSeen();
  const updateTask = trpc.task.update.useMutation({
    onSuccess: (updated) => {
      if (updated.seenSeq !== null) {
        noteTaskSeen(projectId, { id: updated.id, seenSeq: updated.seenSeq });
      }
      void invalidateSnapshot();
      void utils.document.listAttachable.invalidate();
      void utils.upload.list.invalidate(scope);
      void utils.wireframe.listUnattached.invalidate({ projectId });
    },
    onError: () => {
      void utils.taskSeen.list.invalidate({ projectId });
    },
  });
  const updateBaseBranchMut = trpc.task.update.useMutation({ onSuccess: invalidateMeta });
  const setWorkflowId = trpc.task.setWorkflowId.useMutation();
  const setTaskKind = trpc.task.setTaskKind.useMutation();
  const setApproval = trpc.task.setRequirePlanApproval.useMutation({ onSuccess: invalidateMeta });
  const setRunDevServer = trpc.task.setRunDevServer.useMutation({ onSuccess: invalidateMeta });
  const setValidationEffort = trpc.task.setValidationEffort.useMutation({
    onSuccess: invalidateMeta,
  });
  const workflowList = useMemo(() => sidebarData?.workflowList ?? [], [sidebarData]);
  // Kind, product and workflow move together: the Type and Workflow controls
  // both enqueue a complete target identity, and one `task.setTaskKind`
  // writes it. Read back from the meta slice alone, so the acknowledged
  // tuple always comes from one server revision.
  interface IdentityPredecessor {
    identity: RepositorySetup["identity"];
    localWrite: RepositorySetup["identity"] | null;
    pair: RepositoryPair | null | undefined;
    pairAcks: number;
  }
  interface IdentityChoice {
    predecessor?: IdentityPredecessor;
    workflowId: string | null;
    kind: TaskKind;
    deliveryCode: TaskDeliveryCode;
    intent: number;
    preview?: RepositoryPair;
    afterPendingAnswer?: boolean;
  }
  const identityEditable =
    task != null &&
    canEditTaskIdentity({
      kind: task.kind,
      phase: sidebarData?.taskState.phase ?? "closed",
      goalTaskId: task.goalTaskId,
      parentTaskId: task.parentTaskId,
      integrationOriginChannelKey: task.integrationOriginChannelKey,
    }) &&
    task.hasCodeTarget !== true;
  const projectCodeReady = codeDeliverableAvailable && codeBlockedReason === null;
  // With remotes and a confirmed setup, Code follows the task's selection,
  // never the project's scalar connection: existing Code its pin (Go gates
  // on it), Other the default remote the server would select.
  const repositoryCodeMode = repositoryMode === "converted" && repository.confirmed;
  const codeUnavailable =
    repositoryCodeMode && repositorySetup ? codeUnavailableReason(repositorySetup) : null;
  const codeReady = repositoryCodeMode ? codeUnavailable === null : projectCodeReady;
  const codeUnavailableId = useId();
  const identityWrite = useRef<RepositorySetup["identity"] | null>(null);
  const identityCtl = useAsyncControl<IdentityChoice>({
    key: "identity",
    value: {
      workflowId: task?.workflowId ?? null,
      kind: task?.kind ?? "regular",
      deliveryCode: task?.deliveryCode ?? "not_required",
      intent: 0,
    },
    queue: configQueue,
    equals: sameIdentity,
    ...settings.meta(() => {
      const meta = settings.readMeta();
      return meta
        ? {
            workflowId: meta.workflowId,
            kind: meta.kind,
            deliveryCode: meta.deliveryCode,
            intent: 0,
          }
        : undefined;
    }),
    commit: async ({ workflowId: id, kind, deliveryCode, intent, preview }): Promise<void> => {
      editGuard();
      if (!id) throw new Error("Pick a workflow");
      const current =
        identityWrite.current !== predecessor.localWrite && identityWrite.current
          ? identityWrite.current
          : predecessor.identity;
      if (identityEditable && (kind === "regular" || kind === "goal" || kind === "collab")) {
        const toCode = deliveryCode === "required" && current.deliveryCode !== "required";
        const deliverable = deliveryCode === "required" ? "code" : "answer";
        // A Type change moves the task's pair, so a project with remotes
        // writes it against the card revision; the mode is read first when
        // it is not known yet.
        const setup = repositoryMode === "legacy" ? null : await readRepositoryForWrite();
        if (setup && !setup.legacy) {
          if (!sameIdentity(current, setup.identity))
            throw new Error("Task type or workflow changed; reload and retry.");
          if (
            predecessor.pair === undefined ||
            !samePair(
              pairAfterWrites(predecessor.pair, predecessor.pairAcks),
              savedRepositoryPair(setup),
            )
          )
            throw new Error(REPOSITORY_CHANGED);
          if (toCode) {
            if (!preview) throw new Error(REPOSITORY_CHANGED);
            const unavailable = repositoryAccessProblem(setup, preview.remoteId);
            if (unavailable) throw new Error(repositoryAccessMessage(unavailable));
          }
          await setTaskKind.mutateAsync({
            ...(toCode ? preview : {}),
            ...scope,
            kind,
            workflowId: id,
            deliverable,
            expectedCardChangeSeq: setup.cardChangeSeq,
          });
          if (deliveryCode !== current.deliveryCode)
            recordRepositoryWrite(toCode ? (preview ?? null) : null, setup.cardChangeSeq);
          await observeRepositoryWrite();
        } else {
          if (toCode && !projectCodeReady)
            throw new Error(codeBlockedReason ?? "Code tasks need a repository");
          await setTaskKind.mutateAsync({ ...scope, kind, workflowId: id, deliverable });
        }
      } else {
        if (kind !== current.kind || deliveryCode !== current.deliveryCode)
          throw new Error("This task keeps its kind and type");
        await setWorkflowId.mutateAsync({ ...scope, workflowId: id });
      }
      identityWrite.current = { workflowId: id, kind, deliveryCode };
      if (deliveryCode === "not_required") {
        resetBranchBaseline(intent);
        publishBranchChange();
        setEditBaseBranch((draft) => (draft && draft.typeIntent > intent ? draft : null));
        setClearedBranchRead(serverBranch || null);
      }
      invalidateMeta();
      void invalidateSnapshot();
    },
  });
  const chooseIdentity = (next: Omit<IdentityChoice, "intent">) => {
    if (!readiness.canEditSettings) return;
    const intent = latestTypeIntent + 1;
    setLatestTypeIntent(intent);
    bumpGeneration();
    // A choice landing on Other clears the branch once it lands; branch drafts
    // typed before that must not be retired as unchanged meanwhile.
    if (next.deliveryCode === "not_required") pendingAnswers.current.add(intent);
    setIntent(null);
    // A follow-up workflow choice carries the same Code intent, including
    // the absence of a preview when the initial selection needed a refresh.
    let preview: RepositoryPair | undefined;
    if (next.deliveryCode === "required") {
      if (identityCtl.value.deliveryCode === "required") preview = identityCtl.value.preview;
      else if (converted && repository.confirmed)
        preview = defaultRepositoryPair(converted) ?? undefined;
    }
    const afterPendingAnswer = next.deliveryCode === "required" && pendingAnswers.current.size > 0;
    void identityCtl
      .set({ ...next, intent, preview, afterPendingAnswer, predecessor })
      .then(() => pendingAnswers.current.delete(intent));
  };

  if (observedType !== serverType) {
    setObservedType(serverType);
    if (observedType === "required" && serverType === "not_required") {
      // A snapshot can confirm Answer while a later Code choice is still
      // optimistic. Only drafts older than that Code choice are obsolete.
      const optimisticCode =
        identityCtl.value.deliveryCode === "required" && identityCtl.value.intent > 0;
      const through = optimisticCode ? identityCtl.value.intent - 1 : latestTypeIntent;
      if (editBaseBranch && editBaseBranch.typeIntent <= through) setEditBaseBranch(null);
      setObservedBranchReset({ through });
      setClearedBranchRead(serverBranch || null);
    }
  }
  useLayoutEffect(() => {
    if (observedBranchReset) resetBranchBaseline(observedBranchReset.through);
  }, [observedBranchReset, resetBranchBaseline]);
  if (clearedBranchRead !== null && serverBranch !== clearedBranchRead) setClearedBranchRead(null);
  const storedBaseBranch = clearedBranchRead === serverBranch ? "" : serverBranch;
  const baseBranchValue = editBaseBranch?.value ?? storedBaseBranch;
  const trimmedBaseBranch = baseBranchValue.trim();
  const [debouncedBaseBranch, setDebouncedBaseBranch] = useState(trimmedBaseBranch);
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedBaseBranch(trimmedBaseBranch);
    }, 400);
    return () => {
      clearTimeout(t);
    };
  }, [trimmedBaseBranch]);

  const validateCode = () => {
    editGuard();
    if (identityCtl.getAcknowledged().deliveryCode !== "required" || !codeGitAvailable)
      throw new Error("This setting needs a Code task");
  };
  const validateGoal = () => {
    editGuard();
    if (identityCtl.getAcknowledged().kind !== "goal")
      throw new Error("This setting needs a goal task");
  };
  const validateCollab = () => {
    editGuard();
    if (identityCtl.getAcknowledged().kind !== "collab")
      throw new Error("This setting needs a collab task");
  };
  const approvalCtl = useAsyncControl({
    key: "plan-approval",
    value: task?.requirePlanApproval ?? false,
    queue: configQueue,
    ...settings.meta(() => settings.readMeta()?.requirePlanApproval),
    commit: async (requirePlanApproval) => {
      editGuard();
      if (isManager) throw new Error("Manager tasks do not wait for plan approval");
      await setApproval.mutateAsync({ ...scope, requirePlanApproval });
    },
  });
  const devServerCtl = useAsyncControl({
    key: "dev-server",
    value: task?.runDevServer ?? false,
    queue: configQueue,
    ...settings.meta(() => settings.readMeta()?.runDevServer),
    commit: async (runDevServer) => {
      validateCode();
      await setRunDevServer.mutateAsync({ ...scope, runDevServer });
    },
  });
  const validationCtl = useAsyncControl<ValidationEffort>({
    key: "validation-effort",
    value: task?.validationEffort ?? "off",
    queue: configQueue,
    ...settings.meta(() => settings.readMeta()?.validationEffort),
    commit: async (effort) => {
      editGuard();
      const current = identityCtl.getAcknowledged();
      if (current.kind === "goal")
        throw new Error("Choose validation effort for each child workflow");
      if (effort !== "off" && current.workflowId) {
        const currentWorkflow = await utils.workflow.get.ensureData({
          projectId,
          id: current.workflowId,
        });
        if (!currentWorkflow?.workerRoles.some((role) => role.isValidator))
          throw new Error("This workflow has no validator");
      }
      await setValidationEffort.mutateAsync({ ...scope, effort });
    },
  });
  const showCodeSetup = identityCtl.value.deliveryCode === "required" && codeGitAvailable;
  const connectionBlocksStart =
    identityCtl.value.deliveryCode === "required" && codeBlockedReason !== null;

  // Only preview a pair captured by the Type choice. If setup needed a
  // refresh, neither the held default nor a later one represents the write.
  const identityPending = identityCtl.pending;
  const acknowledgedIdentity = identityCtl.getAcknowledged();
  // A queued Other can either clear the pin or leave it intact. Until the
  // following Code choice settles, neither pin nor default is a safe preview.
  const awaitingPair =
    identityCtl.value.afterPendingAnswer &&
    identityCtl.value.intent !== acknowledgedIdentity.intent;
  const enteringCode =
    identityPending &&
    identityCtl.value.deliveryCode === "required" &&
    acknowledgedIdentity.deliveryCode !== "required";
  const showBaseBranchRow =
    identityCtl.value.deliveryCode === "required" &&
    baseRowGitAvailable &&
    (repositoryMode === "legacy" ||
      (!awaitingPair && (!enteringCode || identityCtl.value.preview !== undefined)));
  // A write whose read-back failed still shows: the setup on screen is older.
  const savedPair = converted
    ? unreadWrite && converted.cardChangeSeq <= unreadWrite.seq
      ? unreadWrite.expected
      : savedRepositoryPair(converted)
    : null;
  // A draft carries the pin it began on. A hidden Type choice keeps its
  // predecessor through refinements. A visible confirmed pin can be chosen anew.
  const pendingChoice = identityCtl.value.predecessor;
  const branchDraft = editBaseBranch?.repository;
  const pinVisible =
    showBaseBranchRow &&
    !enteringCode &&
    !branchDraft &&
    repository.confirmed &&
    savedPair !== null;
  const predecessor: IdentityPredecessor =
    pendingChoice && !pinVisible
      ? pendingChoice
      : {
          identity: pendingChoice?.identity ?? acknowledgedIdentity,
          localWrite: pendingChoice ? pendingChoice.localWrite : identityWrite.current,
          pair: branchDraft ? branchDraft.basis : converted ? savedPair : undefined,
          pairAcks: branchDraft?.acks ?? repositoryWrites.current.acks,
        };
  const restingPair = enteringCode
    ? identityCtl.value.preview
    : converted
      ? (savedPair ?? defaultRepositoryPair(converted))
      : null;
  const shownPairDraft: RepositoryPairDraft | null = editBaseBranch?.repository
    ? { remoteId: editBaseBranch.repository.remoteId, branch: editBaseBranch.value }
    : restingPair
      ? { remoteId: restingPair.remoteId, branch: restingPair.baseBranch }
      : null;
  const fallback = editBaseBranch?.repository?.fallback;
  const shownPair =
    converted && shownPairDraft
      ? resolveRepositoryPair(converted, {
          ...shownPairDraft,
          branch: shownPairDraft.branch.trim() || (fallback ?? ""),
        })
      : null;
  const repositoryProblem =
    converted && shownPairDraft && !converted.local
      ? repositoryAccessProblem(converted, shownPairDraft.remoteId)
      : null;
  const shownPairKey = shownPair ? `${shownPair.remoteId}\n${shownPair.baseBranch}` : "";
  const [debouncedPairKey, setDebouncedPairKey] = useState(shownPairKey);
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedPairKey(shownPairKey);
    }, 400);
    return () => {
      clearTimeout(t);
    };
  }, [shownPairKey]);
  // The pair the branch check and the `#` tree read: settled, confirmed
  // against the card and the project's last repository signal, ready, and on
  // the forge (a goal child's base lives on the goal's runtime).
  const readablePair =
    converted &&
    shownPair &&
    showCodeSetup &&
    repository.confirmed &&
    !converted.local &&
    !identityPending &&
    repositoryProblem === null &&
    (!editBaseBranch?.repository || debouncedPairKey === shownPairKey)
      ? shownPair
      : null;
  const legacyCheck = repositoryMode === "legacy";
  // A typed intent written at exactly this setup revision reads, with the
  // branch, the policy a missing branch would get; every other read is
  // ordinary, a goal's grant included.
  const standaloneTask = !goalChild && task?.parentTaskId == null;
  const writtenIntent =
    converted && readablePair
      ? writtenTypedIntent({
          setup: converted,
          kind: identityCtl.value.kind,
          goalChild: !standaloneTask,
          intent: typedIntent,
          pair: readablePair,
        })
      : null;
  const rowPolicyRead = writtenIntent ? ("missing" as const) : undefined;
  const pairCheckQuery = trpc.project.checkBranchExists.useQuery(
    converted && readablePair
      ? repositoryCheckInput(projectId, taskId, converted, readablePair, rowPolicyRead)
      : { projectId, branch: debouncedBaseBranch },
    // A repo-less project has no origin to check against and the procedure
    // refuses with PRECONDITION_FAILED — don't ask.
    {
      enabled:
        readablePair !== null ||
        (legacyCheck && debouncedBaseBranch.length > 0 && showCodeSetup && !goalChild),
      ...(readablePair ? { retry: retryRepositoryRead } : {}),
    },
  );
  const { data: baseBranchCheck, error: baseBranchCheckError } = pairCheckQuery;
  // A stale card revision answers CONFLICT: the setup is read again, and the
  // check follows the new revision.
  const checkConflict =
    readablePair !== null && repositoryErrorCode(baseBranchCheckError) === "CONFLICT";
  const repositorySetupUtils = utils.task.repositorySetup;
  useEffect(() => {
    if (checkConflict) void repositorySetupUtils.invalidate({ projectId, taskId });
  }, [checkConflict, repositorySetupUtils, projectId, taskId]);
  // Access to the pair, adjudicated by the ledger from every branch check and
  // file tree the cache runs for it (see `repository-access-ledger`). While
  // it is denied, Go is held back and the row shows the refusal.
  const queryClient = useQueryClient();
  const readPairKey = readablePair ? pairKey(readablePair) : null;
  const checkInput =
    converted && readablePair
      ? repositoryCheckInput(projectId, taskId, converted, readablePair, rowPolicyRead)
      : null;
  const readAccessKey = readablePair ? repositoryAccessKey(projectId, taskId, readablePair) : null;
  const readAccess = useRepositoryAccess(readAccessKey);
  // What every scoped check of the pair says (row, Retry and Go alike).
  const pairVerdict = useRepositoryPairVerdict(readAccessKey);
  const accessDenied = readAccess.state === "denied";
  const accessDeniedMessage = accessDenied ? readAccess.message : null;
  // A check answer asked before the pair's latest refusal, or before the
  // latest repository signal, is no verdict: the row treats the branch as
  // not checked until it is read again.
  const checkFreshness = useRepositoryReadFreshness("checkBranchExists", checkInput);
  const checkFetching = pairCheckQuery.fetchStatus === "fetching";
  // The signed-commit policy is an answer for the pair, like the branch's data.
  const checkPolicy =
    readablePair !== null &&
    baseBranchCheckError != null &&
    repositoryErrorOutcome(baseBranchCheckError, readablePair.baseBranch) === "grant";
  const checkStale =
    readablePair !== null &&
    checkFreshness === "stale" &&
    (checkPolicy || (!baseBranchCheckError && baseBranchCheck !== undefined));
  // Access granted while the check's own answer is stale or an older refusal
  // shows the check is behind: it runs once more so the row and Go follow.
  // Once per pair until a check grants access, so a check and a tree that
  // disagree cannot keep asking each other again; Retry asks after that.
  const recheck =
    readAccess.state === "granted" &&
    !checkFetching &&
    (checkFreshness === "stale" || checkFreshness === "refused");
  const autoRechecked = useRef<string | null>(null);
  const checkUtils = utils.project.checkBranchExists;
  useEffect(() => {
    if (checkFreshness === "usable") autoRechecked.current = null;
  }, [checkFreshness, readPairKey]);
  useEffect(() => {
    if (!recheck || readPairKey === null || !checkInput) return;
    if (autoRechecked.current === readPairKey) return;
    autoRechecked.current = readPairKey;
    void freshRead(
      queryClient,
      repositoryReadQueryKey("project.checkBranchExists", checkInput),
      () => checkUtils.cancel(checkInput),
      () => checkUtils.fetch(checkInput, { staleTime: 0 }),
    ).catch(() => undefined);
    // The input is the pair's: `readPairKey` and the card revision name it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recheck, readPairKey, checkUtils]);
  // Only trust the result once the debounced value has caught up with the
  // current input — otherwise a stale "missing" from a prior keystroke would
  // flash while the user is still typing.
  //
  // A missing branch blocks start according to task kind.
  // `startTask` passes `provisionIfMissing: task.kind === "goal"` to
  // `ensureBaseBranchAvailable`, so a goal's base branch is CREATED on origin
  // off the project default when absent, and only a regular task hard-rejects.
  const baseBranchMissing =
    legacyCheck &&
    !goalChild &&
    trimmedBaseBranch.length > 0 &&
    trimmedBaseBranch === debouncedBaseBranch &&
    baseBranchCheck?.exists === false;

  const startCommand = useTaskCommand(projectId, taskId, "agent", `start:${taskId}`);
  const [preparingStart, setPreparingStart] = useState(false);
  const startTaskMutation = { isPending: preparingStart || startCommand.pending };

  // Archive opens the task the Tasks pane's × would: the closest one left in
  // the pane, else the project's manager view. The target is picked on the
  // press and followed once the server answers, so a failed archive stays here
  // for the retry. The task sits in the shared in-flight set until the
  // `task.list` refetch drops it, and neither entry point navigates to it.
  const archiveTarget = useTasksPaneArchiveTarget(projectId);
  const pendingArchives = usePendingArchives();
  const navigateTask = useTaskNavigate();
  const archiveHrefRef = useRef<string | null>(null);
  const archiveActionRef = useRef<AbandonActionIdentityAttempt | null>(null);
  const archiveTask = trpc.task.updateStatus.useMutation({
    onSuccess: async (_data, variables) => {
      archiveActionRef.current = null;
      const href =
        archiveHrefRef.current ??
        (accountSlug && projectSlug ? projectPath(accountSlug, projectSlug) : null);
      archiveHrefRef.current = null;
      if (href) navigateTask(href);
      await utils.task.list.invalidate();
      pendingArchives.settle(variables.id);
    },
    onError: async (e, variables) => {
      archiveHrefRef.current = null;
      pendingArchives.settle(variables.id);
      archiveActionRef.current = taskActionAttemptAfterFailure(
        archiveActionRef.current,
        e.data,
        e.shape,
      );
      if (archiveActionRef.current === null) await invalidateSnapshot();
      toast.error(e.message);
    },
  });

  const fieldHandle = (field: TaskSetupTextField): MilkdownComposerHandle | null =>
    field === "brief"
      ? briefEditorRef.current
      : field === "content"
        ? contentEditorRef.current
        : null;

  // Owned uploads against the live editors. `pending` means one lost its pill
  // since the last save said so, which owes the server a save.
  const setupUploadSnapshot = useCallback(() => {
    const owned = uploadOwnership?.owned() ?? [];
    const referenced = uploadIdsInMarkdown(
      briefEditorRef.current?.getMarkdown() ?? editBrief ?? task?.brief ?? "",
      contentEditorRef.current?.getMarkdown() ?? editDesc ?? task?.content ?? "",
    );
    const unreferenced = owned.filter((id) => !referenced.has(id));
    return {
      owned,
      unreferenced,
      pending: unreferenced.some((id) => !sentUnreferencedUploadsRef.current.has(id)),
    };
  }, [uploadOwnership, editBrief, editDesc, task?.brief, task?.content]);
  const markSetupUploadsSaved = useCallback(
    (snapshot: { owned: string[]; unreferenced: string[] }) => {
      const sent = sentUnreferencedUploadsRef.current;
      for (const id of snapshot.owned) {
        if (snapshot.unreferenced.includes(id)) sent.add(id);
        else sent.delete(id);
      }
    },
    [],
  );

  const updateTaskAsync = updateTask.mutateAsync;
  const titleWrite = useAsyncWrite({ key: "title", write: updateTaskAsync });
  const briefWrite = useAsyncWrite({ key: "brief", write: updateTaskAsync });
  const contentWrite = useAsyncWrite({ key: "content", write: updateTaskAsync });
  const textWrites = { title: titleWrite, brief: briefWrite, content: contentWrite };
  const writeText = (
    key: TaskSetupTextField | "flush",
    input: TaskSetupFieldUpdate,
    uploads: SetupUploadSnapshot,
  ) => {
    const saved = textWriter.submitSetupFieldWrite(key, input, async (request) => {
      await updateTaskAsync(request);
      markSetupUploadsSaved(uploads);
      for (const ref of request.documentRefs ?? []) savedDocumentRefs.current.add(ref);
    });
    const fields =
      key === "flush" ? SETUP_TEXT_FIELDS.filter((field) => input[field] !== undefined) : [key];
    if (!fields.length) fields.push("content");
    for (const [index, field] of fields.entries()) {
      void textWrites[field].track(index === 0 ? saved : saved.then(({ ok }) => ({ ok })));
    }
    return saved;
  };

  const saveField = (field: TaskSetupTextField, value: string) => {
    if (!task || (field === "title" ? !readiness.canEditTitle : !readiness.canEditSettings)) return;
    const uploads =
      field === "title" ? { owned: [], unreferenced: [], pending: false } : setupUploadSnapshot();
    const stored = textWriter.baseline(field, task[field]);
    const atStored = unchangedInEditor(fieldHandle(field), field, value, stored);
    const input = buildTaskSetupFieldUpdate({
      ...scope,
      field,
      value,
      currentValue: atStored ? value : stored,
      documentRefs: selectedDocumentRefsRef.current,
      uploadIds: uploads.owned,
      uploadsPending: uploads.pending,
    });
    if (input) return writeText(field, input, uploads);
    if (atStored) textWriter.clearFailureAtBaseline(field);
    return undefined;
  };

  const readAcknowledgedBranch = () => {
    const current = branchMeta.source.read() ?? serverBranch;
    const stored = clearedBranchRead === current ? "" : current;
    return branchBaseline.current.acked?.value ?? stored;
  };
  const unchangedBranch = (draft: BranchDraft) => {
    const baseline = branchBaseline.current;
    // An earlier Answer can clear the branch before a later Code draft saves.
    const answerMayClear = [...pendingAnswers.current].some(
      (intent) => intent > baseline.clearedThrough && intent < draft.typeIntent,
    );
    if (baseline.submitted || answerMayClear) return false;
    if (draft.repository) {
      const setup = repository.readCached() ?? repositorySetup;
      if (!setup || setup.legacy) return false;
      return samePair(
        resolveRepositoryPair(setup, {
          remoteId: draft.repository.remoteId,
          branch: draft.value.trim() || draft.repository.fallback,
        }),
        acknowledgedPair(setup),
      );
    }
    return draft.value.trim() === readAcknowledgedBranch();
  };
  const savedBranchDraft = () => {
    // An acknowledged mutation keeps its own draft visible through read-back.
    const writes = repositoryWrites.current;
    return branchBaseline.current.acked?.draft ?? (writes.observed ? null : writes.draft) ?? null;
  };
  const retireBranchDraft = (draft: BranchDraft) => {
    const saved = savedBranchDraft();
    if (draft === saved) return;
    retiredDrafts.current.add(draft);
    setEditBaseBranch((current) => (current === draft ? saved : current));
    publishBranchChange();
  };
  const dropRepositoryDraft = (draft: BranchDraft) => {
    retiredDrafts.current.add(draft);
    setEditBaseBranch((current) => (current === draft ? null : current));
    setIntent(null);
    setRepositoryNotice(REPOSITORY_CHANGED);
    publishBranchChange();
  };

  /**
   * One committed pair, written against the card revision the setup has now.
   * A saved pair other than the one the draft was edited against was changed
   * elsewhere: the draft is dropped unwritten. The acknowledged draft stays on
   * screen until a setup read observes it.
   */
  const writeRepositoryPair = async (
    submission: BranchSubmission,
    draft: NonNullable<BranchDraft["repository"]>,
  ) => {
    const baseline = branchBaseline.current;
    const setup = await readRepositoryForWrite();
    if (submission.typeIntent <= baseline.clearedThrough)
      throw new Error("The Type change discarded this base branch edit");
    validateCode();
    const saved = savedRepositoryPair(setup);
    if (setup.legacy || !samePair(saved, pairAfterWrites(draft.basis, draft.acks))) {
      if (branchActive.current) dropRepositoryDraft(submission.draft);
      throw new Error(REPOSITORY_CHANGED);
    }
    const pair = resolveRepositoryPair(setup, {
      remoteId: draft.remoteId,
      branch: submission.value || draft.fallback,
    });
    if (!pair) throw new Error(REPOSITORY_UNAVAILABLE);
    if (samePair(pair, saved)) {
      if (branchActive.current) retireBranchDraft(submission.draft);
      return;
    }
    let revision: number | null;
    try {
      ({ repositoryPairRevision: revision } = await updateBaseBranchMut.mutateAsync({
        ...scope,
        ...pair,
        expectedCardChangeSeq: setup.cardChangeSeq,
      }));
    } catch (error) {
      // The draft stays for the next commit or Go, against a fresh revision.
      if (error instanceof Error && repositoryErrorCode(error) === "CONFLICT")
        void repository.fetchFresh().catch(() => undefined);
      throw error;
    }
    recordRepositoryWrite(pair, setup.cardChangeSeq, submission.draft);
    await observeRepositoryWrite();
    // The revision certifies the intent this save was made under, only while
    // it is still live and names the pair written.
    const intent = typedIntentRef.current;
    if (
      revision !== null &&
      intent !== null &&
      intent.id === submission.draft.intentId &&
      samePair({ remoteId: intent.remoteId, baseBranch: intent.branch }, pair)
    )
      setIntent({ ...intent, writtenSeq: revision });
    if (!branchActive.current) return;
    retiredDrafts.current.add(submission.draft);
    setEditBaseBranch((current) => (current === submission.draft ? null : current));
    publishBranchChange();
  };

  const updateBaseBranch = updateBaseBranchMut.mutateAsync;
  const baseWrite = useAsyncWrite({
    key: "base-branch",
    queue: configQueue,
    write: async (submission: BranchSubmission) => {
      if (submission.draft.repository)
        return writeRepositoryPair(submission, submission.draft.repository);
      const baseline = branchBaseline.current;
      if (submission.value === readAcknowledgedBranch()) {
        if (branchActive.current) retireBranchDraft(submission.draft);
        return;
      }
      if (submission.typeIntent <= baseline.clearedThrough)
        throw new Error("The Type change discarded this base branch edit");
      validateCode();
      await updateBaseBranch({ ...scope, baseBranch: submission.value });
      // A concurrent snapshot can supersede the edit while the RPC is in flight.
      if (!branchActive.current || submission.typeIntent <= baseline.clearedThrough) return;
      baseline.acked = submission;
      baseline.cancelConfirmation?.();
      const confirmation = createAsyncConfirmation(branchMeta, () => {
        delete baseline.cancelConfirmation;
        delete baseline.acked;
        setClearedBranchRead(null);
        // Edits are immutable, so identity distinguishes keystrokes even
        // when their trimmed text or Type intent is unchanged.
        setEditBaseBranch((draft) => (draft === submission.draft ? null : draft));
        publishBranchChange();
      });
      baseline.cancelConfirmation = confirmation.stop;
      confirmation.start();
    },
  });
  const submitBase = baseWrite.submit;
  const saveBaseBranch = (
    draft: BranchDraft,
    retire: (draft: BranchDraft) => void,
    retry = false,
  ) => {
    if (!readiness.canEditSettings || !task || !showCodeSetup) return false;
    // A held setup writes nothing: the pair waits for a verified read.
    if (draft.repository && repository.isHeld()) {
      heldDrafts.current.add(draft);
      return false;
    }
    const baseline = branchBaseline.current;
    const submission = { value: draft.value.trim(), typeIntent: draft.typeIntent, draft };
    if (sameBranchDraft(baseline.submitted, submission)) return false;
    if (unchangedBranch(draft)) {
      configQueue.clearFailure("base-branch");
      retire(draft);
      return false;
    }
    if (!retry && sameBranchDraft(baseline.attempted, submission)) return false;
    baseline.attempted = submission;
    baseline.submitted = submission;
    void submitBase(submission).then(() => {
      if (baseline.submitted === submission) delete baseline.submitted;
    });
    return true;
  };
  // A draft typed while the setup was held saves only on Enter or Go. A new
  // edit replaces it with a draft that follows its layout's usual rules.
  useLayoutEffect(() => {
    if (pairHeld && editBaseBranch?.repository) heldDrafts.current.add(editBaseBranch);
  });
  useEffect(() => {
    // Recheck on metadata and readiness changes as well as on keystrokes;
    // the submission baseline keeps repeated commits from issuing the write.
    // Several remotes commit on Enter, on leaving the group, or at Go.
    if (
      editBaseBranch === null ||
      debouncedBaseBranch !== trimmedBaseBranch ||
      repositoryLayout === "multi"
    )
      return;
    if (editBaseBranch.repository) {
      if (repository.isHeld()) heldDrafts.current.add(editBaseBranch);
      if (heldDrafts.current.has(editBaseBranch)) return;
    }
    saveBaseBranch(editBaseBranch, (draft) => {
      queueMicrotask(() => {
        if (branchActive.current) retireBranchDraft(draft);
      });
    });
  });

  /** A pair edit: a typed branch, or a remote pick that takes its default. */
  const changeRepositoryDraft = (next: RepositoryPairDraft, typed: boolean) => {
    if (!converted) return;
    setRepositoryNotice(null);
    const current = editBaseBranch?.repository;
    if (next.branch.trim() !== editBaseBranch?.value.trim() || next.remoteId !== current?.remoteId)
      delete branchBaseline.current.attempted;
    bumpGeneration();
    const remote = repositoryRemote(converted, next.remoteId);
    const branch = next.branch.trim();
    // A typed branch other than the default and the saved pair is a new
    // intent; anything else, the saved value retyped included, ends it.
    const saved = acknowledgedPair(converted);
    const intent: TypedBaseIntent | null =
      typed &&
      remote &&
      branch &&
      branch !== remote.defaultBranch &&
      !samePair(saved, { remoteId: remote.id, baseBranch: branch })
        ? {
            id: ++intentIds.current,
            remoteId: remote.id,
            branch,
            sourceDefault: remote.defaultBranch,
            writtenSeq: null,
          }
        : null;
    setIntent(intent);
    const draft: BranchDraft = {
      value: next.branch,
      typeIntent: latestTypeIntent,
      ...(intent ? { intentId: intent.id } : {}),
      repository: {
        remoteId: next.remoteId,
        fallback: remote?.defaultBranch ?? "",
        basis: current ? current.basis : acknowledgedPair(converted),
        acks: current ? current.acks : repositoryWrites.current.acks,
      },
    };
    // Keep the text editable but freeze the default shown for a blank field.
    if (
      saved?.remoteId === next.remoteId &&
      saved.baseBranch === next.branch &&
      unchangedBranch(draft)
    ) {
      configQueue.clearFailure("base-branch");
      setEditBaseBranch(savedBranchDraft());
    } else {
      setEditBaseBranch(draft);
    }
  };
  const openRepositoryEdit = () => {
    pairEditOpened.current = editBaseBranch;
    setRepositoryNotice(null);
  };
  /** One remote, Enter: a draft held back during recovery saves now. */
  const commitSingleEdit = () => {
    const draft = editBaseBranch;
    pairEditOpened.current = null;
    if (!draft?.repository || !heldDrafts.current.has(draft)) return;
    heldDrafts.current.delete(draft);
    saveBaseBranch(draft, retireBranchDraft, true);
  };
  /**
   * One remote, Escape: a field opened on a draft held back during recovery
   * drops it, unwritten; otherwise it restores the value it opened with.
   */
  const cancelSingleEdit = (openedWith: string) => {
    const opened = pairEditOpened.current;
    pairEditOpened.current = null;
    if (opened && heldDrafts.current.has(opened)) {
      setIntent(null);
      bumpGeneration();
      setEditBaseBranch(savedBranchDraft());
      publishBranchChange();
      return;
    }
    // Restoring is not typing: it records no intent and ends a live one.
    if (shownPairDraft)
      changeRepositoryDraft({ remoteId: shownPairDraft.remoteId, branch: openedWith }, false);
  };
  /**
   * Several remotes, Enter (`explicit`) or leaving the group: the draft saves,
   * unless it was held back during recovery and the group was only left.
   */
  const commitRepositoryEdit = (explicit: boolean) => {
    pairEditOpened.current = null;
    const draft = editBaseBranch;
    if (!draft?.repository) return;
    if (heldDrafts.current.has(draft)) {
      if (!explicit) return;
      heldDrafts.current.delete(draft);
    }
    saveBaseBranch(draft, retireBranchDraft, true);
  };
  /**
   * Escape: the pair the editor opened with, unless that draft is settled or
   * was held back during recovery, which Escape discards for the saved pair.
   */
  const cancelRepositoryEdit = () => {
    const opened = pairEditOpened.current;
    pairEditOpened.current = null;
    setIntent(null);
    bumpGeneration();
    const reopened =
      opened && !retiredDrafts.current.has(opened) && !heldDrafts.current.has(opened);
    setEditBaseBranch(reopened ? opened : savedBranchDraft());
    publishBranchChange();
  };

  const flushEdits = () => {
    if (!readiness.canEditSettings || !task) return false;
    const baseFlushed =
      editBaseBranch !== null && saveBaseBranch(editBaseBranch, retireBranchDraft, true);
    const stored = (field: TaskSetupTextField) => textWriter.baseline(field, task[field]);
    const dirty: Partial<Record<TaskSetupTextField, string>> = {};
    const liveBrief = briefEditorRef.current?.getMarkdown();
    const brief = liveBrief === undefined ? editBrief : normalizeBriefMarkdown(liveBrief);
    const content = contentEditorRef.current?.getMarkdown() ?? editDesc;
    if (editTitle !== null && editTitle !== stored("title")) dirty.title = editTitle;
    if (
      brief !== null &&
      !unchangedInEditor(briefEditorRef.current, "brief", brief, stored("brief"))
    )
      dirty.brief = brief;
    if (
      content !== null &&
      !unchangedInEditor(contentEditorRef.current, "content", content, stored("content"))
    )
      dirty.content = content;
    const documentRefs = selectedDocumentRefsRef.current;
    const uploads = setupUploadSnapshot();
    if (uploads.pending && dirty.brief === undefined && dirty.content === undefined)
      dirty.content = content ?? stored("content");
    if (
      Object.keys(dirty).length === 0 &&
      documentRefs.every((ref) => savedDocumentRefs.current.has(ref))
    )
      return baseFlushed;
    void writeText(
      "flush",
      {
        ...scope,
        ...dirty,
        documentRefs: documentRefs.length > 0 ? documentRefs : undefined,
        uploadIds: uploads.owned.length > 0 ? uploads.owned : undefined,
      },
      uploads,
    );
    return true;
  };

  // -- Prefs from workflow coordinator config --------------------------------
  const workflowId = identityCtl.value.workflowId;
  const workflowQuery = trpc.workflow.get.useQuery(
    { projectId, id: workflowId ?? "" },
    { enabled: !!workflowId },
  );
  const taskWorkflow = workflowQuery.data?.id === workflowId ? workflowQuery.data : undefined;
  const { data: savedRuntimePref, isError: savedRuntimePrefFailed } = trpc.runtimePref.get.useQuery(
    { projectId },
  );
  const setRuntimePref = trpc.runtimePref.set.useMutation();
  const runtimePrefWrite = useAsyncWrite({
    key: projectId,
    write: (runtimeId: string) => setRuntimePref.mutateAsync({ projectId, runtimeId }),
  });
  const [prefState, setPrefState] = useState<{
    workflowId: string | null;
    prefs: AgentPrefs;
  } | null>(null);
  const [runtimeDraft, setRuntimeDraft] = useState<string | null>(null);
  const prefsReady = prefState?.workflowId === workflowId;
  const seeded = resolveSetupAgentPrefs({
    // A goal or collab child's coordinator pin lives on the exact child meta slice.
    workflowSettled:
      (!workflowId || taskWorkflow !== undefined) &&
      ((!task?.goalTaskId && !task?.parentTaskId) || task.workflowId === workflowId),
    savedRuntimePref,
    savedRuntimePrefFailed,
    coordinator:
      workflowId === task?.workflowId
        ? (sidebarData?.goalChildCoordinatorConfig ?? taskWorkflow?.coordinatorAgent)
        : taskWorkflow?.coordinatorAgent,
  });
  if (!prefsReady && seeded) {
    setPrefState({ workflowId, prefs: { ...seeded, runtimeId: runtimeDraft ?? seeded.runtimeId } });
  } else if (!prefsReady && prefState) {
    setPrefState(null);
  }
  const prefs = prefsReady
    ? prefState.prefs
    : {
        ...defaultAgentPrefs,
        runtimeId:
          runtimeDraft ?? prefState?.prefs.runtimeId ?? savedRuntimePref?.runtimeId ?? null,
      };
  const setPrefs = (next: SetStateAction<AgentPrefs>) => {
    bumpGeneration();
    setPrefState((current) => {
      if (!current || current.workflowId !== workflowId) return current;
      return { ...current, prefs: typeof next === "function" ? next(current.prefs) : next };
    });
  };
  const effectiveRuntimeId =
    pinnedRuntimeId ?? prefs.runtimeId ?? selectableRuntimes[0]?.id ?? null;
  const workerCtl = useTaskWorkerOverrides({
    ...scope,
    value: task?.workerAgentOverrides,
    queue: configQueue,
  });
  const workerOverrides = workerCtl.value;
  const hasValidator = taskWorkflow?.workerRoles.some((role) => role.isValidator) ?? false;

  const workerRoles = useMemo(() => taskWorkflow?.workerRoles ?? [], [taskWorkflow]);
  const selectedRuntime = useMemo(
    () => selectableRuntimes.find((r) => r.id === effectiveRuntimeId),
    [selectableRuntimes, effectiveRuntimeId],
  );
  const selectedRuntimeLive = selectedRuntime?.socketConnected === true;
  const preparingToolchains = useToolchainsPreparing(selectedRuntimeLive ? selectedRuntime : null);
  // An asleep runtime takes placements: the task waits durably for its start
  // and runs once the runtime is back (an idle one is woken for it, a queued one
  // starts when its host has capacity).
  const selectedRuntimeIdle = !selectedRuntimeLive && selectedRuntime?.status === "idle";
  const selectedRuntimeQueued = !selectedRuntimeLive && selectedRuntime?.status === "queued";
  const selectedRuntimePlaceable =
    selectedRuntimeLive || selectedRuntimeIdle || selectedRuntimeQueued;
  // Scope the map to the current workflow's worker roles so stale entries from
  // a previously-selected workflow don't inflate the count or get persisted.
  const scopedOverrides = useMemo(() => {
    const ids = new Set(workerRoles.map((r) => r.id));
    return Object.fromEntries(Object.entries(workerOverrides).filter(([id]) => ids.has(id)));
  }, [workerOverrides, workerRoles]);

  const effectiveKind = identityCtl.value.kind;
  const isGoal = effectiveKind === "goal";
  // A goal provisions its missing base branch server-side, so only a regular
  // task's missing branch is an error that should hold Go back.
  const baseValidation = baseBranchValidation({
    branch: trimmedBaseBranch,
    checkedBranch: debouncedBaseBranch,
    exists: legacyCheck ? baseBranchCheck?.exists : undefined,
    error: legacyCheck ? baseBranchCheckError : null,
    allowMissing: isGoal,
  });
  const baseBranchError = goalChild ? null : baseValidation.message;
  const baseBranchBlocksStart =
    legacyCheck && showCodeSetup && !goalChild && baseValidation.blocking;
  // With remotes, the pair's verdict decides: a signing veto, or a missing
  // branch without a matching grant, holds Go back, for goals too (creation
  // waits for explicit consent). An unavailable or not ready remote blocks
  // without a check.
  const pairGranted = converted !== null && grantMatches(converted, readablePair);
  const signingVeto = readablePair !== null && pairVerdict.signing === "veto";
  const verdictMessage =
    converted && readablePair
      ? signingVeto
        ? signedCommitsBaseMessage(readablePair.baseBranch)
        : pairVerdict.exists === false
          ? pairGranted
            ? grantLineMessage(converted)
            : missingBranchMessage(converted, readablePair)
          : null
      : null;
  const verdictBlocks =
    signingVeto ||
    (pairVerdict.exists === false && !pairGranted) ||
    (readablePair !== null && pairVerdict.failureBlocks);
  // The latest check's recoverable failure follows the verdict's message.
  const attemptFailure = readablePair !== null ? pairVerdict.failure : null;
  const showRepositoryRow = showCodeSetup && repositoryLayout !== "none";
  // A stale check says nothing; once nothing is reading it, the row says so
  // and offers Retry.
  const checkNotChecked =
    checkStale &&
    !checkFetching &&
    !accessDenied &&
    pairVerdict.exists === null &&
    !signingVeto &&
    attemptFailure === null;
  const verdictLine =
    verdictMessage !== null && attemptFailure !== null
      ? `${verdictMessage} ${attemptFailure}`
      : (verdictMessage ?? attemptFailure);
  const repositoryMessage =
    converted && showRepositoryRow
      ? repositoryProblem
        ? repositoryAccessMessage(repositoryProblem)
        : // A denial is newer than any check answer that still shows.
          (accessDeniedMessage ??
          verdictLine ??
          repositoryNotice ??
          (checkNotChecked ? BRANCH_NOT_CHECKED : null))
      : null;
  // Retry reads the branch check again: after a failed check, a refusal, a
  // signing veto (as a Recheck), or a check that is no verdict (an outdated
  // answer included). A stale card revision reads the setup again on its own.
  const offerCheckRetry =
    converted !== null &&
    showRepositoryRow &&
    repositoryProblem === null &&
    checkInput !== null &&
    (attemptFailure !== null || signingVeto || accessDenied || checkNotChecked);
  // A pressed Retry keeps its line, with the message it had, until its read
  // settles.
  // A pressed check Retry belongs to the pair on screen: it keeps its line
  // through a signal, while the setup is read again and no pair is readable.
  const retryPairKey = shownPair ? pairKey(shownPair) : null;
  const heldCheckRetry =
    retrying?.kind === "check" && retrying.key === retryPairKey ? retrying : null;
  const checkLine = heldCheckRetry?.message ?? repositoryMessage;
  // The missing-branch and grant lines name a branch. Beside the field (from
  // `sm`) they keep one line, a long name truncated on screen and whole in
  // the text and its title; under it on a phone they wrap, breaking a long
  // name within the column.
  const branchLine =
    checkLine !== null &&
    checkLine === verdictMessage &&
    !signingVeto &&
    pairVerdict.exists === false;
  const checkLineRetry = heldCheckRetry !== null || offerCheckRetry;
  const setupLine = repository.failed || retrying?.kind === "setup";
  // A pressed check Retry keeps its line under the setup's until its read
  // settles.
  const checkLineShown =
    converted !== null && (!setupLine || heldCheckRetry !== null) && checkLine !== null;
  // From `sm` a line beside the field shares the row with it (see
  // `SHARED_VALUE`); a check line under the setup's wraps under the field.
  const lineBeside = converted !== null && (setupLine || checkLineShown);
  const soleCheckLine = checkLineShown && !setupLine;
  // The name a branch line truncates beside the field: the missing target,
  // or the source the grant creates it from.
  const branchLineName = !branchLine
    ? null
    : pairGranted
      ? (converted.baseProvision?.sourceRef ?? null)
      : (readablePair?.baseBranch ?? null);
  /** The Base branch control a focused Retry hands focus to as its line goes. */
  const baseBranchControl = useCallback(
    () =>
      baseRowRef.current?.querySelector<HTMLElement>('[data-testid="task-setup-base-branch"]') ??
      null,
    [],
  );
  const retrySetup = async () => {
    if (retryingNow.current) return;
    retryingNow.current = true;
    setRetrying({ kind: "setup" });
    try {
      await repository.retry();
    } finally {
      retryingNow.current = false;
      setRetrying(null);
    }
  };
  const retryCheck = async () => {
    if (retryingNow.current || !checkInput || retryPairKey === null || readPairKey === null) return;
    if (checkLine === null || !converted || !readablePair) return;
    // Only a newer clear lifts a signing veto: Retry rechecks the exact branch.
    const input = signingVeto
      ? repositoryCheckInput(projectId, taskId, converted, readablePair, "recheck")
      : checkInput;
    retryingNow.current = true;
    setRetrying({ kind: "check", key: retryPairKey, message: checkLine });
    try {
      // The line shows what the read answered once it settles: an answer
      // drops it, a failure or a refusal keeps it with its Retry.
      await freshRead(
        queryClient,
        repositoryReadQueryKey("project.checkBranchExists", input),
        () => checkUtils.cancel(input),
        () => checkUtils.fetch(input, { staleTime: 0 }),
      ).catch(() => undefined);
    } finally {
      retryingNow.current = false;
      setRetrying(null);
    }
  };
  const repositoryBlocksStart =
    converted !== null &&
    showRepositoryRow &&
    !converted.local &&
    (repositoryProblem !== null || verdictBlocks || accessDenied);
  const branchBlocksStart = converted ? repositoryBlocksStart : baseBranchBlocksStart;
  // Locked targets, a goal child's inherited base, a pin with no remote left,
  // and a Type change being written keep the pair as it is. A setup that is
  // unverified, read again by Retry, or read before the latest repository
  // signal holds it: shown, open or closed, with its draft and focus kept.
  const pairHeld = repository.held || retrying?.kind === "setup";
  const pairDisabled =
    !readiness.canEditSettings ||
    !converted ||
    converted.fixed ||
    converted.local ||
    identityPending ||
    repositoryLayout === "unavailable";
  // With remotes, Go follows the selected remote's readiness instead of the
  // project's scalar connection.
  const connectionHoldsStart = !converted && connectionBlocksStart;
  // A confirmed setup at another card revision than the one the intent's
  // save was acknowledged at ends the intent: the card changed since.
  const confirmedSeq = repository.current ? repository.data?.cardChangeSeq : undefined;
  useEffect(() => {
    const intent = typedIntentRef.current;
    if (confirmedSeq === undefined || intent?.writtenSeq == null) return;
    if (confirmedSeq !== intent.writtenSeq) setIntent(null);
  });
  const activeIntent =
    typedIntent &&
    shownPair &&
    typedIntent.remoteId === shownPair.remoteId &&
    typedIntent.branch === shownPair.baseBranch
      ? typedIntent
      : null;
  // A goal's typed branch the pair's checks report missing.
  const typedMissing =
    effectiveKind === "goal" &&
    standaloneTask &&
    activeIntent !== null &&
    readablePair !== null &&
    pairVerdict.exists === false;
  // Create consents for the written typed intent once its own Typed check
  // observed a missing branch with no signing policy; see
  // `goalBaseProvisionCandidate`. Consent is a settings write.
  const ledgerNow = repositoryAccessLedger(queryClient);
  const createCandidate =
    converted && checkInput && writtenIntent && !signingVeto && readiness.canEditSettings
      ? goalBaseProvisionCandidate({
          setup: converted,
          written: writtenIntent,
          confirmed: repository.confirmed,
          held: pairHeld,
          accessGranted: readAccess.state === "granted",
          typedRead: {
            usable: checkFreshness === "usable",
            superseded: ledgerNow.superseded("checkBranchExists", checkInput),
            evidence: ledgerNow.evidence("checkBranchExists", checkInput) ?? {},
          },
        })
      : null;
  const provisionGoalBase = trpc.task.update.useMutation();
  const [creatingBase, setCreatingBase] = useState(false);
  /**
   * Consent to create the typed missing branch, rechecked from current
   * evidence before sending: the setup unheld and still at the intent's
   * revision and pair, the remote ready with the same default, the Typed
   * check usable, not superseded and still missing.
   */
  const createBaseBranch = async () => {
    const intent = typedIntentRef.current;
    const setup = repository.readCached();
    if (
      !readiness.canEditSettings ||
      creatingBase ||
      intent === null ||
      setup === undefined ||
      repository.isHeld()
    )
      return;
    const pair = savedRepositoryPair(setup);
    const written = writtenTypedIntent({
      setup,
      kind: identityCtl.value.kind,
      goalChild: !standaloneTask,
      intent,
      pair,
    });
    if (written === null || pair === null || written.writtenSeq === null) return;
    const input = repositoryCheckInput(projectId, taskId, setup, pair, "missing");
    const ledger = repositoryAccessLedger(queryClient);
    const accessKey = repositoryAccessKey(projectId, taskId, pair);
    const candidate = goalBaseProvisionCandidate({
      setup,
      written,
      confirmed: !repository.cardAhead(setup.cardChangeSeq),
      held: false,
      accessGranted: ledger.pair(accessKey).state === "granted",
      typedRead: {
        usable: ledger.read("checkBranchExists", input) === "usable",
        superseded: ledger.superseded("checkBranchExists", input),
        evidence: ledger.evidence("checkBranchExists", input) ?? {},
      },
    });
    if (candidate === null || ledger.verdict(accessKey).signing === "veto") return;
    setCreatingBase(true);
    try {
      await provisionGoalBase.mutateAsync({
        projectId,
        taskId,
        expectedCardChangeSeq: written.writtenSeq,
        goalBaseProvision: {
          remoteId: written.remoteId,
          branch: written.branch,
          sourceRef: written.sourceDefault,
        },
      });
    } catch (error) {
      // A changed selection ends the intent: Create returns only after a new
      // typed write.
      if (error instanceof Error && repositoryErrorCode(error) === "CONFLICT") setIntent(null);
      toast.error(error instanceof Error ? error.message : REPOSITORY_UNVERIFIED);
    } finally {
      setCreatingBase(false);
      void utils.task.repositorySetup.invalidate({ projectId, taskId });
    }
  };
  // The setup editors search the readable pair's tree and open path-only file
  // references on the saved pair's remote, only while nothing about the pair
  // is pending. A project without remotes keeps the project repository; an
  // unknown mode offers neither.
  const repoFilesKey =
    converted && readablePair
      ? JSON.stringify({
          scope: repositoryReadScope(taskId, converted, readablePair),
          pair: readablePair,
        })
      : null;
  const savedAccess = useRepositoryAccess(
    converted && savedPair ? repositoryAccessKey(projectId, taskId, savedPair) : null,
  );
  const linkTarget =
    converted && showCodeSetup
      ? repositoryFileLinkTarget({
          setup: converted,
          pair: savedPair,
          confirmed:
            repository.confirmed &&
            !repository.fetching &&
            editBaseBranch === null &&
            !identityPending &&
            samePair(savedPair, savedRepositoryPair(converted)) &&
            savedPair !== null &&
            savedAccess.state === "granted",
        })
      : null;
  const { repoFiles, fileLinks } = useEditorFileSources(
    repoFilesKey,
    linkTarget?.webUrl ?? null,
    linkTarget?.ref ?? null,
    repository.fileLinkCurrent,
  );
  const displayedType = identityType(identityCtl.value);
  const answerOnly = identityCtl.value.deliveryCode === "not_required";
  // Type choices the project can satisfy (its workflows, a ready repository);
  // the current one always stays. A task that keeps its identity has none.
  const typeOptions = identityEditable
    ? offeredTypes({
        workflows: workflowList,
        codeReady,
        codeUnavailable: codeUnavailable !== null,
        current: displayedType,
      })
    : [];
  // A Manager task runs on the protected Manager workflow only, which general
  // workflow lists never carry: its picker is that one entry, for the
  // coordinator's agent.
  const isManager = task ? isManagerKind(task) : false;
  // A kind that supports validation (`taskSupportsValidation`): Code with a
  // ready repository, or Other/Collab work.
  const showValidationSetup =
    hasValidator &&
    (showCodeSetup || answerOnly) &&
    taskSupportsValidation({ kind: effectiveKind });
  // A direct-start task never submits a Plan: its passes are Result passes.
  // A Collab starts direct unless plan approval is on. A pending kind change
  // decides it before the task's start mode catches up.
  const startsDirect =
    effectiveKind === task?.kind ? task.startMode === "direct" : effectiveKind === "collab";
  const pickerWorkflowList: WorkflowOption[] = isManager
    ? taskWorkflow
      ? [{ id: taskWorkflow.id, name: taskWorkflow.name, isGoalWorkflow: false }]
      : []
    : workflowList
        // An identity-editable task lists every workflow whose landing
        // identity the project can satisfy; any other task keeps its kind.
        .filter(
          (workflow) =>
            workflow.id === identityCtl.value.workflowId ||
            (identityEditable
              ? workflowChoiceApplicable(workflow, displayedType, codeReady)
              : workflowIdentityKind(workflow) === effectiveKind),
        )
        .map((workflow) => ({
          id: workflow.id,
          name: workflow.name,
          isGoalWorkflow: workflow.isGoalWorkflow,
          isCollabWorkflow: workflow.isCollabWorkflow,
        }));
  const selectWorkflow = (id: string) => {
    const workflow = workflowList.find((candidate) => candidate.id === id);
    if (!workflow) return;
    if (!identityEditable) {
      chooseIdentity({
        workflowId: id,
        kind: effectiveKind,
        deliveryCode: identityCtl.value.deliveryCode,
      });
      return;
    }
    const type = identityForWorkflow(workflow, displayedType);
    chooseIdentity({
      workflowId: id,
      kind: workflowIdentityKind(workflow),
      deliveryCode: type === "code" ? "required" : "not_required",
    });
  };
  // A Type the current workflow cannot carry takes the Type's first workflow.
  const selectType = (type: TaskIdentityType) => {
    if (type === displayedType) return;
    // A disabled Code choice sends nothing.
    if (type === "code" && codeUnavailable !== null) return;
    const current = workflowList.find((w) => w.id === identityCtl.value.workflowId);
    const target =
      current && workflowMatchesType(type, current)
        ? current
        : firstWorkflowFor(type, workflowList);
    if (!target) return;
    chooseIdentity({
      workflowId: target.id,
      kind: workflowIdentityKind(target),
      deliveryCode: type === "code" ? "required" : "not_required",
    });
  };

  // -- Child-workflow allow-list (goal tasks) --------------------------------
  // On a goal task the SAME `workerAgentOverrides` map holds two key-namespaces:
  // the goal workflow's own validator (worker) overrides under plain ROLE-id keys
  // (from WorkflowSelect), and the goalie's allowed child workflows + per-role
  // config under COMPOSITE `"<workflowId>:<roleId>"` keys (from
  // ChildWorkflowsSelect). See `lib/child-workflow-keys` for the partition by key shape.
  const childWorkflowOverrides = useMemo(
    () => Object.fromEntries(Object.entries(workerOverrides).filter(([k]) => isChildConfigKey(k))),
    [workerOverrides],
  );
  // Full agent-config surface (coordinator + worker roles) of every non-goal
  // workflow — loaded lazily, goal tasks only.
  const { data: childWorkflowConfigs } = trpc.workflow.childConfigs.useQuery(
    { projectId },
    { enabled: isGoal },
  );
  const childWorkflowOptions = useMemo<ChildWorkflowOption[]>(
    () => childWorkflowConfigs ?? [],
    [childWorkflowConfigs],
  );
  // A collab edits one group per project: its own and each linked one.
  const isCollab = effectiveKind === "collab";
  const collabChildProjects = useCollabChildProjects(projectId, isCollab);

  // Coordinator config for the task's own workflow = the task's `prefs`
  // (unpersisted — flows to `startTask` at Go). Presented inside WorkflowSelect
  // rather than the standalone selectors row.
  const coordinatorConfig = useMemo<AgentConfig>(
    () => ({ type: prefs.adapterId, model: prefs.model, effort: prefs.effort }),
    [prefs.adapterId, prefs.model, prefs.effort],
  );
  const onCoordinatorConfigChange = (next: AgentConfig) => {
    setPrefs((p) => ({ ...p, adapterId: next.type, model: next.model, effort: next.effort }));
  };

  const persistWorkerOverrides = (next: Record<string, AgentConfig>, role: WorkerRoleEdit) => {
    if (!readiness.canEditSettings) return;
    workerCtl.set(
      scopedOverrides,
      next,
      () => {
        editGuard();
        if (identityCtl.getAcknowledged().workflowId !== workflowId)
          throw new Error("Choose a workflow before editing its workers");
      },
      role,
    );
  };
  const persistChildWorkflows = (next: Record<string, AgentConfig>, role?: WorkerRoleEdit) => {
    if (readiness.canEditSettings)
      workerCtl.set(childWorkflowOverrides, next, validateGoal, role, {
        kind: "goal",
        projectId,
        workflowIds: childWorkflowOptions.map((wf) => wf.id),
      });
  };
  const persistCollabChildWorkflows = (
    next: Record<string, AgentConfig>,
    role: WorkerRoleEdit | undefined,
    group: { projectId: string; workflowIds: readonly string[] },
  ) => {
    if (readiness.canEditSettings)
      workerCtl.set(childWorkflowOverrides, next, validateCollab, role, {
        kind: "collab",
        ...group,
      });
  };
  const uploadScope = useMemo(() => ({ type: "task" as const, taskId }), [taskId]);

  // Per-field insert refs
  const briefInsertRef = useRef<InsertRef | null>(null);
  const contentInsertRef = useRef<InsertRef | null>(null);

  const briefUploads = useProseUploads({
    projectId,
    uploadScope,
    insertRef: briefInsertRef,
    onUploaded: (ids) => {
      uploadOwnership?.add(ids);
    },
    // A hidden editor: the refs extend the draft, or the stored text while
    // no draft exists.
    onFallback: (markdown) => {
      setEditBrief((prev) => appendUploadRefs(prev ?? settings.readMeta()?.brief ?? "", markdown));
    },
  });
  const contentUploads = useProseUploads({
    projectId,
    uploadScope,
    insertRef: contentInsertRef,
    onUploaded: (ids) => {
      uploadOwnership?.add(ids);
    },
    onFallback: (markdown) => {
      setEditDesc((prev) => appendUploadRefs(prev ?? settings.readMeta()?.content ?? "", markdown));
    },
  });
  const uploadBriefFiles = briefUploads.onFiles;
  const uploadContentFiles = contentUploads.onFiles;
  const handleBriefFiles = useCallback(
    (files: File[]) => {
      if (!readiness.canEditSettings) return;
      return uploadBriefFiles(files);
    },
    [readiness.canEditSettings, uploadBriefFiles],
  );
  const handleContentFiles = useCallback(
    (files: File[]) => {
      if (!readiness.canEditSettings) return;
      return uploadContentFiles(files);
    },
    [readiness.canEditSettings, uploadContentFiles],
  );
  // Go flushes the editors; an upload in flight has not inserted its pill yet.
  const setupUploading = briefUploads.pending || contentUploads.pending;

  // Callback refs: the wrappers render after the loading returns below and
  // remount on the brief/details toggle.
  const { isDragging: isBriefDragging, dropRef: briefDropRef } = useFileDrop({
    onFiles: handleBriefFiles,
  });
  const { isDragging: isContentDragging, dropRef: contentDropRef } = useFileDrop({
    onFiles: handleContentFiles,
  });
  const chain = useRelatedTaskChain(projectId, task ?? { id: taskId, relatedTaskId: null });

  /**
   * Go's repository step for a Code task in a project with remotes, or one
   * whose mode is not known yet: the setup and then the branch check for the
   * exact saved pair, both read from the server now. A result is used only
   * while nothing it depends on moved: the configuration, the branch draft,
   * the project's repository signal, the task card the page shows, and the
   * setup's revision, pair and readiness.
   */
  const repositoryGate = async (attempt: StartAttempt): Promise<RepositoryGate> => {
    const witness = {
      generation: configGeneration.current(),
      branch: branchVersion.current,
      signal: repository.readSignal(),
    };
    const holds = () =>
      witness.generation === configGeneration.current() &&
      witness.branch === branchVersion.current &&
      witness.signal === repository.readSignal();
    let setup: RepositorySetup;
    try {
      setup = await repository.fetchFresh();
    } catch {
      if (!holds()) return "restart";
      toast.error(REPOSITORY_UNVERIFIED);
      return "stop";
    }
    if (!holds() || repository.cardAhead(setup.cardChangeSeq)) return "restart";
    if (setup.legacy) return "scalar";
    const expectedCardChangeSeq = setup.cardChangeSeq;
    const verified = {
      expectedCardChangeSeq,
      admit: () =>
        holds() &&
        !repository.cardAhead(expectedCardChangeSeq) &&
        repository.readCached()?.cardChangeSeq === expectedCardChangeSeq,
    };
    if (
      !sameIdentity(attempt.identity, setup.identity) ||
      !sameIdentity(identityCtl.getAcknowledged(), setup.identity)
    ) {
      toast.error("Task type or workflow changed; reload and retry.");
      return "stop";
    }
    if (
      attempt.pair === undefined ||
      !samePair(pairAfterWrites(attempt.pair, attempt.acks), savedRepositoryPair(setup))
    ) {
      toast.error(REPOSITORY_CHANGED);
      return "stop";
    }
    if (setup.local || setup.identity.deliveryCode !== "required") return verified;
    const layout = repositoryRowLayout(setup);
    if (layout === "none") return verified;
    if (layout === "unavailable") {
      toast.error(REPOSITORY_UNAVAILABLE);
      return "stop";
    }
    const pair = savedRepositoryPair(setup) ?? defaultRepositoryPair(setup);
    if (!pair) return verified;
    const problem = repositoryAccessProblem(setup, pair.remoteId);
    if (problem) {
      toast.error(repositoryAccessMessage(problem));
      return "stop";
    }
    // With a grant for the pair, Go's read also asks the policy the missing
    // branch would get: the Consented read.
    const granted = grantMatches(setup, pair);
    const input = repositoryCheckInput(
      projectId,
      taskId,
      setup,
      pair,
      granted ? "missing" : undefined,
    );
    let outcome: Awaited<ReturnType<typeof utils.project.checkBranchExists.fetch>> | Error;
    try {
      outcome = await freshRead(
        queryClient,
        repositoryReadQueryKey("project.checkBranchExists", input),
        () => utils.project.checkBranchExists.cancel(input),
        () => utils.project.checkBranchExists.fetch(input, { staleTime: 0 }),
      );
    } catch (error) {
      outcome = error instanceof Error ? error : new Error(REPOSITORY_UNVERIFIED);
    }
    const accessKey = repositoryAccessKey(projectId, taskId, pair);
    const unchanged = () => {
      const cached = repository.readCached();
      return (
        holds() &&
        // A card update delivered meanwhile can retarget the task before its
        // setup is read again.
        !repository.cardAhead(setup.cardChangeSeq) &&
        cached !== undefined &&
        cached.cardChangeSeq === setup.cardChangeSeq &&
        samePair(savedRepositoryPair(cached), savedRepositoryPair(setup)) &&
        repositoryRemote(cached, pair.remoteId)?.ready === true
      );
    };
    // Also checked right before the start is queued: a refusal arriving
    // after this verdict holds the start back.
    const ledger = repositoryAccessLedger(queryClient);
    const allowed = () => unchanged() && ledger.pair(accessKey).state !== "denied";
    // A branch answer counts only while the ledger does: asked after the
    // pair's latest refusal, whatever granted access since, and not answered
    // otherwise by a newer check of the pair.
    const answered = () =>
      ledger.read("checkBranchExists", input) === "usable" &&
      !ledger.superseded("checkBranchExists", input);
    /**
     * What the pair's verdict holds Go back with, if anything: a signing
     * veto, or a missing branch unless the setup grants its creation and Go's
     * own consented read answered.
     */
    const verdictStop = (ownAnswer: boolean): string | null => {
      const verdict = ledger.verdict(accessKey);
      if (verdict.signing === "veto") return signedCommitsBaseMessage(pair.baseBranch);
      if (verdict.exists === false && !(granted && ownAnswer))
        return missingBranchMessage(setup, pair);
      return null;
    };
    const stopWith = (message: string): RepositoryGate => {
      toast.error(message);
      return "stop";
    };
    const admitAnswer = {
      expectedCardChangeSeq,
      admit: () => allowed() && answered() && verdictStop(true) === null,
    };
    /**
     * An answer a newer refusal outdated says nothing: the check is read
     * again, once per Go press; an answer outdated again stops it.
     */
    const readAgain = (): RepositoryGate => {
      if (attempt.rereads > 0) {
        toast.error(REPOSITORY_UNVERIFIED);
        return "stop";
      }
      attempt.rereads += 1;
      return "restart";
    };
    if (!unchanged()) return "restart";
    const access = ledger.pair(accessKey);
    if (outcome instanceof Error) {
      const code = repositoryErrorCode(outcome);
      if (code === "CONFLICT") return "restart";
      if (code === "TIMEOUT") {
        // A timeout cannot lift a refusal or the pair's verdict; otherwise it
        // is advice, and the start checks again.
        if (access.state === "denied") return stopWith(access.message ?? REPOSITORY_UNVERIFIED);
        const stop = verdictStop(false);
        if (stop !== null) return stopWith(stop);
        return { expectedCardChangeSeq, admit: () => allowed() && verdictStop(false) === null };
      }
      // The signed-commit policy is the pair's answer: it blocks only while
      // it counts.
      if (repositoryErrorOutcome(outcome, pair.baseBranch) === "grant" && !answered())
        return readAgain();
      toast.error(
        code === "BAD_REQUEST" || code === "PRECONDITION_FAILED"
          ? outcome.message
          : REPOSITORY_UNVERIFIED,
      );
      return "stop";
    }
    if (!repositoryResponseMatches(outcome, pair)) return "restart";
    // A refusal arrived after Go asked, even one access has recovered from
    // since, or a newer check answered otherwise: the check is asked again.
    if (access.state === "denied" || !answered()) return readAgain();
    const stop = verdictStop(true);
    if (stop !== null) return stopWith(stop);
    return admitAnswer;
  };

  // Publish every committed render to the barrier. This also wakes waiters
  // when the workflow changes or is cancelled while its query is held.
  const currentStart = {
    workflowId,
    prefsReady,
    workflowFailed:
      workflowQuery.isError || (workflowId !== null && workflowQuery.isSuccess && !taskWorkflow),
    identityCtl,
    renderedBranchVersion,
    flushEdits,
    // A project without remotes keeps today's start, decided by the render.
    // Otherwise the task's setup decides, whatever the project summary says.
    repositoryGate: repositoryMode !== "legacy" ? repositoryGate : null,
    /** A held setup is read again before anything is flushed. */
    setupHeld: () => repositoryMode !== "legacy" && repository.isHeld(),
    verifySetup: repository.fetchFresh,
    /** Queue the start; false when the gate's verdict no longer holds. */
    enqueue: (gate: Exclude<RepositoryGate, "restart" | "stop">): boolean => {
      const action = renderedTaskAction(utils.task.actions.getData(scope), "start_task");
      if (
        !action ||
        !readiness.actionsConfirmed ||
        !readiness.canEditSettings ||
        !selectedRuntimePlaceable ||
        !selectedRuntime.availableAdapters.some(
          (adapter) =>
            adapter.id === prefs.adapterId &&
            adapter.models.some((model) => model.id === prefs.model),
        ) ||
        (gate === "scalar" && (baseBranchBlocksStart || connectionBlocksStart)) ||
        setupUploading
      ) {
        toast.error("Task cannot start with the current settings");
        return true;
      }
      if (typeof gate === "object" && !gate.admit()) return false;
      void startCommand.enqueue(
        "startTask",
        {
          ...scope,
          ...(typeof gate === "object"
            ? { expectedCardChangeSeq: gate.expectedCardChangeSeq }
            : {}),
          adapterType: prefs.adapterId,
          model: prefs.model,
          ...(prefs.effort ? { effort: prefs.effort } : {}),
          ...(effectiveRuntimeId ? { runtimeId: effectiveRuntimeId } : {}),
          action,
        },
        "Starting…",
      );
      return true;
    },
  };
  const lastWorkflow = useRef(workflowId);
  useLayoutEffect(() => {
    if (lastWorkflow.current === workflowId) return;
    lastWorkflow.current = workflowId;
    bumpGeneration();
  }, [workflowId, bumpGeneration]);
  const startBarrier = useRef<{
    current: typeof currentStart | null;
    wake?: () => void;
    preparing: boolean;
  }>({ current: null, preparing: false });
  useLayoutEffect(() => {
    startBarrier.current.current = currentStart;
    startBarrier.current.wake?.();
  });
  useLayoutEffect(() => {
    const barrier = startBarrier.current;
    return () => {
      barrier.current = null;
      barrier.wake?.();
    };
  }, []);
  const start = async () => {
    const barrier = startBarrier.current;
    if (barrier.preparing || startCommand.pending) return;
    barrier.preparing = true;
    setPreparingStart(true);
    const failureRevision = () => configQueue.failureRevision() + textWriter.failureRevision();
    const mounted = () => barrier.current !== null;
    const initialFailures = failureRevision();
    const attempt: StartAttempt = {
      identity: identityCtl.value,
      pair: predecessor.pair,
      acks: predecessor.pairAcks,
      rereads: 0,
    };
    try {
      for (;;) {
        const generation = configGeneration.current();
        await Promise.all([configQueue.settled(), textWriter.settled()]);
        // Each write owns its error feedback. A failure during this attempt
        // stops it; earlier refusals are handled by the current drafts below.
        if (!barrier.current || failureRevision() !== initialFailures) return;
        if (generation !== configGeneration.current()) continue;
        const current = barrier.current;
        if (current.workflowFailed && !current.prefsReady) {
          toast.error("Workflow configuration could not be loaded");
          return;
        }
        if (
          !current.prefsReady ||
          current.renderedBranchVersion !== branchVersion.current ||
          current.workflowId !== current.identityCtl.getAcknowledged().workflowId
        ) {
          await new Promise<void>((resolve) => {
            barrier.wake = resolve;
          });
          delete barrier.wake;
          continue;
        }
        if (current.setupHeld()) {
          // A draft held through a failed or outdated setup read is written
          // only after a read verifies the setup again.
          try {
            await current.verifySetup();
          } catch {
            if (!mounted()) return;
            toast.error(REPOSITORY_UNVERIFIED);
            return;
          }
          if (!mounted()) return;
          continue;
        }
        if (current.flushEdits() || generation !== configGeneration.current()) continue;
        const gate = current.repositoryGate ? await current.repositoryGate(attempt) : "scalar";
        // The gate awaited the server: the view may have unmounted meanwhile.
        if (gate === "stop" || !mounted()) return;
        if (gate === "restart" || generation !== configGeneration.current()) continue;
        // The editors stay editable while the gate waits: text typed
        // meanwhile is written and checked again before the start.
        if (barrier.current.flushEdits()) continue;
        if (!barrier.current.enqueue(gate)) continue;
        return;
      }
    } finally {
      barrier.preparing = false;
      if (barrier.current) setPreparingStart(false);
    }
  };

  if (
    heavySlices.error &&
    (heavySlices.slices.taskMeta === undefined || heavySlices.slices.projectSetup === undefined)
  ) {
    return (
      <div className="surface-page flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="flex flex-col items-center gap-3 text-center">
          <TaskNavigationComplete />
          <p className="text-sm text-danger">Task setup could not be loaded.</p>
          <Button size="sm" variant="outline" onClick={() => void heavySlices.refetch()}>
            <RotateCcw className="size-3.5" /> Retry
          </Button>
        </div>
      </div>
    );
  }
  if (
    snapshot &&
    (heavySlices.slices.taskMeta === undefined || heavySlices.slices.projectSetup === undefined)
  ) {
    return <TaskPageSkeleton variant="setup" />;
  }
  if (!task) return null;
  const shownBrief = shownSlice?.brief ?? task.brief;
  const shownContent = shownSlice?.content ?? task.content;
  // Until the first local edit, the slice owns the displayed value. The editor
  // can report it on mount in its own Markdown, e.g. with a trailing paragraph
  // added after a final list. Blur adopts the live text too: hiding a field
  // unmounts its editor and drops a pending change flush.
  const adoptBriefDraft = (markdown: string) => {
    if (
      editBrief === null &&
      unchangedInEditor(briefEditorRef.current, "brief", markdown, shownBrief)
    )
      return;
    setEditBrief(markdown);
  };
  const adoptContentDraft = (markdown: string) => {
    if (
      editDesc === null &&
      unchangedInEditor(contentEditorRef.current, "content", markdown, shownContent)
    )
      return;
    setEditDesc(markdown);
  };

  const editorRepository =
    repositoryMode === "legacy"
      ? { repoUrl: project?.repoUrl, defaultBranch: baseBranchValue || project?.defaultBranch }
      : { repoFiles, fileLinks };

  const hasBriefOnly = nextFieldsShown.brief && !nextFieldsShown.content;
  const hasBothBriefAndDetails = nextFieldsShown.brief && nextFieldsShown.content;
  // Two header modes. `task.createQuick` inserts `title: ""` and derives the
  // slug from the brief — a quick task has no authored title until the manager
  // runs `fill_task_details`. Until then the brief IS the whole task, so the
  // header drops the title field and the brief-derived slug rather than
  // presenting a paragraph of brief text as a heading.
  const briefMode = task.title.trim().length === 0;

  // Labels file Tasks pane rows, so regular and goal tasks carry one.
  const labelSelect =
    effectiveKind === "regular" || effectiveKind === "goal" ? (
      <TaskLabelSelect
        projectId={projectId}
        taskId={taskId}
        labelId={task.labelId}
        queue={configQueue}
        disabled={!readiness.canEditSettings}
      />
    ) : null;
  // Root first, above the line that names this task; that line closes the
  // tree with its own `└` (see `chainLeaf`).
  const chainLeafStyle =
    chain.length > 0
      ? { paddingLeft: `${treeLineIndentPx(chain.length).toFixed(0)}px` }
      : undefined;
  const chainLeaf =
    chain.length > 0 ? <TreeGlyph className="shrink-0 font-mono text-12 text-t3" /> : null;
  const validationCopy = effortOptions(startsDirect).find(
    (effort) => effort.value === validationCtl.value,
  )?.tooltip;

  return (
    // Same content surface as the task chat (`.surface-page`: full-bleed
    // `--content` paper, square corners, full height) — a task in setup is the
    // same kind of page, so it shouldn't sit bare on the shell background. The
    // right sidebar stays absent here on its own: `app-sidebar-right` reports
    // `isAvailable = false` while `status === "created"`. Keeps `overflow-auto`
    // — this view owns its scrolling, the chat view scrolls its transcript
    // instead.
    <div className="surface-page flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-auto">
      <TaskNavigationComplete />
      {/* Same column geometry as the chat transcript (chat-transcript.tsx):
          screen-centered, `w-full max-w-4xl`, 24px left / 48px right gutter, so
          switching between setup and chat on the same task doesn't reflow the
          content. A phone gets 16px each side instead: nothing hangs in this
          page's gutters, and the action row needs the width. */}
      <div className="flex flex-1 items-start">
        <div className="mx-auto flex w-full min-w-0 max-w-4xl flex-col py-8 pr-12 pl-6 max-sm:px-4">
          {/* Meta strip on every task: identity and label on the left, the
              view toggles and the task's origin on the right. The title gets a
              row of its own only when the task has one: a quick task's brief
              IS the whole task until the manager names it. */}
          <div className="flex flex-col gap-1">
            <RelatedChainLinks taskId={task.id} projectId={projectId} chain={chain} />
            <div
              data-testid="task-setup-meta"
              className="flex min-h-7 min-w-0 items-center justify-between gap-3"
              style={chainLeafStyle}
            >
              <div className="flex min-w-0 items-center gap-2">
                {chainLeaf}
                <span className="shrink-0 font-mono text-13 text-t3">#{String(task.number)}</span>
                {labelSelect}
              </div>
              <div className={cn("flex shrink-0 items-center gap-0.5", PICKER_EDGE_END)}>
                {hasBothBriefAndDetails && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          className="iconbtn size-7"
                          aria-label={showBrief ? "Show details" : "Show original brief"}
                          onClick={() => {
                            setShowBrief((v) => !v);
                          }}
                        />
                      }
                    >
                      {showBrief ? (
                        <FileText aria-hidden className="size-4" />
                      ) : (
                        <AlignLeft aria-hidden className="size-4" />
                      )}
                    </TooltipTrigger>
                    <TooltipContent side="bottom">
                      {showBrief ? "Show details" : "Show original brief"}
                    </TooltipContent>
                  </Tooltip>
                )}
                <TaskExternalConversationLink
                  projectId={projectId}
                  taskId={taskId}
                  integrationOriginChannelKey={task.integrationOriginChannelKey}
                />
              </div>
            </div>
          </div>
          {!briefMode && (
            <div className="mt-1.5">
              <SetupTitle
                readOnly={!readiness.canEditTitle}
                asyncState={titleWrite.state}
                value={editTitle ?? unescapeMarkdownText(task.title)}
                onChange={setEditTitle}
                onBlur={() => {
                  void saveField("title", editTitle ?? task.title);
                }}
              />
            </div>
          )}

          {/* Brief */}
          {(hasBriefOnly || (hasBothBriefAndDetails && showBrief)) && (
            <div
              ref={briefDropRef}
              className={cn("async-delegate relative", briefMode ? "mt-2.5" : "mt-4")}
              data-testid="task-setup-brief-drop"
              {...briefWrite.asyncProps}
            >
              <ProseInput
                variant="bare"
                projectId={projectId}
                taskId={taskId}
                {...editorRepository}
                uploads={briefUploads}
                onDocumentSelect={selectDocument}
                onRefsRemoved={dropRemovedDocumentRefs}
                insertRef={briefInsertRef}
                composerRef={briefEditorRef}
                disabled={!readiness.canEditSettings}
                ariaLabel="Brief"
                placeholder={EDITOR_PLACEHOLDER}
                editorClassName={EDITOR_SURFACE}
                value={editBrief ?? shownBrief}
                onChange={(v) => {
                  adoptBriefDraft(normalizeBriefMarkdown(v));
                }}
                onBlur={(markdown) => {
                  const next = normalizeBriefMarkdown(markdown);
                  adoptBriefDraft(next);
                  void saveField("brief", next);
                }}
                // Saves the field; starting the task stays on its own button.
                onSubmit={(markdown) => {
                  void saveField("brief", normalizeBriefMarkdown(markdown));
                }}
              />
              <FileDropOverlay isDragging={isBriefDragging} />
            </div>
          )}

          {/* Content */}
          {!hasBriefOnly && !(hasBothBriefAndDetails && showBrief) && (
            <div data-testid="task-setup-content" className={briefMode ? "mt-2.5" : "mt-4"}>
              <div
                ref={contentDropRef}
                className="async-delegate relative"
                data-testid="task-setup-content-drop"
                {...contentWrite.asyncProps}
              >
                <ProseInput
                  variant="bare"
                  projectId={projectId}
                  taskId={taskId}
                  {...editorRepository}
                  uploads={contentUploads}
                  onDocumentSelect={selectDocument}
                  onRefsRemoved={dropRemovedDocumentRefs}
                  insertRef={contentInsertRef}
                  composerRef={contentEditorRef}
                  disabled={!readiness.canEditSettings}
                  ariaLabel="Content"
                  placeholder={EDITOR_PLACEHOLDER}
                  editorClassName={EDITOR_SURFACE}
                  value={editDesc ?? shownContent}
                  onChange={adoptContentDraft}
                  onBlur={(markdown) => {
                    adoptContentDraft(markdown);
                    void saveField("content", markdown);
                  }}
                  // Saves the field; starting the task stays on its own button.
                  onSubmit={(markdown) => {
                    void saveField("content", markdown);
                  }}
                />
                <FileDropOverlay isDragging={isContentDragging} />
              </div>
            </div>
          )}

          {/* Behavior — WHAT the task does: the run policies. Only the
              switches and Validate explain themselves: a switch's meaning is not
              on the switch, while Type and the pickers name their own values. */}
          <div className="mt-9 flex flex-col">
            <div className="sect mb-1">Behavior</div>
            {typeOptions.length > 0 && (
              <SetupRow label="Type">
                <ToggleGroup
                  value={[displayedType]}
                  onValueChange={(values) => {
                    if (!readiness.canEditSettings) return;
                    const next = values[values.length - 1];
                    if (next === "code" || next === "answer" || next === "collab") selectType(next);
                  }}
                  {...identityCtl.asyncProps}
                  data-testid="task-setup-deliverable-toggle"
                >
                  {typeOptions.map((type) => (
                    <ToggleGroupItem
                      key={type}
                      value={type}
                      aria-label={TYPE_LABELS[type].aria}
                      disabled={
                        !readiness.canEditSettings ||
                        (type === "code" && codeUnavailable !== null && displayedType !== "code")
                      }
                      aria-describedby={
                        type !== "code"
                          ? undefined
                          : codeUnavailable !== null
                            ? codeUnavailableId
                            : !repositoryCodeMode && codeBlockedReason !== null
                              ? codeBlockedId
                              : undefined
                      }
                      data-testid={`task-setup-deliverable-${type}`}
                    >
                      {type === "code" ? (
                        <Code2 className="size-3.5" />
                      ) : type === "answer" ? (
                        <FileText className="size-3.5" />
                      ) : (
                        <MessageSquareText className="size-3.5" />
                      )}
                      {TYPE_LABELS[type].label}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              </SetupRow>
            )}
            {/* Why Other cannot become Code with remotes: the default remote
                is not ready. */}
            {codeUnavailable !== null &&
            displayedType !== "code" &&
            typeOptions.includes("code") ? (
              <p
                id={codeUnavailableId}
                className="-mt-1 mb-1 text-right text-12 text-t3 wrap-anywhere"
                data-testid="task-setup-code-unavailable"
              >
                {codeUnavailable}
              </p>
            ) : null}
            {/* Why a Code task on a repository whose connection is not ready
                cannot start; Go carries the same reason. */}
            {!repositoryCodeMode && displayedType === "code" && codeBlockedReason !== null ? (
              <span id={codeBlockedId} className="sr-only" data-testid="task-setup-code-blocked">
                {codeBlockedReason}
              </span>
            ) : null}
            {/* Manager and other direct-start tasks never plan for approval; a
                Collab's approval is what gives it a plan step. */}
            {!isManager && (!startsDirect || effectiveKind === "collab") && (
              <SetupRow
                htmlFor="setup-plan-approval"
                label="Require plan approval"
                description={
                  effectiveKind === "collab"
                    ? "The coordinator submits a plan for your approval before creating child tasks"
                    : "The coordinator waits for your approval before executing its plan"
                }
              >
                <Switch
                  disabled={!readiness.canEditSettings}
                  id="setup-plan-approval"
                  checked={approvalCtl.value}
                  {...approvalCtl.asyncProps}
                  onCheckedChange={(checked) => {
                    if (!readiness.canEditSettings) return;
                    void approvalCtl.set(checked);
                  }}
                />
              </SetupRow>
            )}
            {showValidationSetup && (
              <SetupRow label="Validate" stack="phone" description={validationCopy}>
                <ValidationEffortControl
                  resultOnly={startsDirect}
                  value={validationCtl.value}
                  asyncState={validationCtl.state}
                  disabled={!readiness.canEditSettings}
                  onChange={(effort) => {
                    if (!readiness.canEditSettings) return;
                    void validationCtl.set(effort);
                  }}
                />
              </SetupRow>
            )}
            {showCodeSetup && (
              <SetupRow
                htmlFor="setup-run-dev-server"
                label="Check in dev server"
                description="Launches the dev server once the task is ready for your review"
              >
                <Switch
                  disabled={!readiness.canEditSettings}
                  id="setup-run-dev-server"
                  checked={devServerCtl.value}
                  {...devServerCtl.asyncProps}
                  onCheckedChange={(checked) => {
                    if (!readiness.canEditSettings) return;
                    void devServerCtl.set(checked);
                  }}
                />
              </SetupRow>
            )}
          </div>

          {/* Execution — WHERE and HOW it runs. */}
          <div className="mt-7 flex flex-col">
            <div className="sect mb-1">Execution</div>
            {hasRuntimes && (
              <SetupRow label="Runtime" stack="never" compact>
                <RuntimeSelect
                  className={PICKER_EDGE_END}
                  connectedRuntimes={selectableRuntimes}
                  prefs={
                    pinnedRuntimeId === null ? prefs : { ...prefs, runtimeId: pinnedRuntimeId }
                  }
                  setPrefs={setPrefs}
                  disabled={!readiness.canEditSettings || pinnedRuntimeId !== null}
                  asyncState={runtimePrefWrite.state}
                  onRuntimeSelect={(runtimeId) => {
                    if (!readiness.canEditSettings) return;
                    bumpGeneration();
                    setRuntimeDraft(runtimeId);
                    void runtimePrefWrite.submit(runtimeId);
                  }}
                />
              </SetupRow>
            )}
            {pinnedRuntimeUnavailable && (
              <p
                className="text-right text-12 text-[var(--tone-error)]"
                data-testid="task-setup-pinned-runtime-unavailable"
              >
                {PINNED_RUNTIME_UNAVAILABLE}
              </p>
            )}
            {pickerWorkflowList.length > 0 && (
              <SetupRow label="Workflow" stack="never" compact>
                <WorkflowSelect
                  className={PICKER_EDGE_END}
                  disabled={!readiness.canEditSettings}
                  workflowList={pickerWorkflowList}
                  selectedWorkflowId={workflowId}
                  onSelectWorkflow={selectWorkflow}
                  asyncState={identityCtl.state}
                  overrideAsyncState={workerCtl.asyncProps["data-async"]}
                  roleState={workerCtl.stateForRole}
                  configurationReady={prefsReady}
                  coordinatorConfig={coordinatorConfig}
                  coordinatorRole={taskWorkflow?.coordinatorRole ?? null}
                  onCoordinatorConfigChange={onCoordinatorConfigChange}
                  workerRoles={workerRoles}
                  selectedRuntime={selectedRuntime}
                  overrides={scopedOverrides}
                  onOverridesChange={persistWorkerOverrides}
                />
              </SetupRow>
            )}
            {isGoal && childWorkflowOptions.length > 0 && (
              <SetupRow label="Subtasks" stack="never" compact>
                <ChildWorkflowsSelect
                  className={PICKER_EDGE_END}
                  disabled={!readiness.canEditSettings}
                  hideLabel
                  workflows={childWorkflowOptions}
                  selectedRuntime={selectedRuntime}
                  value={childWorkflowOverrides}
                  onChange={persistChildWorkflows}
                  asyncState={workerCtl.asyncProps["data-async"]}
                  roleState={workerCtl.stateForRole}
                  renderValidationEffort={(workflow) => (
                    <SetupChildEffort
                      workflow={workflow}
                      {...scope}
                      value={task.goalChildValidationEffort?.[workflow.id] ?? null}
                      queue={configQueue}
                      disabled={!readiness.canEditSettings}
                      guard={validateGoal}
                    />
                  )}
                />
              </SetupRow>
            )}
            {isCollab &&
              collabChildProjects.map((group) => (
                <CollabChildWorkflowGroup
                  key={group.projectId}
                  groupProjectId={group.projectId}
                  value={childWorkflowOverrides}
                  onChange={persistCollabChildWorkflows}
                  row={(content) => (
                    <SetupRow
                      label={group.slug ? `Subtasks · ${group.slug}` : "Subtasks"}
                      stack="never"
                      compact
                    >
                      {content}
                    </SetupRow>
                  )}
                  render={(control) => (
                    <ChildWorkflowsSelect
                      className={PICKER_EDGE_END}
                      disabled={!readiness.canEditSettings}
                      hideLabel
                      scopeLabel={group.slug}
                      triggerTestId={
                        group.slug
                          ? `task-setup-child-workflows-trigger-${group.slug}`
                          : "task-setup-child-workflows-trigger"
                      }
                      workflows={control.workflows}
                      selectedRuntime={selectedRuntime}
                      value={control.value}
                      onChange={control.onChange}
                      asyncState={workerCtl.asyncProps["data-async"]}
                      roleState={workerCtl.stateForRole}
                      renderValidationEffort={(workflow) =>
                        !workflow.isGoalWorkflow && workflow.hasValidator ? (
                          <SetupChildEffort
                            workflow={workflow}
                            {...scope}
                            parentKind="collab"
                            value={task.goalChildValidationEffort?.[workflow.id] ?? null}
                            queue={configQueue}
                            disabled={!readiness.canEditSettings}
                            guard={validateCollab}
                          />
                        ) : null
                      }
                    />
                  )}
                />
              ))}
            {/* Base branch is last: Runtime and Workflow are the choices you
                actually make, and the branch is the one you usually leave at
                its default. It also grows a second line when the branch is
                missing, so a row that can change height sits at the end. */}
            {showBaseBranchRow && repositoryLayout !== "none" && (
              <SetupRow label="Base branch" stack="never" compact>
                {/* From `sm`, the row's lines sit left of the field and keep
                    the row's height; one that does not fit wraps under it,
                    right-aligned. A phone stacks them under the field. */}
                <div
                  ref={baseRowRef}
                  className="flex min-w-0 max-w-full flex-col items-end gap-1 sm:flex-row-reverse sm:flex-wrap sm:items-center sm:justify-start sm:gap-x-3"
                  data-goal-base-intent={typedMissing ? "typed" : undefined}
                >
                  {/* Controlled: every keystroke lands in `editBaseBranch`, so
                      the existence check runs live and `flushEdits` sees a
                      branch typed just before Go blurs the field. */}
                  {converted &&
                  repositoryLayout === "multi" &&
                  !converted.local &&
                  shownPairDraft ? (
                    <RepositoryPairField
                      remotes={
                        fallback && !shownPairDraft.branch.trim()
                          ? converted.remotes.map((r) =>
                              r.id === shownPairDraft.remoteId
                                ? { ...r, defaultBranch: fallback }
                                : r,
                            )
                          : converted.remotes
                      }
                      value={shownPairDraft}
                      disabled={pairDisabled}
                      held={!pairDisabled && pairHeld}
                      invalid={verdictBlocks}
                      share={lineBeside}
                      asyncState={baseWrite.state}
                      boundary={noticesRef}
                      onOpen={openRepositoryEdit}
                      onChange={changeRepositoryDraft}
                      onCommit={commitRepositoryEdit}
                      onCancel={cancelRepositoryEdit}
                    />
                  ) : (
                    <BaseBranchField
                      value={
                        replacementStart?.branch ??
                        (converted
                          ? (shownPairDraft?.branch ?? converted.baseBranch ?? "")
                          : baseBranchValue)
                      }
                      defaultBranch={
                        converted
                          ? (fallback ??
                            (shownPairDraft &&
                              repositoryRemote(converted, shownPairDraft.remoteId)
                                ?.defaultBranch) ??
                            null)
                          : (project?.defaultBranch ?? null)
                      }
                      disabled={
                        repositoryMode === "legacy"
                          ? !readiness.canEditSettings || goalChild
                          : pairDisabled
                      }
                      invalid={converted ? verdictBlocks : baseBranchBlocksStart}
                      wrap={converted !== null}
                      share={lineBeside}
                      held={converted !== null && !pairDisabled && pairHeld}
                      asyncState={baseWrite.state}
                      {...(converted
                        ? {
                            pair: {
                              boundary: noticesRef,
                              onOpen: openRepositoryEdit,
                              onCommit: commitSingleEdit,
                              onCancel: cancelSingleEdit,
                            },
                          }
                        : {})}
                      onChange={(value) => {
                        if (converted) {
                          if (shownPairDraft)
                            changeRepositoryDraft(
                              { remoteId: shownPairDraft.remoteId, branch: value },
                              true,
                            );
                          return;
                        }
                        if (value.trim() !== editBaseBranch?.value.trim())
                          delete branchBaseline.current.attempted;
                        bumpGeneration();
                        const next = { value, typeIntent: latestTypeIntent };
                        if (unchangedBranch(next)) {
                          configQueue.clearFailure("base-branch");
                          setEditBaseBranch(savedBranchDraft());
                        } else {
                          setEditBaseBranch(next);
                        }
                      }}
                    />
                  )}
                  {goalChild && (
                    <span
                      className="text-right text-12 text-t3"
                      data-testid="task-setup-base-branch-source"
                    >
                      {replacementStart
                        ? `From the replaced child's Result at ${replacementStart.headSha.slice(0, 7)}`
                        : "From the goal"}
                    </span>
                  )}
                  {/* The pair stays on screen, read-only, until the setup is read
                      again. Both lines count as inside an open editor: focus
                      moving to their Retry neither closes nor commits it, and
                      a pointer Retry leaves focus where it is. */}
                  <div ref={noticesRef} className="contents">
                    {setupLine && (
                      <span
                        className="flex max-w-full min-w-0 flex-wrap items-center justify-end gap-x-2 text-right text-12 text-[var(--tone-error)] wrap-anywhere"
                        data-testid="task-setup-base-branch-unverified"
                      >
                        {REPOSITORY_UNVERIFIED}.
                        <BaseBranchRetry
                          pending={retrying?.kind === "setup"}
                          onRetry={retrySetup}
                          handoff={baseBranchControl}
                        />
                      </span>
                    )}
                    {checkLineShown && (
                      <span
                        className={cn(
                          "flex max-w-full min-w-0 flex-wrap items-center justify-end gap-x-2 text-right text-12 wrap-anywhere",
                          // Beside the field from `sm`: 2 to the value's 1 of
                          // the row, its text and action on one line. A
                          // branch line keeps one text line, its name
                          // truncated; any other wraps within its share.
                          soleCheckLine && "sm:max-w-max sm:flex-[2_1_0%] sm:flex-nowrap",
                          repositoryBlocksStart || repositoryNotice === checkLine
                            ? "text-[var(--tone-error)]"
                            : "text-t3",
                        )}
                      >
                        <span
                          data-testid="task-setup-base-branch-error"
                          className={cn(
                            soleCheckLine && "sm:max-w-max sm:min-w-0 sm:flex-[1_1_0%]",
                            branchLine && TRUNCATING_LINE,
                          )}
                          title={branchLine ? checkLine : undefined}
                        >
                          {branchLine ? (
                            <NamedText text={checkLine} name={branchLineName} />
                          ) : (
                            checkLine
                          )}
                        </span>
                        {createCandidate !== null && heldCheckRetry === null && (
                          // The source is a branch name of any length: the
                          // button keeps to the row, its label wrapping on a
                          // phone. Beside the field from `sm` it shares the
                          // line evenly with the text, never narrower than
                          // "Create from …", its source truncated.
                          <Button
                            size="xs"
                            variant="outline"
                            className="h-auto min-h-6 max-w-full min-w-0 shrink py-0.5 text-left whitespace-normal sm:h-6 sm:max-w-max sm:min-w-30 sm:flex-[1_1_0%] sm:py-0"
                            data-testid="task-setup-base-branch-create"
                            aria-disabled={creatingBase || undefined}
                            onMouseDown={(event) => {
                              event.preventDefault();
                            }}
                            onClick={() => {
                              if (!creatingBase) void createBaseBranch();
                            }}
                          >
                            <PendingIcon
                              pending={creatingBase}
                              icon={GitBranchPlus}
                              className="size-3"
                            />
                            <span
                              className={cn("min-w-0 wrap-anywhere", TRUNCATING_LINE)}
                              title={`Create from ${createCandidate.sourceDefault}`}
                            >
                              <NamedText
                                text={`Create from ${createCandidate.sourceDefault}`}
                                name={createCandidate.sourceDefault}
                              />
                            </span>
                          </Button>
                        )}
                        {checkLineRetry && (
                          <BaseBranchRetry
                            testId="task-setup-base-branch-retry"
                            pending={heldCheckRetry !== null}
                            onRetry={retryCheck}
                            handoff={baseBranchControl}
                          />
                        )}
                      </span>
                    )}
                  </div>
                  {/* A missing branch is an ERROR for a regular task and a plain
                      statement of fact for a goal, which provisions it. */}
                  {!converted && (baseBranchError !== null || baseBranchMissing) && (
                    <span
                      className={cn(
                        "max-w-full text-right text-12 wrap-anywhere",
                        baseBranchBlocksStart ? "text-[var(--tone-error)]" : "text-t3",
                      )}
                    >
                      {baseBranchError ??
                        `Will be created on origin from ${project?.defaultBranch ?? "the default branch"}.`}
                    </span>
                  )}
                </div>
              </SetupRow>
            )}
          </div>

          {/* No rule above the actions: this is a page, not a dialog, so there
              is no bottom edge for a footer hairline to sit against — the
              column's own section gap does the separating (DESIGN §7). */}
          <div className="mt-9 flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-3">
              {/* Archive sits on the CANCEL side — it abandons the task rather
                than advancing it, so it takes the left edge and the neutral
                secondary variant. Same `cancelled` status the right sidebar's
                Archive action writes; "done ≡ archived", there is no separate
                archive bucket. */}
              <Button
                variant="outline"
                data-testid="task-setup-archive"
                disabled={!readiness.actionsConfirmed || archiveTask.isPending}
                onClick={() => {
                  const action = renderedTaskAction(sidebarData?.taskState, "abandon");
                  if (!action) {
                    toast.error(
                      `Task can't be archived: ${missingTaskActionReason(sidebarData?.taskState, "abandon")}`,
                    );
                    return;
                  }
                  archiveActionRef.current = resolveAbandonActionIdentityAttempt(
                    archiveActionRef.current,
                    action,
                    () => crypto.randomUUID(),
                  );
                  if (!readiness.actionsConfirmed) return;
                  archiveHrefRef.current = archiveTarget(taskId);
                  pendingArchives.hold(taskId);
                  archiveTask.mutate({
                    projectId,
                    id: taskId,
                    ...archiveActionRef.current,
                  });
                }}
              >
                <PendingIcon pending={archiveTask.isPending} icon={Archive} className="size-3.5" />
                Archive
              </Button>
            </div>
            {preparingToolchains ? (
              <p className="ml-auto text-12 text-t3" role="status">
                Agents will start after the runtime finishes preparing toolchains.
              </p>
            ) : null}
            {/* Execution requires the selected runtime to be live or idle. */}
            <Tooltip disabled={selectedRuntimeLive}>
              <TooltipTrigger render={<div className="ml-auto flex items-center gap-3" />}>
                {/* Rightmost and iconed: it is the one action that commits the
                    page. `Play` is the start glyph — no concept in the icon map
                    claims it. */}
                <Button
                  data-testid="task-setup-primary"
                  disabled={
                    !readiness.actionsConfirmed ||
                    !readiness.canEditSettings ||
                    !selectedRuntimePlaceable ||
                    startTaskMutation.isPending ||
                    branchBlocksStart ||
                    connectionHoldsStart ||
                    setupUploading
                  }
                  title={
                    converted
                      ? repositoryBlocksStart
                        ? (repositoryMessage ?? undefined)
                        : undefined
                      : connectionBlocksStart
                        ? codeBlockedReason
                        : undefined
                  }
                  onClick={() => void start()}
                >
                  <PendingIcon
                    pending={startTaskMutation.isPending}
                    icon={Play}
                    className="size-3.5"
                  />
                  Go
                </Button>
              </TooltipTrigger>
              {!selectedRuntimeLive && (
                <TooltipContent side="top" className="max-w-56">
                  {pinnedRuntimeUnavailable
                    ? PINNED_RUNTIME_UNAVAILABLE
                    : selectedRuntimeQueued
                      ? "Runtime is queued. The task starts when capacity frees up."
                      : selectedRuntimeIdle
                        ? "Runtime is idle. The task starts when it wakes."
                        : "Runtime offline. Connect the selected runtime to run this task."}
                </TooltipContent>
              )}
            </Tooltip>
            <CommandRetryControl entries={startCommand.entries} discard={startCommand.discard} />
          </div>
        </div>
      </div>
    </div>
  );
}
