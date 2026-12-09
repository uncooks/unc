"use client";

import { useState } from "react";
import { trpc } from "@/components/providers";
import { CopyableRef } from "@/components/copyable-ref";
import {
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { ResultTaskAttemptView } from "@/server/engine/results/task-view";
import { ResultPanel, type ResultReviewFocus } from "@/components/result-panel";
import { resultAttemptChip, resultPublishPollInterval } from "@/lib/result-status";
import {
  RefDrawerState,
  UNC_REF_DRAWER_CONTENT_CLASS,
  useRefQueryState,
} from "@/components/unc-ref-state";
import { useNormalizedTaskSnapshot } from "@/hooks/use-task-entity-cache";
import { useTaskHeavySlices } from "@/hooks/use-task-heavy-slices";

const RESULT_BODY_SLICES = ["results"] as const;

/**
 * The Result body, in the standard right drawer every other entity kind
 * uses. It owns a bounded scroller (the panel's decision footer scrolls with
 * its content — nothing is pinned below), and the drawer's built-in expand
 * toggle widens it when the item rows need the room.
 *
 * It reads the named Result through `project.getResultView` rather than the
 * task's slice: the slice carries only the newest open Result and the winning
 * accepted one, so a ref to a cancelled Result or an accepted one that lost has
 * nothing to read there.
 */
export function ResultBody({
  projectId,
  taskId,
  resultId,
  attemptId,
  itemRef,
  review = null,
  onClose,
}: {
  projectId: string;
  taskId: string;
  resultId: string;
  attemptId: string | null;
  itemRef: string | null;
  /** Opened on the code review — from a validation row, a sidebar dot or a
   *  validation ref: the section to scroll to and the pass or finding named. */
  review?: ResultReviewFocus | null;
  /** Closes this drawer once a review decision lands. */
  onClose?: () => void;
}) {
  const view = trpc.project.getResultView.useQuery(
    { projectId, resultId },
    { refetchInterval: (query) => resultPublishPollInterval([query.state.data]) },
  );
  const snapshotQuery = useNormalizedTaskSnapshot({ projectId, taskId });
  const slices = useTaskHeavySlices({
    projectId,
    taskId,
    snapshot: snapshotQuery.data,
    slices: RESULT_BODY_SLICES,
  });
  const utils = trpc.useUtils();
  const { state, retry } = useRefQueryState(view, {
    reset: () => {
      void utils.project.getResultView.reset({ projectId, resultId });
    },
  });
  const result = view.data ?? null;
  // The review assignment belongs to the task's CURRENT Result. Any other one
  // is history, and history is read-only.
  const isCurrent = result !== null && result.id === slices.data?.currentResult?.id;
  // Which attempt is on screen. Held here because the header states it.
  //
  // Null until the reader picks one, so the ref's own `attemptId` leads and a
  // deep link to an older attempt opens on it. A pick is remembered against
  // the Result's current attempt: once a NEW attempt is submitted the Result
  // has moved on, and the drawer follows it rather than pinning the reader to
  // the one they were looking at.
  const [chosen, setChosen] = useState<{
    currentAttemptId: string | null;
    attemptId: string;
  } | null>(null);
  const selectedAttemptId =
    chosen && chosen.currentAttemptId === result?.currentAttemptId
      ? chosen.attemptId
      : (attemptId ?? result?.currentAttemptId ?? null);
  const attempt =
    result?.attempts.find((item) => item.id === selectedAttemptId) ?? result?.attempts.at(-1);
  // The ref names an attempt this copy of the Result lacks: the copy predates
  // it. Wait for the refetch instead of showing another attempt meanwhile.
  const awaitingAttempt =
    result !== null &&
    view.isFetching &&
    selectedAttemptId !== null &&
    !result.attempts.some((item) => item.id === selectedAttemptId);

  if (state !== "ready" || !result || awaitingAttempt) {
    return (
      <DrawerContent className={UNC_REF_DRAWER_CONTENT_CLASS}>
        <DrawerHeader>
          <DrawerTitle>Result</DrawerTitle>
        </DrawerHeader>
        <RefDrawerState
          state={awaitingAttempt ? "loading" : state === "ready" ? "missing" : state}
          label="This Result"
          missingText="Result not found"
          onRetry={retry}
        />
      </DrawerContent>
    );
  }

  if (!attempt) {
    return (
      <DrawerContent className={UNC_REF_DRAWER_CONTENT_CLASS}>
        <DrawerHeader>
          <DrawerTitle>Result</DrawerTitle>
        </DrawerHeader>
        <RefDrawerState
          state="missing"
          label="This Result"
          missingText="No Result attempt"
          onRetry={retry}
        />
      </DrawerContent>
    );
  }

  const chip = resultAttemptChip(attempt);
  return (
    <DrawerContent
      className={UNC_REF_DRAWER_CONTENT_CLASS}
      // The attempt picker changes WHAT the drawer shows, so it rides in the
      // expand button's cluster, as the findings drawer's pass picker does.
      expandControls={
        result.attempts.length > 1 ? (
          <ResultAttemptSelect
            attempts={result.attempts}
            selectedId={attempt.id}
            onSelect={(id) => {
              setChosen({ currentAttemptId: result.currentAttemptId, attemptId: id });
            }}
          />
        ) : undefined
      }
    >
      {/* The drawer's own header, like every other entity body: the kind as
          the title, and the identity plus standing as the description. The
          canonical Result ref already identifies the attempt by its suffix, so
          an extra attempt-number line would repeat what the picker says. The chip comes from the same function the transcript card uses,
          so the two surfaces cannot call one attempt two things. */}
      {/* Right padding reserves the overlaid attempt picker where it is
          overlaid; below `@2xl` it is a row of its own. */}
      <DrawerHeader className={result.attempts.length > 1 ? "@2xl/drawer:pr-56" : undefined}>
        <DrawerTitle>Result</DrawerTitle>
        <DrawerDescription className="flex flex-wrap items-center gap-2">
          <CopyableRef value={attempt.ref} />
          <span className={chip.className}>{chip.label}</span>
        </DrawerDescription>
      </DrawerHeader>
      <ScrollArea className="min-h-0 flex-1 px-4 pb-4" data-testid="result-drawer-scroll">
        <ResultPanel
          projectId={projectId}
          taskId={taskId}
          result={result}
          attempt={attempt}
          reviewTarget={isCurrent ? slices.data?.resultReviewTarget : null}
          readOnly={!isCurrent}
          focusItemRef={itemRef}
          review={review}
          onClose={onClose}
        />
      </ScrollArea>
    </DrawerContent>
  );
}

/**
 * `Attempt 8 of 9 ⌄` — the same select the code review uses for its passes.
 * The list runs newest first, each attempt with the standing its chip shows.
 */
function ResultAttemptSelect({
  attempts,
  selectedId,
  onSelect,
}: {
  attempts: readonly ResultTaskAttemptView[];
  selectedId: string;
  onSelect: (attemptId: string) => void;
}) {
  const label = (id: string) =>
    `Attempt ${String(attempts.find((item) => item.id === id)?.number ?? "")} of ${String(attempts.length)}`;
  return (
    <Select
      value={selectedId}
      onValueChange={(value) => {
        if (value) onSelect(value);
      }}
    >
      <SelectTrigger aria-label="Result attempt" data-testid="result-attempt-switcher">
        <SelectValue>{(value: string | null) => label(value ?? selectedId)}</SelectValue>
      </SelectTrigger>
      <SelectContent align="end">
        {[...attempts].reverse().map((item) => {
          const chip = resultAttemptChip(item);
          return (
            <SelectItem
              key={item.id}
              value={item.id}
              data-testid={`result-attempt-${String(item.number)}`}
            >
              <span>Attempt {String(item.number)}</span>
              <span className={chip.className}>{chip.label}</span>
            </SelectItem>
          );
        })}
      </SelectContent>
    </Select>
  );
}
