"use client";

import { trpc } from "@/components/providers";
import { ResultBody } from "@/components/unc-ref/result-body";
import { ValidationFindingsBody, type FindingsSelection } from "@/components/validation-findings";

/**
 * Where a validation opens: a Result's review is the Code review section of
 * that Result's drawer, and a plan's is the findings drawer.
 *
 * Every entry point — a transcript validation row, a sidebar dot, a
 * canonical validation ref — addresses the pass, so which drawer it belongs
 * in is known only once the target resolves. The query is the one the
 * findings drawer runs for the same selection, so the handover reads it from
 * the cache rather than asking twice. Until it answers, the findings drawer's
 * own pending and error states stand in.
 */
export function ValidationRefBody({
  projectId,
  taskId,
  selection,
  focusFindingRef,
  onClose,
}: {
  projectId: string;
  taskId: string;
  selection: FindingsSelection;
  focusFindingRef: string | null;
  /** Closes this drawer once an owner decision lands. */
  onClose: () => void;
}) {
  const target = trpc.task.getValidationTarget.useQuery(
    {
      projectId,
      taskId,
      selector: selection,
    },
    { trpc: { abortOnUnmount: true } },
  ).data?.target;
  if (target?.kind === "result" && target.resultId !== null) {
    return (
      <ResultBody
        projectId={projectId}
        taskId={taskId}
        resultId={target.resultId}
        attemptId={target.attemptId}
        itemRef={null}
        review={{ selection, focusFindingRef }}
        onClose={onClose}
      />
    );
  }
  return (
    <ValidationFindingsBody
      projectId={projectId}
      taskId={taskId}
      selection={selection}
      focusFindingRef={focusFindingRef}
      onClose={onClose}
    />
  );
}
