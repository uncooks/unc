"use client";

import { useMemo, useState, type Ref } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { wasClientQueryFetched } from "@/lib/client-cache/query-state";
import { FindingReadinessProvider, validationTargetConfirmed } from "@/contexts/finding-readiness";
import { trpc } from "@/components/providers";
import { RefDrawerContent } from "@/components/ref-header/ref-drawer-content";
import { RefHeader } from "@/components/ref-header/ref-header";
import { useProjectSlug } from "@/contexts/project-slugs";
import { formatValidationRef } from "@/lib/unc-ref";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  RefDrawerState,
  UNC_REF_DRAWER_CONTENT_CLASS,
  useRefQueryState,
} from "@/components/unc-ref-state";
import { MarkdownView } from "@/components/markdown-view";
import { ValidationReport, type ReportFinding } from "@/components/validation-report";
import { findingState } from "@/lib/validation-finding-state";
import { validationRowSummary } from "@/lib/validation-row-summary";
import type { ValidationStatus } from "@/server/db/schema";
import type { FindingNote } from "@/server/engine/findings";

// ---------------------------------------------------------------------------
// Validation findings — one target's report across every pass that reviewed it.
//
// A pass picker, the same select the Result drawer uses for attempts: a pass
// shows what that pass returned — its summary and its own findings; `All
// passes` is the target's findings collapsed by lineage (a
// re-verified finding shows once, as its newest successor). Closed findings
// fold behind an `N closed` row: what is still open is the question a reader
// usually arrives with. The chat row, the plan drawer's
// chips, the Validate controls and the sidebar dots all open it, on one pass
// or on `All passes`: a plan's in the findings drawer, a Result's as the Code
// review section of its Result drawer.
// ---------------------------------------------------------------------------

/** What to open on: a pass, or a target (`All passes`). */
export type FindingsSelection =
  | { validationId: string }
  | { kind: "plan"; planId: string }
  | { kind: "result"; attemptId: string | null };

/**
 * What the report says about the pass picked, when its findings do not say it
 * themselves. A completed pass needs no line: the picker names the pass, and
 * its summary and findings are the report.
 *
 * All states are reachable: the picker lists every pass on the target,
 * so an errored or cancelled pass must not be described as still running.
 */
function validationStatusLine(status: ValidationStatus): string | null {
  switch (status) {
    case "completed":
      return null;
    case "errored":
      return "This pass errored before it reported findings.";
    case "cancelled":
      return "This pass was cancelled before it reported findings.";
    case "running":
      return "Validation in progress…";
    case "queued":
      return "Waiting for a validator to start.";
    case "unavailable":
      return "A validator was unavailable for this pass.";
  }
}

export type TargetFinding = Omit<ReportFinding, "decision" | "note"> & {
  id: string;
  note: FindingNote | null;
  status: "open" | "closed";
  closedReason: Parameters<typeof findingState>[0]["closedReason"];
  decision: Parameters<typeof findingState>[0]["decision"];
  decisionStatus: Parameters<typeof findingState>[0]["decisionStatus"];
  proposal: string | null;
  /** The coordinator's choices on an escalation; empty otherwise. */
  options: string[];
};

/** The drawer's rows carry the owner's controls for a finding waiting on them. */
export function withState(findings: readonly TargetFinding[]): ReportFinding[] {
  return findings.map((finding) => {
    const state = findingState(finding);
    return {
      ref: finding.ref,
      severity: finding.severity,
      title: finding.title,
      detail: finding.detail,
      path: finding.path,
      state,
      note: finding.note,
      decision:
        state === "pending_decision"
          ? {
              findingId: finding.id,
              type: state,
              proposal: finding.proposal,
              options: finding.options,
            }
          : null,
    };
  });
}

/**
 * `3 open`, `1 decision`, `2 closed` — the sidebar row's reading of the same
 * target, so the drawer's header and the row that opened it never disagree.
 * The findings under it are the breakdown; the header states one thing.
 */
function targetSummary(findings: readonly TargetFinding[]): string {
  const summary = validationRowSummary({
    findings,
    running: false,
    completed: true,
    outlook: null,
  });
  return summary.primary?.text ?? "";
}

/**
 * One target's findings state, for every surface that shows them: the
 * findings drawer and the Code review section of the Result drawer.
 *
 * `task.snapshot` deliberately omits `validations.result` (it would put every
 * findings body of every pass on the wire), so this resolves the one target it
 * is showing via `task.getValidationTarget`.
 *
 * A ref that names one finding travels as the surfaces' own `focusFindingRef`
 * rather than inside `selection`: the selector union is `.strict()`, so an
 * extended `{validationId, findingRef}` object reaches tRPC as an input error
 * and the ref opens a failure instead of its row.
 */
