"use client";

import type { ReactNode } from "react";
import { Search } from "lucide-react";
import { trpc } from "@/components/providers";
import {
  useMemoryLinkContext,
  type MemorySearchState,
  type RecordedMemorySearchHit,
} from "@/contexts/memory-link";
import { useProjectSlugs } from "@/contexts/project-slugs";
import { useRouteEntities } from "@/contexts/route-entities";
import { MemoryPreviewDrawer } from "@/components/memory-preview-drawer";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton, SkeletonStatus } from "@/components/ui/skeleton";

const drawerContentClass =
  "flex h-[100dvh] max-h-[100dvh] min-h-0 flex-col gap-0 rounded-none border-0 border-l border-[var(--line)] bg-[var(--content)] p-0 shadow-lg outline-none";

type OpenScopedMemory = (seq: number, scope: { projectId: string; stageId?: string }) => void;

/** The open scope of a hit: its project, and its stage when it is a staged version. */
function hitScope(projectId: string, stageId: string | null | undefined) {
  return stageId ? { projectId, stageId } : { projectId };
}

function StagedBadge() {
  return (
    <Badge variant="secondary" className="font-mono text-[0.6rem] px-1 py-0">
      staged
    </Badge>
  );
}

function searchHint(kind?: string, query?: string): string {
  const hintParts: string[] = [];
  if (kind) hintParts.push(`kind:${kind}`);
  if (query) hintParts.push(query);
  return hintParts.length > 0 ? hintParts.join(" ") : "(no filter)";
}

const resultCardClass =
  "group flex flex-col gap-1 rounded-md border border-line/50 px-3 py-2 text-left transition-colors cursor-pointer hover:bg-bubble/30 hover:border-line";

function SearchDrawerFrame({
  hint,
  onClose,
  children,
}: {
  hint: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Drawer
      direction="right"
      shouldScaleBackground={false}
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <DrawerContent className={drawerContentClass}>
        <DrawerHeader className="shrink-0 border-b border-line px-4 py-4 text-left">
          <DrawerTitle className="flex items-center gap-2">
            <Search className="size-4 text-t3" />
            <span>Memory search</span>
          </DrawerTitle>
          <DrawerDescription className="font-mono text-xs break-all">{hint}</DrawerDescription>
        </DrawerHeader>
        <ScrollArea className="min-h-0 flex-1 px-4 py-3">{children}</ScrollArea>
      </DrawerContent>
    </Drawer>
  );
}

