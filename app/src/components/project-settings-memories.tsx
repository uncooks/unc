"use client";

import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Trash2 } from "lucide-react";

import { errorText } from "@/lib/error-text";
import { MemoryChangelog } from "@/components/memory-changelog";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Braces, List, Network, Settings } from "lucide-react";
import { toast } from "sonner";
import { useProjectSetting } from "@/hooks/use-project-setting";
import { trpc } from "@/components/providers";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton, SkeletonStatus } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { MilkdownEditor, type MilkdownComposerHandle } from "@/components/milkdown-editor";
import { MemoryMindmap } from "@/components/memory-mindmap";
import { MemoryConceptGraph } from "@/components/memory-concept-graph";
import { MemoryCalibrationPanel } from "@/components/memory-calibration-panel";
import { senderPalette } from "@/components/agent-tag";
import {
  SettingsAddButton,
  SettingsField,
  SettingsFormActions,
  SettingsLoading,
  SettingsPagination,
  SettingsRow,
  SettingsSection,
  SettingsTable,
  rowActivation,
} from "@/components/ui/settings";
import { InlineEdit } from "@/components/ui/inline-edit";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useSettingsSubview } from "@/components/settings/settings-modal-shell";
import { useSettingsModalOptional } from "@/contexts/settings-modal";
import { TableCell, TableRow } from "@/components/ui/table";

/**
 * Mindmap node colors, keyed by kind — the app's agent palette,
 * the same eight hues the task chat cycles for agent avatars and sender dots.
 * A kind and an agent are both "one of a small set of named actors", so they
 * read as one color language instead of two competing ones.
 */
const MINDMAP_PALETTE = senderPalette;
const MINDMAP_FALLBACK_COLOR = "#7a8598"; // dusty slate

/** Rows per page. The list query is server-paged: a mature project runs to
 *  several hundred memories, which is well past what one table should ship. */
const MEMORY_PAGE_SIZE = 10;

const MEMORY_COLUMNS = [
  { key: "seq", label: "#", className: "w-16" },
  { key: "kind", label: "Kind" },
  // `w-full` + the cell's `max-w-0`: the description leaves the intrinsic
  // width calculation, so it takes whatever the fixed columns don't and
  // ellipses inside that instead of leaving the table short of the panel edge.
  { key: "description", label: "Description", className: "w-full" },
];

/** Approximate token count at ~4 characters per token, which is why the counter
 *  renders with a leading `~`. It only has to tell an author whether a memory is
 *  small or large, and a real BPE encoder costs megabytes of rank tables to ship
 *  for that. Runs long on code, which tokenizes denser than prose. */
function countTokens(text: string): string {
  if (!text) return "0";
  const t = Math.ceil(text.length / 4);
  if (t >= 1000) return `${(t / 1000).toFixed(1)}k`;
  return String(t);
}

const VIS_BIT_WORKER = 1;
const VIS_BIT_COORDINATOR = 2;
const VIS_BIT_MANAGER = 4;
const VIS_BIT_VALIDATOR = 8;

/** (worker, coordinator, validator) booleans → visibility bitmask for the API.
 *  Manager bit is always set (DB invariant). */
function boolsToVisibility(worker: boolean, coordinator: boolean, validator: boolean): number {
  let value = VIS_BIT_MANAGER;
  if (worker) value |= VIS_BIT_WORKER;
  if (coordinator) value |= VIS_BIT_COORDINATOR;
  if (validator) value |= VIS_BIT_VALIDATOR;
  return value;
}

/** Numeric DB form → audience booleans. Manager bit is always set. */
function numberToBools(value: number): {
  worker: boolean;
  coordinator: boolean;
  validator: boolean;
} {
  return {
    worker: (value & VIS_BIT_WORKER) !== 0,
    coordinator: (value & VIS_BIT_COORDINATOR) !== 0,
    validator: (value & VIS_BIT_VALIDATOR) !== 0,
  };
}

/**
 * The audience toggles as the right-side control of a `SettingsRow` — bare
 * switches, since the row already labels them "Visible to". Manager is always
 * on (a DB invariant) and shown disabled so the set reads complete.
 */