export function useValidationFindings({
  projectId,
  taskId,
  selection,
}: {
  projectId: string;
  taskId: string;
  selection: FindingsSelection;
}) {
  // Read repo and branch from the target task rather than taking them from a
  // host: a ref can name a validation on a task other than the route's, and
  // the file links have to describe THAT task.
  const { data: taskMeta } = trpc.task.taskMetaSlice.useQuery({ projectId, taskId });
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  const repoUrl = project?.repoUrl;
  const defaultBranch = taskMeta?.task.baseBranch ?? project?.defaultBranch;
  const targetInput = { projectId, taskId, selector: selection };
  const targetQuery = trpc.task.getValidationTarget.useQuery(targetInput, {
    trpc: { abortOnUnmount: true },
  });
  const queryClient = useQueryClient();
  const fetchedInDocument = wasClientQueryFetched(
    queryClient,
    getQueryKey(trpc.task.getValidationTarget, targetInput, "query"),
  );
  const utils = trpc.useUtils();
  const { state, retry } = useRefQueryState(targetQuery, {
    reset: () => {
      void utils.task.getValidationTarget.reset(targetInput);
    },
  });
  const target = targetQuery.data ?? null;
  // The tab the user picked, if any; otherwise the pass the surface was opened
  // on, else `All passes`. Keyed by selection so a new one re-derives it.
  const [pickedTab, setPickedTab] = useState<{ selectionKey: string; tab: string } | null>(null);
  const selectionKey = JSON.stringify(selection);
  const activeTab =
    pickedTab?.selectionKey === selectionKey
      ? pickedTab.tab
      : (target?.selectedValidationId ?? "all");
  const activePass = target?.passes.find((pass) => pass.id === activeTab) ?? null;
  const allFindings = useMemo(() => (target ? withState(target.all) : []), [target]);
  const passFindings = useMemo(
    () => (activePass ? withState(activePass.findings) : []),
    [activePass],
  );
  return {
    state,
    retry,
    target,
    resultReviewLabel:
      taskMeta?.task.deliveryCode === "not_required" ? "Result review" : "Code review",
    confirmed: validationTargetConfirmed(targetQuery, fetchedInDocument),
    activeTab,
    pickTab: (tab: string) => {
      setPickedTab({ selectionKey, tab });
    },
    report: {
      activePass,
      // `All passes` reads the newest pass's summary — the last word on the
      // target — over the findings of every pass.
      summary: activePass
        ? activePass.summary
        : ([...(target?.passes ?? [])].reverse().find((pass) => pass.summary)?.summary ?? null),
      findings: activePass ? passFindings : allFindings,
      repoUrl,
      defaultBranch,
    },
  };
}

type ValidationFindingsState = ReturnType<typeof useValidationFindings>;

