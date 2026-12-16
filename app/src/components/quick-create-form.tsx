"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Plus } from "lucide-react";

import { useCreateManagerTask, type ManagerStart } from "@/hooks/use-create-manager-task";
import { runtimePresenceLabel, runtimePresencePlaceable } from "@/lib/status-tone";
import { useTaskNavigate } from "@/components/task-link";
import { useCallback, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { RuntimeSelect, type RuntimeRow } from "@/components/runtime-select";
import { AgentPicker } from "@/components/agent-picker";
import { ComposerSendButton } from "@/components/chat-composer";
import { defaultAgentPrefs, resolveSetupAgentPrefs, type AgentPrefs } from "@/lib/agent-prefs";
import { BriefcaseBusiness, Code2, FileText, MessageSquareText } from "lucide-react";
import { toast } from "sonner";
import { useAsyncWrite } from "@/hooks/use-async-control";
import { trpc } from "@/components/providers";
import { useEntityUrls } from "@/contexts/tenant-host";
import { useDraftStorage } from "@/hooks/use-draft-storage";
import { useFileDrop } from "@/hooks/use-file-drop";
import { useNoteTaskSeen } from "@/hooks/use-mark-task-seen";
import { FileDropOverlay } from "@/components/file-drop-overlay";
import { PaperclipButton } from "@/components/paperclip-button";
import type { InsertRef, MilkdownComposerHandle } from "@/components/milkdown-editor";
import { ProseInput, useProseUploads } from "@/components/prose-input";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useSettingsModalOptional } from "@/contexts/settings-modal";
import { codeDeliverableBlockedReason, showGitControls } from "@/lib/task-ui-capabilities";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { offeredTypes } from "@/lib/task-identity-options";
import {
  quickCreateIntent,
  type QuickCreateIntent,
  quickCreateWorkflowMatches,
  serializeQuickCreateBrief,
} from "@/lib/quick-create-brief";
import { CollabWorkflowMarker, GoalWorkflowMarker } from "@/components/workflow-select";

/**
 * Reads the persisted upload draft id for `key`, or generates and stores a
 * fresh one. Guarded for SSR / restricted-storage environments where a random
 * id is returned without persisting.
 */
function readOrCreateDraftId(key: string): string {
  if (typeof window === "undefined") return crypto.randomUUID();
  try {
    const existing = localStorage.getItem(key);
    if (existing) return existing;
    const id = crypto.randomUUID();
    localStorage.setItem(key, id);
    return id;
  } catch {
    return crypto.randomUUID();
  }
}

/**
 * Radius for every surface sitting at this popover's corners.
 *
 * Concentric with the container: the popover is radius 16 with a 10px inset, so
 * a child's corner must be 16 − 10 = 6 to trace the same curve. Named because
 * it is the ONE number all five children have to agree on — they otherwise
 * default to three different radii (field 12, `SelectTrigger` 8, `Button` 10),
 * which is exactly how the corners drifted apart before.
 */
const CONCENTRIC = "rounded-[var(--radius-6)]";

/**
 * Runtime and coordinator agent for a Manager task started from the composer.
 * Opens on the last-used runtime and the Manager workflow's coordinator agent
 * (its override, else the Manager role's); a runtime pick is remembered per
 * project, like the task setup view's.
 */
