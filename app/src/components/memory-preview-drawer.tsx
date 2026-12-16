"use client";

import { MemoryChangelog } from "@/components/memory-changelog";

import { useMemo } from "react";
import { Settings2 } from "lucide-react";
import { trpc } from "@/components/providers";
import { useRouteEntities } from "@/contexts/route-entities";
import { useSettingsModal } from "@/contexts/settings-modal";
import { Badge } from "@/components/ui/badge";
import { Drawer } from "@/components/ui/drawer";
import { ScrollArea } from "@/components/ui/scroll-area";
import { MarkdownView } from "@/components/markdown-view";
import { RefDrawerContent } from "@/components/ref-header/ref-drawer-content";
import { RefHeader } from "@/components/ref-header/ref-header";
import {
  RefDrawerState,
  UNC_REF_DRAWER_CONTENT_CLASS,
  useRefQueryState,
} from "@/components/unc-ref-state";

// ---------------------------------------------------------------------------
// Visibility bits (mirror the settings memory editor)
// ---------------------------------------------------------------------------

const VIS_BIT_WORKER = 1;
const VIS_BIT_COORDINATOR = 2;
const VIS_BIT_VALIDATOR = 8;

/** Role labels this memory is visible to. Manager always sees every memory. */
function visibilityLabels(value: number): string[] {
  const labels = ["Manager"];
  if ((value & VIS_BIT_COORDINATOR) !== 0) labels.push("Coordinator");
  if ((value & VIS_BIT_WORKER) !== 0) labels.push("Worker");
  if ((value & VIS_BIT_VALIDATOR) !== 0) labels.push("Validator");
  return labels;
}

// ---------------------------------------------------------------------------
// Read-only memory preview. Editing routes to the settings Memory tab's edit
// subview via `openProjectSettings(projectId, "memories", { memoryId })` — see
// the "Edit in settings" action. Consistent with the role/task/todo/workflow
// read-only link-stack drawers.
// ---------------------------------------------------------------------------

const STAGE_OP_COPY = {
  create: "Staged new memory — read-only preview.",
  update: "Staged edit — read-only preview.",
  delete: "Staged delete — read-only preview.",
} as const;

/** The shared memory, or with `stageId` that staged version of it. */
export function MemoryPreviewDrawer({
  projectId,
  seq,
  stageId,
  open,
  onClose,
}: {
  projectId: string;
  seq: number;
  stageId?: string;
  open: boolean;
  onClose: () => void;
}) {
  const { openProjectSettings } = useSettingsModal();
  const { projectId: routeProjectId } = useRouteEntities();
  const utils = trpc.useUtils();
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  const sharedInput = { projectId, seq };
  const stageInput = { projectId, stageId: stageId ?? "" };
  const staged = trpc.memory.getStage.useQuery(stageInput, {
    enabled: open && stageId !== undefined,
  });
  const stage = stageId === undefined ? null : (staged.data ?? null);
  // A memory ref carries no project, so it only names a memory in the shared
  // memory of the project the reader is in. An applied stage may have landed
  // only in a goal's staging, and anyone may delete a shared memory, so the
  // shared read, not the stage's status, says whether the ref resolves.
  const sharedCandidate =
    projectId === routeProjectId && (stageId === undefined || stage?.status === "applied");
  const shared = trpc.memory.getBySeq.useQuery(sharedInput, {
    enabled: open && (stageId === undefined || sharedCandidate),
  });
  const read = stageId === undefined ? shared : staged;
  const memory = read.data;
  const { data: kinds } = trpc.memory.kinds.useQuery({ projectId }, { enabled: open });
  const { state, retry } = useRefQueryState(
    { isPending: read.isPending, isError: read.isError, data: memory },
    {
      reset: () => {
        if (stageId === undefined) void utils.memory.getBySeq.reset(sharedInput);
        else void utils.memory.getStage.reset(stageInput);
      },
    },
  );

  const kindName = useMemo(
    () => (memory ? (kinds?.find((k) => k.id === memory.kindId)?.name ?? "—") : "—"),
    [memory, kinds],
  );

  const editInSettings = () => {
    onClose();
    openProjectSettings(projectId, "memories", { memoryId: String(seq) });
  };

  const memoryRef = sharedCandidate && shared.data ? `memory://${String(seq)}` : null;

  const header = (
    <RefHeader
      surface="drawer"
      kind="memory"
      kindLabel="Memory"
      title={memory ? memory.description : undefined}
      badges={
        stage ? (
          <Badge variant="secondary" data-testid="memory-preview-staged">
            {stage.status === "pending" ? "staged" : `staged · ${stage.status}`}
          </Badge>
        ) : undefined
      }
      refValue={state === "ready" ? memoryRef : undefined}
      facts={
        memory && "readOnly" in memory && memory.readOnly ? (
          <span>Injected into all agent prompts</span>
        ) : undefined
      }
      description={stage ? STAGE_OP_COPY[stage.op] : undefined}
    />
  );

  return (
    <Drawer
      direction="right"
      shouldScaleBackground={false}
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <RefDrawerContent className={UNC_REF_DRAWER_CONTENT_CLASS} header={header}>
        {state !== "ready" || !memory ? (
          <RefDrawerState
            state={state === "ready" ? "missing" : state}
            label={`Memory #${String(seq)}`}
            onRetry={retry}
          />
        ) : (
          <>
            <ScrollArea className="min-h-0 flex-1">
              <div className="flex flex-col gap-4 px-4 py-4 text-sm">
                <section className="flex flex-col gap-1">
                  <div className="text-xs font-medium uppercase tracking-wider text-t3/70">
                    Kind
                  </div>
                  <div>
                    <Badge variant="secondary">{kindName}</Badge>
                  </div>
                </section>

                <section className="flex flex-col gap-1">
                  <div className="text-xs font-medium uppercase tracking-wider text-t3/70">
                    Visible to
                  </div>
                  <div className="flex flex-row flex-wrap gap-1.5">
                    {visibilityLabels(memory.visibility).map((label) => (
                      <Badge key={label} variant="secondary">
                        {label}
                      </Badge>
                    ))}
                  </div>
                </section>

                <section className="flex flex-col gap-1">
                  <div className="text-xs font-medium uppercase tracking-wider text-t3/70">
                    Content
                  </div>
                  <MarkdownView
                    value={memory.content}
                    projectId={projectId}
                    repoUrl={project?.repoUrl}
                    defaultBranch={project?.defaultBranch}
                    className="bg-tint/30 rounded-md border border-line/80 p-3 text-sm"
                  />
                </section>

                {"id" in memory ? (
                  <MemoryChangelog projectId={projectId} memoryId={memory.id} />
                ) : null}
              </div>
            </ScrollArea>
            {stage ? null : (
              <div className="shrink-0 border-t border-line px-4 py-3">
                <button type="button" className="btn btn-ghost" onClick={editInSettings}>
                  <Settings2 className="size-3.5" />
                  Edit in settings
                </button>
              </div>
            )}
          </>
        )}
      </RefDrawerContent>
    </Drawer>
  );
}