/** The pass picker: `All passes`, then every pass newest first. */
function FindingsPassSelect({ findings }: { findings: ValidationFindingsState }) {
  const { target, activeTab, pickTab } = findings;
  if (!target || target.passes.length === 0) return null;
  const passLabel = (id: string) => {
    const pass = target.passes.find((candidate) => candidate.id === id);
    return pass ? `Pass ${String(pass.attempt)}` : "All passes";
  };
  return (
    <Select
      value={activeTab}
      onValueChange={(value) => {
        if (value) pickTab(value);
      }}
    >
      <SelectTrigger aria-label="Validation pass" data-testid="findings-pass-select">
        <SelectValue>{(value: string | null) => passLabel(value ?? activeTab)}</SelectValue>
      </SelectTrigger>
      <SelectContent align="end">
        <SelectItem value="all" data-testid="findings-pass-all">
          All passes
        </SelectItem>
        {[...target.passes].reverse().map((pass) => (
          <SelectItem
            key={pass.id}
            value={pass.id}
            data-testid={`findings-pass-${String(pass.attempt)}`}
          >
            <span>Pass {String(pass.attempt)}</span>
            {pass.purpose === "reverify" ? <span className="text-t3">re-verification</span> : null}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** The active tab's report: how the pass ended when it did not complete, the
 *  validator's summary, then what it found. */
function FindingsReport({
  findings,
  projectId,
  taskId,
  focusFindingRef,
  onClose,
}: {
  findings: ValidationFindingsState;
  projectId: string;
  taskId: string;
  focusFindingRef?: string | null;
  onClose?: () => void;
}) {
  const { report, target } = findings;
  const { activePass } = report;
  const statusLine = activePass ? validationStatusLine(activePass.status) : null;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {statusLine ? <p className="text-t3">{statusLine}</p> : null}
      {/* The validator's summary reads as the transcript row renders it: the
          same prose the submission above it is set in. */}
      {report.summary ? (
        <MarkdownView
          className="text-15 text-t1"
          value={report.summary}
          projectId={projectId}
          taskId={taskId}
          repoUrl={report.repoUrl}
          defaultBranch={report.defaultBranch}
        />
      ) : null}
      {report.findings.length > 0 ? (
        // The Result items' card: radius 12 around 4px of air, the rows'
        // radius 8 concentric inside it.
        <div className="min-w-0 rounded-12 border border-line p-1">
          <FindingReadinessProvider value={findings.confirmed}>
            <ValidationReport
              key={activePass?.id ?? "all"}
              density="full"
              summary={null}
              findings={report.findings}
              highlightRef={focusFindingRef}
              projectId={projectId}
              taskId={taskId}
              canActOnFindings={target?.target.canActOnFindings ?? false}
              repoUrl={report.repoUrl}
              defaultBranch={report.defaultBranch}
              foldClosed
              framed
              onClose={onClose}
            />
          </FindingReadinessProvider>
        </div>
      ) : report.summary ? null : (
        <p className="text-t3">No findings.</p>
      )}
    </div>
  );
}

/**
 * A Result's code review, inline in its drawer: the same tabs, filter and
 * report the findings drawer shows, under a section heading instead of a
 * drawer header. The review is scoped to the whole Result, not one attempt —
 * a later attempt's pass resolves findings an earlier one reported.
 */
export function ValidationFindingsSection({
  projectId,
  taskId,
  selection,
  focusFindingRef,
  onClose,
  sectionRef,
}: {
  projectId: string;
  taskId: string;
  selection: FindingsSelection;
  focusFindingRef?: string | null;
  /** Closes the drawer this sits in once an owner decision lands. Absent inline. */
  onClose?: () => void;
  sectionRef?: Ref<HTMLElement>;
}) {
  const findings = useValidationFindings({ projectId, taskId, selection });
  // Nothing ran and nothing is coming: a Result without a review has no
  // section, rather than an empty one.
  if (findings.state === "ready" && (findings.target?.passes.length ?? 0) === 0) return null;
  return (
    <section
      ref={sectionRef}
      className="scroll-mt-4 flex min-w-0 flex-col gap-3"
      aria-label={findings.resultReviewLabel}
      data-testid="result-code-review"
    >
      {/* The drawer's section header: the heading on the left, the section's
          one control on the right. The row is as tall as the heading's line;
          the 32px select hangs over it rather than growing it, so every
          section header shares one height and one gap to its content. No
          reading beside the heading: the open findings are the rows, and the
          closed ones are counted by their fold. */}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h2 className="shead">{findings.resultReviewLabel}</h2>
        <div className="-my-1.5">
          <FindingsPassSelect findings={findings} />
        </div>
      </div>
      {findings.state !== "ready" || !findings.target ? (
        <RefDrawerState
          state={findings.state === "ready" ? "missing" : findings.state}
          label="This review"
          missingText="Review not found"
          onRetry={findings.retry}
        />
      ) : (
        <FindingsReport
          findings={findings}
          projectId={projectId}
          taskId={taskId}
          focusFindingRef={focusFindingRef}
          onClose={onClose}
        />
      )}
    </section>
  );
}

/** The findings drawer: a plan's validation, or a validation ref that names
 *  no Result (the ref body hands Result targets to the Result drawer). */
export function ValidationFindingsBody({
  projectId,
  taskId,
  selection,
  focusFindingRef,
  onClose,
}: {
  projectId: string;
  taskId: string;
  selection: FindingsSelection;
  /** The finding a ref named: opens the closed fold when it is in it, and
   *  marks the row. */
  focusFindingRef?: string | null;
  /** Closes this drawer once an owner decision lands. */
  onClose?: () => void;
}) {
  const findings = useValidationFindings({ projectId, taskId, selection });
  const { state, retry, target } = findings;
  const slug = useProjectSlug(projectId);

  // `task.getValidationTarget` is the second hop, and it fails on its own terms:
  // the pass can be deleted between the resolver's answer and this read, and the
  // request can hang. Rendering `Loading…` for everything but `ready` made both
  // of those a spinner nothing ever clears.
  if (state !== "ready" || !target) {
    return (
      <RefDrawerContent
        className={UNC_REF_DRAWER_CONTENT_CLASS}
        header={<RefHeader surface="drawer" kind="validation" kindLabel="Validation" />}
      >
        <RefDrawerState
          state={state === "ready" ? "missing" : state}
          label={focusFindingRef ?? "This validation"}
          missingText="Validation not found"
          onRetry={retry}
        />
      </RefDrawerContent>
    );
  }

  const header = (
    <RefHeader
      surface="drawer"
      kind="validation"
      kindLabel={target.target.kind === "result" ? findings.resultReviewLabel : "Plan validation"}
      // The selected pass's own ref. "All passes" names no single pass, so it
      // shows no ref even when the drawer was opened from one pass's href.
      refValue={
        findings.report.activePass
          ? slug
            ? formatValidationRef(slug, findings.report.activePass.number)
            : undefined
          : null
      }
      facts={
        <>
          {findings.report.activePass ? null : <span>All passes</span>}
          <span>{targetSummary(target.all)}</span>
        </>
      }
      // The pass picker changes WHAT the drawer shows, so it is a view control.
      viewControls={<FindingsPassSelect findings={findings} />}
    />
  );
  return (
    <RefDrawerContent className={UNC_REF_DRAWER_CONTENT_CLASS} header={header}>
      <ScrollArea className="min-h-0 flex-1 px-4 py-4">
        <FindingsReport
          findings={findings}
          projectId={projectId}
          taskId={taskId}
          focusFindingRef={focusFindingRef}
          onClose={onClose}
        />
      </ScrollArea>
    </RefDrawerContent>
  );
}