function useManagerAgentPrefs(projectId: string, enabled: boolean) {
  const { data: runtimeList } = trpc.runtime.listForProject.useQuery({ projectId }, { enabled });
  const runtimes: RuntimeRow[] = useMemo(() => runtimeList ?? [], [runtimeList]);
  const { data: savedRuntimePref, isError: savedRuntimePrefFailed } = trpc.runtimePref.get.useQuery(
    { projectId },
    { enabled },
  );
  const { data: managerHome } = trpc.project.managerHome.useQuery({ projectId }, { enabled });
  const setRuntimePref = trpc.runtimePref.set.useMutation();
  const resolved = resolveSetupAgentPrefs({
    workflowSettled: managerHome !== undefined,
    savedRuntimePref,
    savedRuntimePrefFailed,
    coordinator: managerHome?.coordinatorAgent,
  });
  // Only the fields the user changed: a pick made while preferences load must
  // not freeze the fallback values of the fields it left alone.
  const [picked, setPicked] = useState<Partial<AgentPrefs>>({});
  const prefs: AgentPrefs = { ...(resolved ?? defaultAgentPrefs), ...picked };
  const setPrefs: Dispatch<SetStateAction<AgentPrefs>> = useCallback(
    (action) => {
      setPicked((current) => {
        const base: AgentPrefs = { ...(resolved ?? defaultAgentPrefs), ...current };
        const next = typeof action === "function" ? action(base) : action;
        const changed: Partial<AgentPrefs> = { ...current };
        for (const key of ["runtimeId", "adapterId", "model", "effort"] as const)
          if (next[key] !== base[key]) Object.assign(changed, { [key]: next[key] });
        return changed;
      });
    },
    [resolved],
  );
  const runtimeWrite = useAsyncWrite({
    key: `${projectId}:manager-runtime`,
    write: (runtimeId: string) => setRuntimePref.mutateAsync({ projectId, runtimeId }),
  });
  const rememberRuntime = (runtimeId: string) => {
    void runtimeWrite.submit(runtimeId);
  };
  const selectedRuntime = runtimes.find((runtime) => runtime.id === prefs.runtimeId) ?? runtimes[0];
  const start = (): ManagerStart => ({
    runtimeId: selectedRuntime?.id,
    agent: {
      type: prefs.adapterId,
      model: prefs.model,
      ...(prefs.effort === undefined ? {} : { effort: prefs.effort }),
    },
  });
  const adapters = selectedRuntime?.availableAdapters ?? [];
  // Why Send cannot start a Manager here; null when it can.
  const blockedReason =
    runtimeList === undefined
      ? null
      : !selectedRuntime
        ? "No runtime connected. Connect one in Settings → Runtimes to start a Manager task."
        : runtimePresencePlaceable(runtimePresenceLabel(selectedRuntime))
          ? null
          : `${selectedRuntime.name} is offline. Pick another runtime or bring it back online.`;
  // Start needs the runtime list and the agent/runtime preferences loaded, and
  // a placeable runtime selected.
  const startReady = runtimeList !== undefined && resolved !== null && blockedReason === null;
  return {
    runtimes,
    adapters,
    prefs,
    setPrefs,
    rememberRuntime,
    runtimeAsync: runtimeWrite.asyncProps,
    start,
    blockedReason,
    startReady,
  };
}

export interface QuickCreateSeed {
  /** The brief the form opens with. */
  brief: string;
  /** Canonical document refs attached to the created task. */
  documentRefs: readonly string[];
  /** Open an empty first line above the seeded brief and put the caret there. */
  caretAtStart?: boolean;
}

/**
 * The quick-create fields and actions: brief, Type, workflow, Create and
 * Create & open. The picked workflow decides the kind: a goal workflow
 * creates a goal. The sidebar popover hosts it with a brief persisted per
 * project; a `seed` host (task from document comments) opens it on its own
 * brief and document refs and leaves the persisted draft alone.
 */