function VisibilitySwitches({
  idPrefix,
  workerChecked,
  coordinatorChecked,
  validatorChecked,
  onWorkerChange,
  onCoordinatorChange,
  onValidatorChange,
}: {
  idPrefix: string;
  workerChecked: boolean;
  coordinatorChecked: boolean;
  validatorChecked: boolean;
  onWorkerChange: (next: boolean) => void;
  onCoordinatorChange: (next: boolean) => void;
  onValidatorChange: (next: boolean) => void;
}) {
  return (
    <div className="flex flex-row flex-wrap items-center justify-end gap-x-4 gap-y-2">
      <div className="flex items-center gap-2">
        <Switch
          id={`${idPrefix}-vis-worker`}
          checked={workerChecked}
          onCheckedChange={onWorkerChange}
        />
        <FieldLabel htmlFor={`${idPrefix}-vis-worker`} className="font-normal">
          Worker
        </FieldLabel>
      </div>
      <div className="flex items-center gap-2">
        <Switch
          id={`${idPrefix}-vis-coordinator`}
          checked={coordinatorChecked}
          onCheckedChange={onCoordinatorChange}
        />
        <FieldLabel htmlFor={`${idPrefix}-vis-coordinator`} className="font-normal">
          Coordinator
        </FieldLabel>
      </div>
      <div className="flex items-center gap-2">
        <Switch
          id={`${idPrefix}-vis-validator`}
          checked={validatorChecked}
          onCheckedChange={onValidatorChange}
        />
        <FieldLabel htmlFor={`${idPrefix}-vis-validator`} className="font-normal">
          Validator
        </FieldLabel>
      </div>
      <div className="flex items-center gap-2 opacity-60">
        <Switch id={`${idPrefix}-vis-manager`} checked disabled />
        <FieldLabel htmlFor={`${idPrefix}-vis-manager`} className="font-normal">
          Manager (always)
        </FieldLabel>
      </div>
    </div>
  );
}

/**
 * Full-width Milkdown content field with a token counter, shared by the create
 * and edit subview forms. The editor is not a labelable control, so its label
 * is a plain heading rather than a bound `<label>`.
 */
function MemoryContentField({
  projectId,
  value,
  onChange,
  highlightText,
  composerRef,
}: {
  projectId: string;
  value: string;
  onChange: (next: string) => void;
  highlightText?: string;
  /** Live document access; `onChange` runs 200ms behind the caret. */
  composerRef: React.RefObject<MilkdownComposerHandle | null>;
}) {
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  return (
    <SettingsField
      label="Content"
      trailing={<span className="text-xs text-t3">~{countTokens(value)} tokens</span>}
      data-testid="settings-memory-content"
    >
      <MilkdownEditor
        editable
        projectId={projectId}
        repoUrl={project?.repoUrl}
        defaultBranch={project?.defaultBranch}
        value={value}
        onChange={onChange}
        highlightText={highlightText}
        composerRef={composerRef}
        className="min-h-[40vh] overflow-y-auto rounded-[var(--radius-8)] border border-[var(--line)] bg-[var(--content)] p-3 text-sm"
      />
    </SettingsField>
  );
}

/** The memory fields an edit form is opened with. Kind is passed separately
 *  (as a resolved name), so `kindId` is not part of this shape. */
interface MemoryEditTarget {
  id: string;
  description: string;
  content: string;
  readOnly: boolean;
  visibility: number;
}

/**
 * Create-memory form, self-contained so it owns its state while mounted as a
 * modal subview. Kind stays a native `<select>` — the e2e suite
 * drives it via `selectOption`.
 */