/** The page the agent received, each hit opening in the project it came from. */
export function RecordedMemorySearchResults({
  hits,
  hostProjectId,
  onOpenMemory,
}: {
  hits: readonly RecordedMemorySearchHit[];
  hostProjectId?: string;
  onOpenMemory: OpenScopedMemory;
}) {
  const projects = useProjectSlugs();
  if (hits.length === 0) return <p className="text-xs text-t3">No results.</p>;
  return (
    <div className="flex flex-col gap-1.5">
      {hits.map((hit) => {
        const slug =
          hit.projectId === hostProjectId ? undefined : projects.get(hit.projectId)?.projectSlug;
        return (
          <button
            key={`${hit.projectId}:${String(hit.seq)}`}
            type="button"
            data-testid="memory-search-recorded-hit"
            onClick={() => {
              onOpenMemory(hit.seq, hitScope(hit.projectId, hit.stageId));
            }}
            className={resultCardClass}
          >
            <div className="flex items-center gap-2">
              <span className="font-mono text-[0.65rem] text-t3">
                {slug ? `${slug}#${String(hit.seq)}` : `#${String(hit.seq)}`}
              </span>
              {hit.staged ? <StagedBadge /> : null}
            </div>
            <span className="text-xs text-t1/80 group-hover:text-t1 transition-colors">
              {hit.description}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function MemorySearchDrawer({
  state,
  routeProjectId,
  onOpenMemory,
  onClose,
}: {
  state: MemorySearchState;
  routeProjectId?: string;
  onOpenMemory: OpenScopedMemory;
  onClose: () => void;
}) {
  const hint = searchHint(state.kind, state.query);
  if (state.recorded) {
    return (
      <SearchDrawerFrame hint={hint} onClose={onClose}>
        <RecordedMemorySearchResults
          hits={state.recorded}
          hostProjectId={state.hostProjectId}
          onOpenMemory={onOpenMemory}
        />
      </SearchDrawerFrame>
    );
  }
  if (state.unrecordedProjectSlug !== undefined) {
    return (
      <SearchDrawerFrame hint={hint} onClose={onClose}>
        <p className="text-xs text-t3" data-testid="memory-search-unrecorded">
          {unrecordedSearchCopy(state.unrecordedProjectSlug)}
        </p>
      </SearchDrawerFrame>
    );
  }
  const projectId = state.hostProjectId ?? routeProjectId;
  if (!projectId) return null;
  return (
    <ReplayedMemorySearch
      projectId={projectId}
      state={state}
      hint={hint}
      onOpenMemory={onOpenMemory}
      onClose={onClose}
    />
  );
}

export function unrecordedSearchCopy(projectSlug: string): string {
  return `Results of this search in ${projectSlug} weren't recorded.`;
}

function ReplayedMemorySearch({
  projectId,
  state,
  hint,
  onOpenMemory,
  onClose,
}: {
  projectId: string;
  state: MemorySearchState;
  hint: string;
  onOpenMemory: OpenScopedMemory;
  onClose: () => void;
}) {
  const { agentId, kind, query, limit, skip } = state;
  // No mode override: `searchAsAgent` falls through to the project's
  // configured `search_mode`, the ranker the agent's own search uses.
  const { data, isLoading } = trpc.memory.searchAsAgent.useQuery({
    projectId,
    agentId,
    kind,
    query,
    limit,
    skip,
  });
  const results = data?.memories ?? [];

  return (
    <SearchDrawerFrame hint={hint} onClose={onClose}>
      {isLoading ? (
        // Result cards: a kind/id line over a description line, each in
        // the card's own bordered box.
        <SkeletonStatus className="flex flex-col gap-1.5">
          {[64, 48, 72].map((width) => (
            <div
              key={width}
              className="flex flex-col gap-2 rounded-md border border-line/50 px-3 py-2"
            >
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-3" style={{ width: `${String(width)}%` }} />
            </div>
          ))}
        </SkeletonStatus>
      ) : results.length === 0 ? (
        <p className="text-xs text-t3">No results.</p>
      ) : (
        <div className="flex flex-col gap-1.5">
          {results.map((m) => (
            <button
              key={m.id}
              type="button"
              data-testid="memory-search-replayed-hit"
              onClick={() => {
                onOpenMemory(m.id, hitScope(projectId, m.stageId));
              }}
              className={resultCardClass}
            >
              <div className="flex items-center gap-2">
                <Badge variant="secondary" className="font-mono text-[0.6rem] px-1 py-0">
                  {m.kindName}
                </Badge>
                <span className="font-mono text-[0.65rem] text-t3">#{m.id}</span>
                {m.staged ? <StagedBadge /> : null}
              </div>
              <span className="text-xs text-t1/80 group-hover:text-t1 transition-colors">
                {m.description}
              </span>
              {m.matchedChunk ? (
                <span className="border-l border-line/60 pl-2 text-[0.7rem] italic text-t3">
                  ↳ matched: {m.matchedChunk}
                </span>
              ) : null}
            </button>
          ))}
        </div>
      )}
    </SearchDrawerFrame>
  );
}

export function MemoryLinkStack() {
  const { projectId: routeProjectId } = useRouteEntities();
  const ctx = useMemoryLinkContext();

  if (!ctx) return null;
  if (ctx.stack.length === 0 && ctx.searchState === null) return null;

  return (
    <>
      {ctx.searchState ? (
        <MemorySearchDrawer
          state={ctx.searchState}
          routeProjectId={routeProjectId}
          onOpenMemory={ctx.openMemoryLink}
          onClose={ctx.closeTop}
        />
      ) : null}
      {ctx.stack.map((target, i) => {
        const projectId = target.projectId ?? routeProjectId;
        if (!projectId) return null;
        return (
          <MemoryPreviewDrawer
            key={`${projectId}-${String(target.seq)}-${target.stageId ?? ""}-${String(i)}`}
            projectId={projectId}
            seq={target.seq}
            stageId={target.stageId}
            open
            onClose={ctx.closeTop}
          />
        );
      })}
    </>
  );
}
