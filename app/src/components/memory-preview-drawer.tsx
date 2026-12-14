"use client";

import { MemoryChangelog } from "@/components/memory-changelog";

import { useMemo } from "react";
import { Settings2 } from "lucide-react";
import { trpc } from "@/components/providers";
import { useSettingsModal } from "@/contexts/settings-modal";
import { Badge } from "@/components/ui/badge";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SkeletonRows } from "@/components/ui/skeleton";
import { MarkdownView } from "@/components/markdown-view";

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
// Changelog (read-only recent-changes list)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Drawer content class (matches the other read-only link-stack drawers)
// ---------------------------------------------------------------------------

const drawerContentClass =
  "flex h-[100dvh] max-h-[100dvh] min-h-0 flex-col gap-0 rounded-none border-0 border-l border-line bg-content p-0 shadow-lg outline-none";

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
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  const shared = trpc.memory.getBySeq.useQuery(
    { projectId, seq },
    { enabled: open && stageId === undefined },
  );
  const staged = trpc.memory.getStage.useQuery(
    { projectId, stageId: stageId ?? "" },
    { enabled: open && stageId !== undefined },
  );
  const memory = stageId === undefined ? shared.data : staged.data;
  const isLoading = stageId === undefined ? shared.isLoading : staged.isLoading;
  const stage = stageId === undefined ? null : (staged.data ?? null);
  const { data: kinds } = trpc.memory.kinds.useQuery({ projectId }, { enabled: open });

  const kindName = useMemo(
    () => (memory ? (kinds?.find((k) => k.id === memory.kindId)?.name ?? "—") : "—"),
    [memory, kinds],
  );

  const editInSettings = () => {
    onClose();
    openProjectSettings(projectId, "memories", { memoryId: String(seq) });
  };

  return (
    <Drawer
      direction="right"
      shouldScaleBackground={false}
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <DrawerContent className={drawerContentClass}>
        <DrawerHeader className="shrink-0 border-b border-line px-4 py-4 text-left">
          <DrawerTitle className="flex items-center gap-2">
            <span>Memory #{String(seq)}</span>
            {stage ? (
              <Badge variant="secondary" data-testid="memory-preview-staged">
                {stage.status === "pending" ? "staged" : `staged · ${stage.status}`}
              </Badge>
            ) : null}
          </DrawerTitle>
          <DrawerDescription>
            {stage ? STAGE_OP_COPY[stage.op] : "Read-only preview."}
          </DrawerDescription>
        </DrawerHeader>
        {memory ? (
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
                    Description
                  </div>
                  <p className="whitespace-pre-wrap">{memory.description}</p>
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

                {"readOnly" in memory && memory.readOnly ? (
                  <section className="flex flex-col gap-1">
                    <div className="text-xs font-medium uppercase tracking-wider text-t3/70">
                      Injection
                    </div>
                    <p className="text-xs text-t3">Injected into all agent prompts.</p>
                  </section>
                ) : null}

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
        ) : isLoading ? (
          <SkeletonRows className="gap-3 p-4" rowClassName="h-4" />
        ) : (
          <div className="flex flex-1 items-center justify-center">
            <p className="text-xs text-t3">Memory not found</p>
          </div>
        )}
      </DrawerContent>
    </Drawer>
  );
}