export function QuickCreateForm({
  projectId,
  open,
  onClose,
  onNavigate,
  onCreated,
  seed,
  trackSubmit,
  managerOnly = false,
}: {
  projectId: string;
  /** The host is showing the form; gates the workflow and project queries. */
  open: boolean;
  /** Close the host (after a create, or when leaving for project settings). */
  onClose: () => void;
  onNavigate?: () => void;
  /** Fired after a successful create, before the host closes. */
  onCreated?: () => void;
  seed?: QuickCreateSeed;
  /**
   * Wraps the create call with the brief it sends. A host that owns uploads
   * cited in the seed settles them here, before `onCreated`.
   */
  trackSubmit?: (brief: string, send: () => Promise<boolean>) => Promise<boolean>;
  /**
   * Creates Manager tasks only: no Type row and no workflow control. Its
   * brief and upload draft persist under keys of their own, apart from the
   * sidebar popover's.
   */
  managerOnly?: boolean;
}) {
  const navigateToTask = useTaskNavigate();
  const { taskPath } = useEntityUrls();
  const briefEditorRef = useRef<MilkdownComposerHandle | null>(null);
  const briefInsertRef = useRef<InsertRef | null>(null);
  const utils = trpc.useUtils();
  // Optional: this popover is also rendered in surfaces mounted outside the
  // settings-modal provider, where the empty state degrades to plain text.
  const settingsModal = useSettingsModalOptional();
  // Brief text persists per project across reloads / popover open-close so an
  // in-progress task description survives navigation. Cleared only on a
  // successful create (see handleCreate).
  const draftScope = managerOnly ? `${projectId}.manager` : projectId;
  const persistedBrief = useDraftStorage(`unc.quickCreateDraft.${draftScope}`);
  const [seededBrief, setSeededBrief] = useState(seed?.brief ?? "");
  const brief = seed ? seededBrief : persistedBrief.draft;
  const setBrief = seed ? setSeededBrief : persistedBrief.setDraft;
  const clearPersistedBrief = persistedBrief.clearDraft;
  const clearDraft = useCallback(() => {
    if (!seed) clearPersistedBrief();
  }, [seed, clearPersistedBrief]);
  const [workflowId, setWorkflowId] = useState("");
  const seedDocumentRefs = seed?.documentRefs;
  const [selectedDocumentRefs, setSelectedDocumentRefs] = useState<string[]>(() => [
    ...(seedDocumentRefs ?? []),
  ]);
  const selectDocument = useCallback((ref: string) => {
    setSelectedDocumentRefs((current) => (current.includes(ref) ? current : [...current, ref]));
  }, []);
  // A picked document stays attached while a pill for it is in the brief.
  const dropRemovedDocumentRefs = useCallback((hrefs: string[]) => {
    setSelectedDocumentRefs((current) => {
      const next = current.filter((ref) => !hrefs.includes(ref));
      return next.length === current.length ? current : next;
    });
  }, []);
  const {
    draft: deliverableDraft,
    setDraftImmediate: setDeliverableDraft,
    clearDraft: clearDeliverableDraft,
  } = useDraftStorage(`unc.quickCreateDraft.${projectId}.deliverable`);
  const [managerSelected, setManagerSelected] = useState(false);
  const createManager = useCreateManagerTask(projectId);
  const { data: workflowList } = trpc.workflow.list.useQuery({ projectId }, { enabled: open });
  const projectRead = trpc.project.get.useQuery({ id: projectId }, { enabled: open });
  const project = projectRead.data;
  const managerAgent = useManagerAgentPrefs(projectId, open && managerOnly);
  const createQuick = trpc.task.createQuick.useMutation({ onError: (e) => toast.error(e.message) });
  const noteCreatedTaskSeen = useNoteTaskSeen();
  const codeDeliverableAvailable = showGitControls({
    deliveryCode: "required",
    repoUrl: project?.repoUrl ?? null,
  });
  const connectionProblem = project
    ? codeDeliverableBlockedReason({ repoUrl: project.repoUrl, connection: project.connection })
    : null;
  const codeReady = codeDeliverableAvailable && connectionProblem === null;
  // Keep the remembered Type selected during a refresh, but never submit
  // against the previous default while its replacement is unknown.
  const codeBlockedReason =
    projectRead.isFetching || projectRead.isPaused
      ? "Checking repository access…"
      : projectRead.isError
        ? "Couldn't check repository access."
        : connectionProblem;
  // Types the project can satisfy, in toggle order: a matching general
  // workflow, and for Code a ready repository; then Manager, which runs on the
  // protected Manager workflow every project has and needs a ready connection.
  const loaded = project !== undefined && workflowList !== undefined;
  const [firstOffered, ...restOffered] = loaded
    ? offeredTypes({ workflows: workflowList, codeReady })
    : [];
  const offers = {
    code: firstOffered === "code" || restOffered.includes("code"),
    answer: firstOffered === "answer" || restOffered.includes("answer"),
    collab: firstOffered === "collab" || restOffered.includes("collab"),
  };
  const managerOffered = loaded && !seed && connectionProblem === null;
  const firstChoice: QuickCreateIntent | undefined =
    firstOffered ?? (managerOffered ? "manager" : undefined);
  // A remembered Type the project does not offer (Code on a repository whose
  // connection is not ready, Collab without a collab workflow) falls back to the
  // first offered Type, shown selected. The saved value is not overwritten, so
  // it returns once offered again.
  const savedIntent = quickCreateIntent(deliverableDraft, codeDeliverableAvailable, false);
  const savedOffered = savedIntent === "manager" || offers[savedIntent];
  const intent: QuickCreateIntent =
    managerOnly || (managerSelected && managerOffered)
      ? "manager"
      : savedOffered
        ? savedIntent
        : (firstChoice ?? savedIntent);
  // With no Type to offer, the unavailable saved Type must not pick
  // workflows: none of them can be submitted.
  const typeOffered = intent === "manager" || savedOffered || firstChoice !== undefined;
  const filteredWorkflows = workflowList?.filter(
    (workflow) => typeOffered && quickCreateWorkflowMatches(intent, workflow),
  );
  const selectedWorkflow =
    filteredWorkflows?.find((workflow) => workflow.id === workflowId) ??
    filteredWorkflows?.find((workflow) => !workflow.isGoalWorkflow) ??
    filteredWorkflows?.[0];
  const effectiveWorkflowId = intent === "manager" ? "manager" : (selectedWorkflow?.id ?? "");
  const kind = selectedWorkflow?.isGoalWorkflow
    ? "goal"
    : selectedWorkflow?.isCollabWorkflow
      ? "collab"
      : "regular";
  const effectiveDeliverable = intent === "code" ? "code" : "answer";

  // Upload draft ID, persisted per project so attachments referenced in a
  // restored brief (including upload refs) stay bound to the same draft across reloads —
  // otherwise a fresh id would orphan them at create time. Rotated after a
  // successful create so the next task starts with an isolated draft.
  // A seeded form owns a draft of its own: its uploads must not land in the
  // sidebar's persisted draft, and nothing about it outlives the host.
  const draftIdKey = `unc.quickCreateDraftId.${draftScope}`;
  const seeded = seed !== undefined;
  const [draftId, setDraftId] = useState<string>(() =>
    seeded ? crypto.randomUUID() : readOrCreateDraftId(draftIdKey),
  );
  const rotateDraftId = useCallback(() => {
    const next = crypto.randomUUID();
    if (seeded) {
      setDraftId(next);
      return;
    }
    try {
      localStorage.setItem(draftIdKey, next);
    } catch {
      /* ignore quota */
    }
    setDraftId(next);
  }, [draftIdKey, seeded]);
  const uploadScope = useMemo(() => ({ type: "draft" as const, draftId }), [draftId]);

  const uploads = useProseUploads({ projectId, uploadScope, insertRef: briefInsertRef });
  const uploadPending = uploads.pending;
  const createInFlight = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const handleFiles = async (files: File[]) => {
    if (!createInFlight.current) await uploads.onFiles(files);
  };

  const { isDragging, dropRef } = useFileDrop({ onFiles: handleFiles });

  // Resets only ephemeral per-session config after a create. Closing the
  // popover unmounts this form (the portal is not `keepMounted`), which drops
  // the same state. Brief and deliverable are persisted drafts and must NOT be
  // cleared here; only a successful create clears them (see handleCreate).
  const reset = useCallback(() => {
    setWorkflowId("");
    setSelectedDocumentRefs([...(seedDocumentRefs ?? [])]);
  }, [seedDocumentRefs]);

  // The caret goes above the seeded brief once the editor exists: markdown has
  // no leading blank line, so the editor inserts the empty paragraph itself.
  const caretAtStart = seed?.caretAtStart === true;
  const onBriefReady = useCallback(() => {
    if (caretAtStart) briefEditorRef.current?.insertParagraphAtStart();
  }, [caretAtStart]);

  const [openingCreatedTask, setOpeningCreatedTask] = useState(false);

  const handleCreate = useCallback(
    async (andGo: boolean) => {
      if (createInFlight.current) return;
      const submittedBrief = serializeQuickCreateBrief(briefEditorRef.current, brief);
      if (!submittedBrief || !effectiveWorkflowId || !project) return;
      if ((effectiveDeliverable === "code" || intent === "manager") && codeBlockedReason) {
        toast.error(codeBlockedReason);
        return;
      }
      // The composer starts what it creates: the keyboard path honours the
      // same runtime gate as its disabled Send.
      if (managerOnly && !managerAgent.startReady) {
        if (managerAgent.blockedReason) toast.error(managerAgent.blockedReason);
        return;
      }
      createInFlight.current = true;
      setSubmitting(true);
      try {
        if (intent === "manager") {
          // The composer creates and starts; "+" creates into setup, like any
          // quick-created task.
          const result = await createManager.create(submittedBrief, {
            open: andGo,
            draftId,
            documentRefs: selectedDocumentRefs,
            ...(managerOnly ? { start: managerAgent.start() } : {}),
            onCreated: () => {
              clearDraft();
              rotateDraftId();
              reset();
            },
          });
          onCreated?.();
          onClose();
          if (result.startError)
            toast.error(
              result.startError.refused
                ? `Manager task #${String(result.number)} was created but did not start: ${result.startError.message}`
                : `Manager task #${String(result.number)} was created; its start is unconfirmed: ${result.startError.message}`,
            );
          else if (!andGo) toast.success(`Manager task #${String(result.number)} created`);
          if (andGo) onNavigate?.();
          return;
        }
        const created: { task?: Awaited<ReturnType<typeof createQuick.mutateAsync>> } = {};
        const send = async () => {
          created.task = await createQuick.mutateAsync({
            projectId,
            kind,
            brief: submittedBrief,
            workflowId: effectiveWorkflowId,
            deliverable: effectiveDeliverable,
            // Plan approval is derived server-side from workflow identity (collab
            // conversations have no plan gate). The quick popover does not expose
            // it — standard tasks can toggle it after creation.
            draftId,
            documentRefs: selectedDocumentRefs.length > 0 ? selectedDocumentRefs : undefined,
          });
          return true;
        };
        await (trackSubmit ? trackSubmit(submittedBrief, send) : send());
        const task = created.task;
        if (!task) return;
        void utils.task.list.invalidate({ projectId });
        noteCreatedTaskSeen(projectId, task);
        onCreated?.();
        onClose();
        clearDraft();
        // A fallback Type leaves the remembered one in place.
        if (!seeded && intent === savedIntent) clearDeliverableDraft();
        rotateDraftId();
        reset();
        if (andGo) {
          // The loaded project names its own path, so every host lands on the task.
          navigateToTask(taskPath(project.accountSlug, project.slug, task.number));
          onNavigate?.();
        } else {
          // Plain Create closes the popover and navigates nowhere, so without
          // this the only evidence the task exists is a new sidebar row.
          toast.success(`${kind === "goal" ? "Goal" : "Task"} #${String(task.number)} created`);
        }
      } catch (error) {
        // Ordinary creation reports through its mutation onError.
        if (intent === "manager")
          toast.error(error instanceof Error ? error.message : "Failed to create Manager task");
      } finally {
        createInFlight.current = false;
        setSubmitting(false);
      }
    },
    [
      brief,
      intent,
      createManager,
      effectiveWorkflowId,
      effectiveDeliverable,
      codeBlockedReason,
      project,
      projectId,
      kind,
      draftId,
      selectedDocumentRefs,
      createQuick,
      utils.task.list,
      noteCreatedTaskSeen,
      clearDraft,
      clearDeliverableDraft,
      savedIntent,
      rotateDraftId,
      reset,
      navigateToTask,
      taskPath,
      onNavigate,
      onCreated,
      onClose,
      seeded,
      trackSubmit,
      managerOnly,
      managerAgent,
    ],
  );

  const isPending = submitting || createQuick.isPending || createManager.isPending || uploadPending;

  const managerActions = managerOnly ? (
    // Wraps on a phone: the pickers' max-content floor is wider than a 390px
    // composer. Send keeps the row's end through `ml-auto`, whether it shares
    // the pickers' line or wraps onto its own.
    <div
      className="flex min-w-0 flex-wrap items-center gap-2"
      data-testid="project-manager-actions"
    >
      {/* The task setup view's pair: the runtime value and the inline agent
          cascade, both at t1. */}
      {/* The save edge rides this wrapper, not the trigger: Select hands focus
          back to the trigger after a pick, and the trigger's focus-visible ring
          (a utility) would mask a `data-async` box-shadow on the same element.
          `flex min-w-0 max-w-full` makes the wrapper hand the picker a bounded
          width, so a long runtime name truncates inside the column. */}
      <span
        className="flex min-w-0 max-w-full rounded-8"
        data-testid="project-manager-runtime"
        {...managerAgent.runtimeAsync}
      >
        <RuntimeSelect
          connectedRuntimes={managerAgent.runtimes}
          disabled={submitting}
          prefs={managerAgent.prefs}
          setPrefs={managerAgent.setPrefs}
          onRuntimeSelect={managerAgent.rememberRuntime}
        />
      </span>
      <AgentPicker
        adapters={managerAgent.adapters}
        disabled={submitting}
        config={{
          type: managerAgent.prefs.adapterId,
          model: managerAgent.prefs.model,
          effort: managerAgent.prefs.effort,
        }}
        onChange={(next) => {
          managerAgent.setPrefs((p) => ({
            ...p,
            adapterId: next.type,
            model: next.model,
            effort: next.effort,
          }));
        }}
        variant="inline"
      />
      <ComposerSendButton
        disabled={
          !brief.trim() ||
          !project ||
          isPending ||
          !managerAgent.startReady ||
          codeBlockedReason !== null
        }
        sending={createManager.isPending}
        onClick={() => {
          void handleCreate(true);
        }}
        testId="project-manager-send"
        className="ml-auto size-8 shrink-0 md:ml-auto"
      />
    </div>
  ) : null;

  return (
    <>
      {/* `group` is what `.reveal-fade` keys on — see the attach button below. */}
      <div ref={dropRef} className="group relative">
        <ProseInput
          variant="bare"
          required
          projectId={projectId}
          repoUrl={project?.repoUrl}
          defaultBranch={project?.defaultBranch}
          uploads={uploads}
          disabled={submitting}
          onDocumentSelect={selectDocument}
          onRefsRemoved={dropRemovedDocumentRefs}
          insertRef={briefInsertRef}
          composerRef={briefEditorRef}
          onReady={onBriefReady}
          value={brief}
          onChange={(v) => {
            // Normalize hard line breaks (\<newline>) to plain newlines
            setBrief(v.replace(/\\\n/g, "\n"));
          }}
          onSubmit={() => {
            void handleCreate(true);
          }}
          placeholder={managerOnly ? "Ask the manager…" : "What needs to be done?"}
          ariaLabel={managerOnly ? "Manager brief" : kind === "goal" ? "Goal brief" : "Task brief"}
          editorClassName={`font-sans text-15 text-t1 ${CONCENTRIC} border border-[var(--line)] p-3 min-h-[3rem] [&_.ProseMirror]:max-h-[calc(16rem-1.5rem)] [&_.ProseMirror]:overflow-y-auto`}
        />
        {/* Laid OVER the field's top-right rather than sitting in the action
              row, where it was the one unlabelled icon competing with Create /
              Create & open. Overlaid, not padded around: the field keeps its
              full text width and a collision with a long first line is a
              non-issue. Top-right, not bottom — the editor grows to 16rem, and
              a bottom-anchored button would travel down as you type.
              `.reveal-fade` shows it on hover/focus-within and permanently on
              coarse pointers.

              Sized and placed to sit ON the first line rather than near it:
              `size-6` matches the 15/24 line box and the 12px offsets mirror
              the field's own `p-3`, so the glyph shares the text's optical
              axis without a guessed margin. */}
        <PaperclipButton
          onFiles={handleFiles}
          disabled={isPending}
          className={`reveal-fade absolute right-3 top-3 z-10 size-6 ${CONCENTRIC} text-t3 hover:text-t1`}
        />
        <FileDropOverlay isDragging={isDragging} />
      </div>
      {/* Withheld until the project and its workflows load: they decide
          which Types exist. */}
      {managerOnly || firstChoice === undefined ? null : (
        <div className="flex min-h-8 items-center justify-between gap-3">
          <span className="text-13 text-t3">Type</span>
          <ToggleGroup
            value={[intent]}
            disabled={submitting}
            onValueChange={(values) => {
              const next = values[values.length - 1];
              setWorkflowId("");
              setManagerSelected(next === "manager");
              if (next === "manager")
                setDeliverableDraft(codeDeliverableAvailable ? "code" : "answer");
              if (next === "code" || next === "answer" || next === "collab")
                setDeliverableDraft(next);
            }}
            className="max-sm:min-w-0 max-sm:[&>button]:min-w-0 max-sm:[&>button]:shrink max-sm:[&>button]:px-2 max-sm:[&>button>svg]:hidden"
            data-testid="quick-create-deliverable-toggle"
          >
            {offers.code && (
              <ToggleGroupItem
                value="code"
                aria-label="Code type"
                data-testid="quick-create-deliverable-code"
              >
                <Code2 className="size-3.5" />
                Code
              </ToggleGroupItem>
            )}
            {offers.answer && (
              <ToggleGroupItem
                value="answer"
                aria-label="Other type"
                data-testid="quick-create-deliverable-answer"
              >
                <FileText className="size-3.5" />
                Other
              </ToggleGroupItem>
            )}
            {offers.collab && (
              <ToggleGroupItem
                value="collab"
                aria-label="Collab"
                data-testid="quick-create-deliverable-collab"
              >
                <MessageSquareText className="size-3.5" />
                Collab
              </ToggleGroupItem>
            )}
            {managerOffered && (
              <ToggleGroupItem
                value="manager"
                aria-label="Manager"
                data-testid="quick-create-deliverable-manager"
              >
                <BriefcaseBusiness className="size-3.5" />
                Manager
              </ToggleGroupItem>
            )}
          </ToggleGroup>
        </div>
      )}
      {codeBlockedReason && (
        <p
          className="text-12 text-[var(--tone-attention)]"
          role="status"
          data-testid="quick-create-code-blocked"
        >
          {projectRead.isError && !projectRead.isFetching ? (
            <>
              {codeBlockedReason}
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  void projectRead.refetch();
                }}
              >
                Retry
              </button>
            </>
          ) : (
            codeBlockedReason
          )}
        </p>
      )}
      {/* The composer's Send is otherwise silently disabled: say why. A code
          block above already explains itself, so it wins. */}
      {managerOnly && !codeBlockedReason && managerAgent.blockedReason && (
        <p
          className="text-12 text-[var(--tone-attention)]"
          role="status"
          data-testid="project-manager-blocked"
        >
          {managerAgent.blockedReason}
        </p>
      )}
      {managerActions ?? (
        <div className="flex flex-wrap items-center gap-2">
          {/* One workflow (Manager always is) leaves nothing to choose, so no
              control. Manager never matches a general workflow, so it must not
              reach the empty state below. */}
          {intent === "manager" ? null : (filteredWorkflows?.length ?? 0) > 1 ? (
            <Select
              value={effectiveWorkflowId}
              disabled={submitting}
              onValueChange={(v) => {
                if (v) setWorkflowId(v);
              }}
            >
              {/* `-ml-2` puts the label on the column edge; the picker pads its
                  own box. The max width gives back those 8px, so a long name
                  still reaches the footer's right edge. */}
              <SelectTrigger
                variant="picker"
                aria-label="Workflow"
                className="-ml-2 max-w-[calc(100%+0.5rem)]"
              >
                <span className="shrink-0 text-t3">Workflow:</span>
                {/* `min-w-0`: a long name truncates inside the trigger, keeping
                    its marker and chevron, instead of overflowing it. */}
                <SelectValue className="min-w-0">
                  {(value: string | null) => {
                    const picked = filteredWorkflows?.find(
                      (w) => w.id === (value ?? effectiveWorkflowId),
                    );
                    return (
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate">{picked?.name ?? "Workflow"}</span>
                        {picked?.isCollabWorkflow ? <CollabWorkflowMarker /> : null}
                        {picked?.isGoalWorkflow ? <GoalWorkflowMarker /> : null}
                      </span>
                    );
                  }}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {(filteredWorkflows ?? []).map((w) => (
                  <SelectItem key={w.id} value={w.id}>
                    <span className="flex items-center gap-2">
                      <span>{w.name}</span>
                      {w.isCollabWorkflow ? <CollabWorkflowMarker /> : null}
                      {w.isGoalWorkflow ? <GoalWorkflowMarker /> : null}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : filteredWorkflows?.length === 0 ? (
            // A project no longer arrives with a workflow seeded into it, so
            // this is a routine first-run state rather than a
            // someone-deleted-everything one. "No workflows configured" named
            // the problem and stranded you in a popover with two permanently
            // disabled buttons; this hands over the surface that fixes it.
            settingsModal != null ? (
              <button
                type="button"
                className="btn btn-ghost shrink-0"
                data-testid="quick-create-no-workflows"
                onClick={() => {
                  onClose();
                  settingsModal.openProjectSettings(projectId, "workflows");
                }}
              >
                Set up a workflow
              </button>
            ) : (
              <p className="text-13 text-t3" data-testid="quick-create-no-workflows">
                No workflows yet — add one in project settings
              </p>
            )
          ) : null}
          {/* One group, so the two actions never split across lines: they
              share the row with the workflow picker when it fits and wrap
              below it together, right-aligned, when it doesn't. */}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              className={`shrink-0 ${CONCENTRIC}`}
              disabled={
                !brief.trim() ||
                !effectiveWorkflowId ||
                !project ||
                isPending ||
                ((intent === "code" || intent === "manager") && codeBlockedReason !== null)
              }
              onClick={() => {
                setOpeningCreatedTask(false);
                void handleCreate(false);
              }}
            >
              <PendingIcon pending={isPending && !openingCreatedTask} icon={Plus} />
              Create
            </Button>
            {/* "open", not "Go": on the task setup view Go STARTS the task. This
                only navigates to it, and reusing the verb made one word mean two
                things about the same object. */}
            <Button
              className={`shrink-0 ${CONCENTRIC}`}
              disabled={
                !brief.trim() ||
                !effectiveWorkflowId ||
                !project ||
                isPending ||
                ((intent === "code" || intent === "manager") && codeBlockedReason !== null)
              }
              onClick={() => {
                setOpeningCreatedTask(true);
                void handleCreate(true);
              }}
            >
              <PendingIcon pending={isPending && openingCreatedTask} icon={Plus} />
              Create &amp; open
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