function MemoryCreateForm({
  projectId,
  onDone,
  onCancel,
}: {
  projectId: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const utils = trpc.useUtils();
  const { data: kinds } = trpc.memory.kinds.useQuery({ projectId });

  const [saved, setSaved] = useState<{ id: string; kindId: string }>();
  const [description, setDescription] = useState("");
  const [kindId, setKindId] = useState("");
  const [content, setContent] = useState("");
  const contentRef = useRef<MilkdownComposerHandle | null>(null);
  const latestContent = useRef(content);
  const [readOnly, setReadOnly] = useState(false);
  const [visWorker, setVisWorker] = useState(true);
  const [visCoordinator, setVisCoordinator] = useState(true);
  const [visValidator, setVisValidator] = useState(true);

  const submission = useEditorSubmission(`memory:${projectId}:new`);
  const submittedContent = useRef("");
  const pending = submission.asyncProps["data-async"] === "saving";
  async function finish(created: boolean): Promise<void> {
    await Promise.all([
      utils.memory.list.invalidate({ projectId }),
      utils.memory.graph.invalidate({ projectId }),
      ...(created ? [] : [utils.memory.descriptionsBySeqs.invalidate({ projectId })]),
    ]);
    if (created) toast.success("Memory created");
    if (
      submission.matches() &&
      (contentRef.current?.getMarkdown() ?? latestContent.current).trim() ===
        submittedContent.current
    )
      onDone();
  }

  const createMut = trpc.memory.create.useMutation({
    onSuccess: async (created) => {
      setSaved({ id: created.id, kindId: created.kindId });
      await finish(true);
    },
    onError: (e) => toast.error(e.message),
  });
  const updateMut = trpc.memory.update.useMutation({
    onSuccess: () => finish(false),
    onError: (e) => toast.error(e.message),
  });

  function submit(e: React.SyntheticEvent<HTMLFormElement>): void {
    e.preventDefault();
    if (pending) return;
    const desc = description.trim();
    const c = (contentRef.current?.getMarkdown() ?? latestContent.current).trim();
    if (!desc || !c) {
      toast.error("Description and content are required");
      return;
    }
    if (!saved && !kindId) {
      toast.error("Kind is required");
      return;
    }
    submittedContent.current = c;
    const fields = {
      projectId,
      description: desc,
      content: c,
      readOnly,
      visibility: boolsToVisibility(visWorker, visCoordinator, visValidator),
    };
    submission.submit(() =>
      saved
        ? updateMut.mutateAsync({ ...fields, id: saved.id })
        : createMut.mutateAsync({ ...fields, kindId }),
    );
  }

  return (
    <form
      onSubmit={submit}
      onInputCapture={submission.changed}
      onChangeCapture={submission.changed}
      className="settings-col flex flex-col"
      data-testid="settings-memory-dialog"
    >
      <SettingsRow label="Kind" htmlFor="mem-create-kind" description="Immutable after creation.">
        <select
          {...submission.asyncProps}
          id="mem-create-kind"
          data-testid="settings-memory-kind"
          className="field w-56"
          value={saved?.kindId ?? kindId}
          disabled={pending || saved != null}
          onChange={(e) => {
            setKindId(e.target.value);
          }}
        >
          <option value="">Select kind…</option>
          {(kinds ?? []).map((k) => (
            <option key={k.id} value={k.id}>
              {k.name}
            </option>
          ))}
        </select>
      </SettingsRow>
      <SettingsRow label="Description" htmlFor="mem-create-description">
        <InlineEdit
          id="mem-create-description"
          data-testid="settings-memory-description"
          value={description}
          onChange={setDescription}
          {...submission.asyncProps}
          placeholder="What this memory is"
          ariaLabel="Description"
        />
      </SettingsRow>
      <SettingsRow
        label="Inject into all agent prompts"
        htmlFor="mem-create-readonly"
        description="Prepends this memory to every agent's prompt."
      >
        <Switch
          {...submission.asyncProps}
          id="mem-create-readonly"
          checked={readOnly}
          onCheckedChange={(value) => {
            submission.changed();
            setReadOnly(value);
          }}
        />
      </SettingsRow>
      <SettingsRow label="Visible to" description="Manager always sees every memory.">
        <div className="rounded-md" {...submission.asyncProps}>
          <VisibilitySwitches
            idPrefix="mem-create"
            workerChecked={visWorker}
            coordinatorChecked={visCoordinator}
            validatorChecked={visValidator}
            onWorkerChange={(value) => {
              submission.changed();
              setVisWorker(value);
            }}
            onCoordinatorChange={(value) => {
              submission.changed();
              setVisCoordinator(value);
            }}
            onValidatorChange={(value) => {
              submission.changed();
              setVisValidator(value);
            }}
          />
        </div>
      </SettingsRow>
      <div className="rounded-md" {...submission.asyncProps}>
        <MemoryContentField
          projectId={projectId}
          value={content}
          onChange={(next) => {
            latestContent.current = next;
            setContent(next);
          }}
          composerRef={contentRef}
        />
      </div>
      <SettingsFormActions
        submitLabel={saved ? "Save" : "Create"}
        onCancel={onCancel}
        pending={pending}
        submitTestId="settings-memory-submit"
      />
    </form>
  );
}

/**
 * Edit-memory form, self-contained for the modal subview. Kind is immutable, so
 * it renders as a badge rather than a control. Delete is irreversible and lives
 * in the actions' left slot behind an `AlertDialog` confirm.
 */
function MemoryEditForm({
  projectId,
  memory,
  kindName,
  highlightText,
  onDone,
  onCancel,
}: {
  projectId: string;
  memory: MemoryEditTarget;
  kindName: string;
  highlightText?: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const utils = trpc.useUtils();
  const initialVis = numberToBools(memory.visibility);

  const [description, setDescription] = useState(memory.description);
  const [content, setContent] = useState(memory.content);
  const contentRef = useRef<MilkdownComposerHandle | null>(null);
  const latestContent = useRef(content);
  const [readOnly, setReadOnly] = useState(memory.readOnly);
  const [visWorker, setVisWorker] = useState(initialVis.worker);
  const [visCoordinator, setVisCoordinator] = useState(initialVis.coordinator);
  const [visValidator, setVisValidator] = useState(initialVis.validator);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const invalidate = async (): Promise<void> => {
    await Promise.all([
      utils.memory.list.invalidate({ projectId }),
      utils.memory.graph.invalidate({ projectId }),
      utils.memory.descriptionsBySeqs.invalidate({ projectId }),
    ]);
  };

  const submission = useEditorSubmission(`memory:${memory.id}`);
  const submittedContent = useRef("");
  const updateMut = trpc.memory.update.useMutation({
    onSuccess: async () => {
      await invalidate();
      if (
        submission.matches() &&
        (contentRef.current?.getMarkdown() ?? latestContent.current).trim() ===
          submittedContent.current
      )
        onDone();
    },
    onError: (e) => toast.error(e.message),
  });

  const deleteMut = trpc.memory.delete.useMutation({
    onSuccess: async () => {
      await invalidate();
      toast.success("Memory deleted");
      setConfirmDelete(false);
      onDone();
    },
    onError: (e) => toast.error(e.message),
  });

  const saving = submission.asyncProps["data-async"] === "saving";
  const pending = saving || deleteMut.isPending;

  function submit(e: React.SyntheticEvent<HTMLFormElement>): void {
    e.preventDefault();
    if (pending) return;
    const desc = description.trim();
    const c = (contentRef.current?.getMarkdown() ?? latestContent.current).trim();
    if (!desc || !c) {
      toast.error("Description and content are required");
      return;
    }
    submittedContent.current = c;
    submission.submit(() =>
      updateMut.mutateAsync({
        projectId,
        id: memory.id,
        description: desc,
        content: c,
        readOnly,
        visibility: boolsToVisibility(visWorker, visCoordinator, visValidator),
      }),
    );
  }

  return (
    <>
      <form
        onSubmit={submit}
        onInputCapture={submission.changed}
        onChangeCapture={submission.changed}
        className="settings-col flex flex-col"
        data-testid="settings-memory-edit-dialog"
      >
        <SettingsRow label="Kind" description="Immutable after creation.">
          <Badge variant="secondary">{kindName}</Badge>
        </SettingsRow>
        <SettingsRow label="Description" htmlFor="mem-edit-description">
          <InlineEdit
            id="mem-edit-description"
            data-testid="settings-memory-edit-description"
            value={description}
            onChange={setDescription}
            {...submission.asyncProps}
            placeholder="What this memory is"
            ariaLabel="Description"
          />
        </SettingsRow>
        <SettingsRow
          label="Inject into all agent prompts"
          htmlFor="mem-edit-readonly"
          description="Prepends this memory to every agent's prompt."
        >
          <Switch
            {...submission.asyncProps}
            id="mem-edit-readonly"
            checked={readOnly}
            onCheckedChange={(value) => {
              submission.changed();
              setReadOnly(value);
            }}
          />
        </SettingsRow>
        <SettingsRow label="Visible to" description="Manager always sees every memory.">
          <div className="rounded-md" {...submission.asyncProps}>
            <VisibilitySwitches
              idPrefix="mem-edit"
              workerChecked={visWorker}
              coordinatorChecked={visCoordinator}
              validatorChecked={visValidator}
              onWorkerChange={(value) => {
                submission.changed();
                setVisWorker(value);
              }}
              onCoordinatorChange={(value) => {
                submission.changed();
                setVisCoordinator(value);
              }}
              onValidatorChange={(value) => {
                submission.changed();
                setVisValidator(value);
              }}
            />
          </div>
        </SettingsRow>
        <div className="rounded-md" {...submission.asyncProps}>
          <MemoryContentField
            projectId={projectId}
            value={content}
            onChange={(next) => {
              latestContent.current = next;
              setContent(next);
            }}
            highlightText={highlightText}
            composerRef={contentRef}
          />
        </div>
        <div className="mt-4">
          <MemoryChangelog projectId={projectId} memoryId={memory.id} />
        </div>
        <SettingsFormActions
          submitLabel="Save"
          onCancel={onCancel}
          pending={saving}
          disabled={pending}
          submitTestId="settings-memory-submit"
        >
          <button
            type="button"
            className="btn btn-danger"
            data-testid="settings-memory-delete"
            disabled={pending}
            onClick={() => {
              setConfirmDelete(true);
            }}
          >
            Remove
          </button>
        </SettingsFormActions>
      </form>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove memory?</AlertDialogTitle>
            <AlertDialogDescription>
              {`Remove "${memory.description}". This cannot be undone.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleteMut.isPending}
              onClick={(e) => {
                e.preventDefault();
                deleteMut.mutate({ projectId, id: memory.id });
              }}
            >
              <PendingIcon pending={deleteMut.isPending} icon={Trash2} />
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/**
 * Height of the two graph canvases. A canvas has no intrinsic height, and this
 * tab flows rather than fitting the viewport, so it has to be stated. Tall
 * enough to lay a graph out on a laptop (26rem floor), viewport-proportional
 * on bigger screens, and capped so an ultrawide doesn't hand the graph three
 * screens of empty space.
 *
 * `flex-none` matters: the concept graph's root carries `flex-1`, and a
 * flex-basis of 0 beats `height` on the main axis — inside this column it
 * would collapse the canvas to nothing. tailwind-merge drops the `flex-1`
 * because both live in its `flex` group.
 */
const GRAPH_HEIGHT_CLASS = "h-[clamp(26rem,72svh,52rem)] flex-none";

/** Use the shared settings-table shape for the memories collection. */
type ViewMode = "list" | "mindmap" | "concepts";

function isViewMode(v: string): v is ViewMode {
  return v === "list" || v === "mindmap" || v === "concepts";
}

export function ProjectSettingsMemories({
  projectId,
  focusMemoryId,
}: {
  projectId: string;
  /** Deep-link: auto-open this memory's edit subview. */
  focusMemoryId?: string;
}) {
  const utils = trpc.useUtils();
  const subview = useSettingsSubview();
  const modal = useSettingsModalOptional();
  const [selectedKindId, setSelectedKindId] = useState<string | undefined>();
  const [searchQuery, setSearchQuery] = useState("");
  const [viewMode, setViewMode] = useState<ViewMode>("list");
  const [offset, setOffset] = useState(0);

  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  const enabled = useProjectSetting(
    projectId,
    "memory-enabled",
    project?.memoryEnabled ?? true,
    (row) => row.memoryEnabled,
    (value) => ({ memoryEnabled: value }),
  );

  const { data: kinds } = trpc.memory.kinds.useQuery({ projectId });

  // One query per pause, not one per keystroke: the search now runs the RRF
  // ranker (three leg queries plus an ONNX embedding of the query, which blocks
  // the Node process while it runs), so a query key per character is no longer
  // affordable. It never was cheap, it was just cheap enough to ignore.
  const debouncedQuery = useDebouncedValue(searchQuery.trim(), 250);

  const { data: page, isLoading } = trpc.memory.list.useQuery(
    {
      projectId,
      kindId: selectedKindId,
      query: debouncedQuery || undefined,
      limit: MEMORY_PAGE_SIZE,
      offset,
    },
    // Hold the previous page while the next one loads. Without it a page change
    // flips `isLoading`, which swaps the table AND the pager for a spinner —
    // the button you just clicked vanishes and comes back at a different Y.
    { placeholderData: (prev) => prev },
  );
  const memories = page?.items;

  /** Offset of the last page under the current filters. */
  const lastPageOffset = page
    ? Math.max(0, (Math.ceil(page.total / MEMORY_PAGE_SIZE) - 1) * MEMORY_PAGE_SIZE)
    : 0;

  // Deleting the last memory on the last page leaves the offset past the end,
  // which returns nothing — an empty table with no pager and no way back.
  if (page && offset > 0 && offset >= page.total) {
    setOffset(lastPageOffset);
  }

  // A create lands at the end: the list is `seq ASC` and a new memory takes the
  // highest seq, so on any project past one page the success toast fired while
  // the row appeared on a page the user was not looking at. Deferred to the
  // refetch because `total` only includes it once the query has settled.
  const [jumpToLastPage, setJumpToLastPage] = useState(false);
  if (jumpToLastPage && page) {
    setJumpToLastPage(false);
    if (offset !== lastPageOffset) setOffset(lastPageOffset);
  }

  const { data: graphData } = trpc.memory.graph.useQuery(
    { projectId },
    { enabled: viewMode === "mindmap" },
  );

  const handledFocus = useRef<string | null>(null);

  // --- Kind color map (mindmap) --------------------------------------------
  const kindColorMap = useMemo(() => {
    const map = new Map<string, string>();
    const sorted = [...(kinds ?? [])].sort((a, b) => a.name.localeCompare(b.name));
    sorted.forEach((k, i) => {
      map.set(k.id, MINDMAP_PALETTE[i % MINDMAP_PALETTE.length] ?? MINDMAP_FALLBACK_COLOR);
    });
    return map;
  }, [kinds]);

  const kindColorFor = useCallback(
    (kindId: string) => kindColorMap.get(kindId) ?? MINDMAP_FALLBACK_COLOR,
    [kindColorMap],
  );

  const kindNameFor = useCallback(
    (kindId: string) => (kinds ?? []).find((k) => k.id === kindId)?.name ?? kindId,
    [kinds],
  );

  // --- Subview openers ------------------------------------------------------
  const openCreate = useCallback((): void => {
    subview?.open({
      title: "New memory",
      content: (
        <MemoryCreateForm
          projectId={projectId}
          onDone={() => {
            setJumpToLastPage(true);
            subview.close();
          }}
          onCancel={() => {
            subview.close();
          }}
        />
      ),
    });
  }, [subview, projectId]);

  const openEdit = useCallback(
    (memory: MemoryEditTarget, kindName: string, highlightText?: string): void => {
      subview?.open({
        title: "Edit memory",
        content: (
          // Keyed on the memory id: the shell reconciles subview content by
          // component type, so opening the editor for a different memory while
          // one is already open would otherwise keep the first memory's form
          // state (its `useState` initializers don't re-run). The key forces a
          // fresh mount per memory.
          <MemoryEditForm
            key={memory.id}
            projectId={projectId}
            memory={memory}
            kindName={kindName}
            highlightText={highlightText}
            onDone={() => {
              subview.close();
            }}
            onCancel={() => {
              subview.close();
            }}
          />
        ),
      });
    },
    [subview, projectId],
  );

  const openCalibration = useCallback((): void => {
    subview?.open({
      title: "Embedding settings",
      content: (
        <MemoryCalibrationPanel
          projectId={projectId}
          onClose={() => {
            subview.close();
          }}
        />
      ),
    });
  }, [subview, projectId]);

  // The mindmap hands us a memory's ULID (its graph-node id); fetch it and open
  // the edit subview.
  const openEditById = useCallback(
    (id: string, highlightText?: string): void => {
      void (async () => {
        try {
          const mem = await utils.memory.get.fetch({ projectId, id });
          if (!mem) return;
          openEdit(mem, kindNameFor(mem.kindId), highlightText);
        } catch (e) {
          toast.error(errorText(e, "Failed to load memory"));
        }
      })();
    },
    [utils, projectId, openEdit, kindNameFor],
  );

  // The concept graph and the deep link hand us a memory's seq (the project-wide
  // `#<seq>` — what `memoryId` means everywhere in the app); fetch it and open
  // the edit subview.
  const openEditBySeq = useCallback(
    (seq: number, highlightText?: string): void => {
      void (async () => {
        try {
          const mem = await utils.memory.getBySeq.fetch({ projectId, seq });
          if (!mem) return;
          openEdit(mem, kindNameFor(mem.kindId), highlightText);
        } catch (e) {
          toast.error(errorText(e, "Failed to load memory"));
        }
      })();
    },
    [utils, projectId, openEdit, kindNameFor],
  );

  // --- Deep link ------------------------------------------------------------
  // `focusMemoryId` is a memory seq (the app-wide `memoryId` convention; the MCP
  // boot-param and any external "Edit in settings" carry the same `#<seq>`).
  useEffect(() => {
    if (!focusMemoryId) {
      handledFocus.current = null;
      return;
    }
    if (handledFocus.current === focusMemoryId) return;
    const seq = Number.parseInt(focusMemoryId, 10);
    if (!Number.isFinite(seq) || seq <= 0) return;
    // Wait for kinds so the edit form's kind badge resolves to a name.
    if (!kinds) return;
    handledFocus.current = focusMemoryId;
    openEditBySeq(seq);
    modal?.clearProjectFocus();
  }, [focusMemoryId, kinds, openEditBySeq, modal]);

  return (
    <SettingsSection
      title="Memories"
      description="Project memories. Browse as a table, a mind map, or a concept graph."
      action={
        // Two buttons, the only header action that carries more than one: they
        // wrap among themselves once even a line of their own is too narrow.
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn btn-ghost shrink-0"
            data-testid="settings-memory-calibration"
            onClick={openCalibration}
          >
            <Settings width={14} height={14} />
            Embedding settings
          </button>
          <SettingsAddButton
            label="Add memory"
            data-testid="settings-add-memory"
            onClick={openCreate}
          />
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <SettingsRow
          label="Memory system"
          description="Master switch for this project. Off hides this project's own memory tools and prompt content from its agents and skips memory-review dreaming — linked projects with memory on stay readable. Browsing and editing memories here still works either way."
          htmlFor="memory-system-toggle"
        >
          <Switch
            id="memory-system-toggle"
            checked={enabled.value}
            {...enabled.asyncProps}
            disabled={!project}
            onCheckedChange={(value) => {
              void enabled.set(value);
            }}
          />
        </SettingsRow>
        {/* Kind filter + search (table only) + view toggle. Wraps for the same
            reason the section header does: the kind select and the toggle group
            are both fixed-width, so on a phone all the squeeze landed on the
            search box (~90px of a placeholder that reads "Search na"). Below
            the wrap point the filters take the line and the toggle drops under
            them, still pinned right. */}
        <div className="flex flex-wrap items-center gap-2">
          {/* The filters narrow the TABLE's query and nothing else — the two
              graphs always render the whole project, and filter from their own
              canvas (the mindmap's kind legend). A control that keeps acting
              on a view where it isn't visible has no way to be cleared. The
              spacer keeps the toggle group pinned right in every view. */}
          {viewMode === "list" ? (
            <div className="flex min-w-0 flex-1 basis-64 items-center gap-2">
              <select
                className="h-8 shrink-0 rounded-md border border-line bg-content px-2 text-base md:text-sm"
                aria-label="Filter by kind"
                value={selectedKindId ?? ""}
                // Narrowing the set invalidates the page you were on — page 4
                // of everything is past the end of one kind, and the table
                // would come back empty with no way to tell why.
                onChange={(e) => {
                  setSelectedKindId(e.target.value || undefined);
                  setOffset(0);
                }}
              >
                <option value="">All kinds</option>
                {(kinds ?? []).map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.name}
                  </option>
                ))}
              </select>
              <Input
                placeholder="Search name/description…"
                className="h-8 min-w-0 flex-1"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setOffset(0);
                }}
              />
            </div>
          ) : (
            <div className="flex-1" />
          )}
          <ToggleGroup
            className="ml-auto"
            value={[viewMode]}
            onValueChange={(v) => {
              const next = v[v.length - 1];
              if (next != null && isViewMode(next)) setViewMode(next);
            }}
          >
            <ToggleGroupItem value="list" aria-label="List view">
              <List className="size-3.5" />
            </ToggleGroupItem>
            <ToggleGroupItem value="mindmap" aria-label="Mindmap view">
              <Network className="size-3.5" />
            </ToggleGroupItem>
            <ToggleGroupItem value="concepts" aria-label="Concept graph view">
              <Braces className="size-3.5" />
            </ToggleGroupItem>
          </ToggleGroup>
        </div>

        {viewMode === "concepts" ? (
          <MemoryConceptGraph
            projectId={projectId}
            onChunkClick={(memorySeq, chunkText) => {
              // Open the memory's edit subview with the clicked chunk highlighted.
              openEditBySeq(memorySeq, chunkText);
            }}
            className={GRAPH_HEIGHT_CLASS}
          />
        ) : viewMode === "mindmap" ? (
          !graphData ? (
            // The graph's own box, so the canvas does not push the page down
            // when it lands.
            <SkeletonStatus>
              <Skeleton className={`w-full ${GRAPH_HEIGHT_CLASS}`} />
            </SkeletonStatus>
          ) : graphData.nodes.length === 0 ? null : (
            <MemoryMindmap
              nodes={graphData.nodes}
              edges={graphData.edges}
              kindColorFor={kindColorFor}
              onEdit={(id) => {
                openEditById(id);
              }}
              className={GRAPH_HEIGHT_CLASS}
            />
          )
        ) : isLoading ? (
          <SettingsLoading />
        ) : (memories?.length ?? 0) === 0 ? null : (
          <>
            <SettingsTable columns={MEMORY_COLUMNS}>
              {(memories ?? []).map((m) => (
                // Each row opens the editor, which shows the full content and
                // changelog. The list query does not carry `content`, so
                // `openEditById` fetches the body for the selected memory.
                <TableRow
                  key={m.id}
                  data-testid="settings-memory-row"
                  className="cursor-pointer"
                  {...rowActivation(() => {
                    openEditById(m.id);
                  })}
                >
                  {/* `name` — a memory is addressed by its seq everywhere in the
                    app (`#25`), so the id column is what identifies the row. */}
                  <TableCell className="mono name">
                    <span className="inline-flex items-center gap-0.5">
                      <span>{m.seq}</span>
                      {m.readOnly ? (
                        <span
                          className="ml-1 inline-block size-1.5 rounded-full bg-primary"
                          title="Injected into all prompts"
                        />
                      ) : null}
                    </span>
                  </TableCell>
                  <TableCell className="mono whitespace-nowrap">{m.kindName}</TableCell>
                  <TableCell
                    className="w-full max-w-0 truncate text-[var(--t1)]"
                    title={m.description}
                  >
                    {m.description}
                  </TableCell>
                </TableRow>
              ))}
            </SettingsTable>
            <SettingsPagination
              offset={offset}
              limit={MEMORY_PAGE_SIZE}
              total={page?.total ?? 0}
              onOffsetChange={setOffset}
              data-testid="settings-memory-pagination"
            />
          </>
        )}
      </div>
    </SettingsSection>
  );
}
