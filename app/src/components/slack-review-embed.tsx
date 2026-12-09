"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Check, ChevronRight, Send, Upload } from "lucide-react";

import { errorDetail } from "@/lib/error-text";
import { CSPProvider } from "@base-ui/react/csp-provider";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";

import { DocumentScalarChanges } from "@/components/document-scalar-changes";
import { MarkdownDiff, type MarkdownDiffOutcome } from "@/components/markdown-diff";
import { RefIconSprite } from "@/components/ref-icon-sprite";
import { ResultItemList, ResultItemRow } from "@/components/result-item-list";
import {
  SLACK_REVIEW_EXPIRED_COPY,
  SlackReviewEmbedMessage,
} from "@/components/slack-review-embed-message";
import type { ResultDocumentPublicationRef } from "@/server/db/json-types";
import type {
  SlackReviewPublicationChoiceJson,
  SlackReviewPublicationRequest,
} from "@/server/integrations/slack/review-capability";
import {
  ResultPublicationConfirmation,
  publicationChoiceKey,
  publicationChoiceExpiresAt,
} from "@/components/result-publication-confirmation";
import {
  PublicationManagementControls,
  publicationManagementReviews,
  type PublicationManagementAction,
} from "@/components/result-publication-controls";
import { Button } from "@/components/ui/button";
import { SplitButton } from "@/components/ui/split-button";
import { SurfaceNoteField } from "@/components/comments/surface-note-field";
import { DOCUMENT_DIFF_NO_CHANGES_COPY } from "@/lib/document-diff-copy";
import { SLACK_REVIEW_STATUS_LABELS } from "@/lib/result-card-labels";
import { cn } from "@/lib/utils";
import { renderEmbedMarkdownToHtml } from "@/lib/markdown-render";
import { ResultItemLineBody } from "@/components/result-item-line-body";
import "./milkdown-editor.css";
import { jsonValueSchema, type JsonValue } from "@/lib/json-value";
import type { MemberResultDecision } from "@/server/engine/results/member-decision";
import type {
  SlackReviewDecisionResult,
  SlackReviewViewJson,
} from "@/server/integrations/slack/review-capability";

const VIEW_PATH = "/api/embed/slack/result";
const DECISION_PATH = "/api/embed/slack/result/decision";
const PUBLICATION_PATH = "/api/embed/slack/result/publication";
const POLL_MS = 5_000;
const SEND_FAILED_COPY = "Couldn't send. Try again.";
const CONFLICT_COPY = "This Result changed. The page shows its current state.";
const UNAVAILABLE_DIFF_COPY = "This document change can't be shown.";
const NO_VISIBLE_BODY_CHANGE_COPY = "No visible changes in the body.";
const REFRESH_FAILED_COPY = "Couldn't refresh.";
const REFRESH_RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;

const publicationChoiceJsonSchema: z.ZodType<SlackReviewPublicationChoiceJson> = z.strictObject({
  documentPublication: z.strictObject({
    provider: z.string().min(1).max(64),
    requestId: z.uuid(),
  }),
  label: z.string(),
  confirmationCopyVersion: z.string(),
  expiresAt: z.string().refine((value) => Number.isFinite(Date.parse(value))),
  requiresConfirmation: z.boolean(),
  confirmationText: z.string().min(1),
  documents: z.array(z.strictObject({ documentId: z.string(), title: z.string() })),
});

type Item = SlackReviewViewJson["items"][number];
type Review = SlackReviewViewJson["reviews"][number];

const REVIEW_LABELS: Record<Review["decision"], string> = {
  accept: "Accepted",
  changes_requested: "Rejected",
  member_completion: "Completed",
  member_override: "Accepted with override",
  provider_merge: "Merged",
  provider_close: "Closed",
};

/**
 * One line under the header once the attempt is decided: the decision, who
 * made it, and whether this page's Reject sent its note, e.g. "Rejected by
 * Ada, feedback sent". Null while undecided.
 */
export function slackReviewOutcomeLine(
  latest: Pick<Review, "decision" | "actor"> | undefined,
  sentRejection: boolean,
): string | null {
  if (!latest && !sentRejection) return null;
  const decided = latest
    ? `${REVIEW_LABELS[latest.decision]} by ${latest.actor}`
    : REVIEW_LABELS.changes_requested;
  if (!sentRejection || (latest && latest.decision !== "changes_requested")) return decided;
  return `${decided}, feedback sent`;
}

export interface SlackReviewActionLayout {
  /** The primary button's decision, or null for none. */
  primary: "accept_and_publish" | "accept" | "approve" | null;
  /** "Accept (library only)" in the primary's menu. */
  acceptInMenu: boolean;
  reject: boolean;
}

/**
 * Buttons follow the Slack card, and each is drawn only when the server allows
 * its decision: Publish (`accept_and_publish`) with Accept (library only) in
 * its menu, or plain Accept, plus Reject (`request_changes`).
 */
export function slackReviewActionLayout(
  allowed: readonly MemberResultDecision[],
): SlackReviewActionLayout {
  const accept = allowed.includes("accept");
  const publish = allowed.includes("accept_and_publish");
  return {
    primary: allowed.includes("approve")
      ? "approve"
      : publish
        ? "accept_and_publish"
        : accept
          ? "accept"
          : null,
    acceptInMenu: publish && accept,
    reject: allowed.includes("request_changes"),
  };
}

export function SlackReviewActions({
  allowed,
  pending,
  rejectOpen,
  onDecide,
  onToggleReject,
}: {
  allowed: readonly MemberResultDecision[];
  pending: MemberResultDecision | null;
  rejectOpen: boolean;
  onDecide: (decision: "approve" | "accept" | "accept_and_publish") => void;
  onToggleReject: () => void;
}) {
  const layout = slackReviewActionLayout(allowed);
  const busy = pending !== null;
  return (
    <div
      className="flex flex-wrap items-center justify-end gap-2"
      data-testid="slack-review-actions"
    >
      {layout.reject ? (
        <Button
          variant="outline"
          disabled={busy}
          aria-expanded={rejectOpen}
          onClick={onToggleReject}
          data-testid="slack-review-reject"
        >
          Request changes
        </Button>
      ) : null}
      {layout.primary === "accept_and_publish" ? (
        <SplitButton
          variant="outline"
          tone="attention"
          primaryLabel="Publish"
          primaryIcon={Upload}
          onPrimary={() => {
            onDecide("accept_and_publish");
          }}
          items={
            layout.acceptInMenu
              ? [
                  {
                    key: "accept",
                    label: "Accept (library only)",
                    icon: Check,
                    onSelect: () => {
                      onDecide("accept");
                    },
                    testId: "slack-review-accept-library",
                  },
                ]
              : []
          }
          primaryPending={pending === "accept_and_publish"}
          primaryDisabled={busy}
          menuPending={pending === "accept"}
          testIdPrefix="slack-review-publish"
        />
      ) : null}
      {layout.primary === "accept" || layout.primary === "approve" ? (
        <Button
          variant="outline"
          className="btn-attention"
          disabled={busy}
          onClick={() => {
            onDecide(layout.primary === "approve" ? "approve" : "accept");
          }}
          data-testid={
            layout.primary === "approve" ? "slack-review-approve" : "slack-review-accept"
          }
        >
          <PendingIcon pending={pending === layout.primary} icon={Check} />
          {layout.primary === "approve" ? "Approve" : "Accept"}
        </Button>
      ) : null}
    </div>
  );
}

type Outcome = SlackReviewDecisionResult["outcome"];

const OUTCOME_VIEW: Record<
  Outcome,
  { status: SlackReviewViewJson["status"]; state: SlackReviewViewJson["attempt"]["state"] | null }
> = {
  accepted: { status: "accepted", state: "accepted" },
  approved: { status: "approved_awaiting_goal", state: null },
  changes_requested: { status: "changes_requested", state: "changes_requested" },
  // Acceptance waits on provider documents; the attempt stays submitted until then.
  document_application_pending: { status: "document_application_pending", state: null },
};

function isOutcome(value: string | undefined): value is Outcome {
  return typeof value === "string" && Object.hasOwn(OUTCOME_VIEW, value);
}

/**
 * The view right after a committed decision, before the server view arrives:
 * no actions, and the status the outcome implies.
 */
export function applySlackReviewOutcome(
  view: SlackReviewViewJson,
  outcome: Outcome,
): SlackReviewViewJson {
  const next = OUTCOME_VIEW[outcome];
  return {
    ...view,
    status: next.status,
    attempt: next.state ? { ...view.attempt, state: next.state } : view.attempt,
    allowedActions: [],
  };
}

/** The decision's outcome from its response, or the one the decision implies. */
function decisionOutcome(
  decision: MemberResultDecision,
  body: Partial<SlackReviewDecisionResult> | null,
): Outcome {
  if (isOutcome(body?.outcome)) return body.outcome;
  return decision === "approve"
    ? "approved"
    : decision === "request_changes"
      ? "changes_requested"
      : "accepted";
}

/** Wait before the next refresh after `failures` failed ones in a row. */
export function slackReviewRefreshDelay(failures: number): number {
  return REFRESH_RETRY_MS[Math.min(Math.max(failures, 1), REFRESH_RETRY_MS.length) - 1] ?? 30_000;
}

function isDocumentItem(item: Item): boolean {
  return item.type === "document_proposal" || item.type === "document_revision";
}

function itemLineBody(item: Item) {
  return (
    <ResultItemLineBody
      title={item.title}
      typeLabel={item.typeLabel}
      code={item.code}
      sourceUnavailable={item.sourceUnavailable}
      publishStatus={item.publishStatus}
    />
  );
}

/**
 * A document item: the web Result card's line, collapsed. Expanded, it shows
 * what changed: the title and kind inline, an edited body as its changed
 * blocks only, a new document in full.
 */
function EmbedDocumentLine({ item, nested }: { item: Item; nested: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-testid="slack-review-item" data-expanded={open ? "true" : undefined}>
      <ResultItemRow
        action={{
          kind: "button",
          expanded: open,
          onClick: () => {
            setOpen((value) => !value);
          },
        }}
        nested={nested}
        testId="slack-review-item-toggle"
      >
        <span className="flex min-w-0 items-start gap-1.5">
          <ChevronRight
            aria-hidden
            className={cn(
              "mt-0.5 size-3.5 shrink-0 text-t3 transition-transform",
              open && "rotate-90",
            )}
          />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">{itemLineBody(item)}</span>
        </span>
      </ResultItemRow>
      {open ? <SlackReviewDocumentChanges item={item} nested={nested} /> : null}
    </div>
  );
}

/** The expanded document line: what changed, as the reader sees it. */
export function SlackReviewDocumentChanges({ item, nested }: { item: Item; nested: boolean }) {
  const [outcome, setOutcome] = useState<MarkdownDiffOutcome | null>(null);
  const diff = item.diff;
  const bodyField = diff?.fields.find((field) => field.field === "body");
  return (
    <div
      className={cn("min-w-0 space-y-3 pt-1 pr-2 pb-3", nested ? "pl-12" : "pl-7.5")}
      data-testid="slack-review-document-changes"
    >
      {diff === null ? (
        <p className="text-12 text-t3">{UNAVAILABLE_DIFF_COPY}</p>
      ) : diff.from === null ? (
        <div
          className="md-prose text-sm text-t1"
          data-testid="slack-review-document-body"
          // markdown-it with `html: false`: author HTML is escaped, never parsed.
          dangerouslySetInnerHTML={{ __html: renderEmbedMarkdownToHtml(diff.to.body) }}
        />
      ) : diff.fields.length === 0 ? (
        <p className="text-12 text-t3" data-testid="document-diff-no-changes">
          {DOCUMENT_DIFF_NO_CHANGES_COPY}
        </p>
      ) : (
        <>
          <DocumentScalarChanges fields={diff.fields} />
          {!bodyField ? null : outcome === "no_visible_change" ? (
            <p className="text-12 text-t3" data-testid="slack-review-no-visible-change">
              {NO_VISIBLE_BODY_CHANGE_COPY}
            </p>
          ) : (
            <div data-testid="slack-review-document-diff">
              <MarkdownDiff
                oldContent={bodyField.before}
                newContent={bodyField.after}
                policy="embed"
                changedOnly
                onOutcome={setOutcome}
              />
            </div>
          )}
        </>
      )}
      {item.canvasUrl && item.publishStatus === "published" ? (
        <a
          href={item.canvasUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="text-12 text-link underline"
          data-testid="slack-review-open-canvas"
        >
          Open Canvas
        </a>
      ) : null}
    </div>
  );
}

/**
 * The Slack details panel review page. Its only authority is the capability
 * token, sent as a Bearer header to the embed API. It reads no cookies, uses no
 * storage, and renders document content only as text and diff lines.
 */
export function SlackReviewEmbed({
  token,
  nonce,
  initialView,
}: {
  token: string;
  nonce: string;
  initialView: SlackReviewViewJson;
}) {
  const [view, setView] = useState(initialView);
  const [expired, setExpired] = useState(false);
  const [pending, setPending] = useState<MemberResultDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A refused Accept / Publish: what blocks it and when to retry, not a failure.
  const [warning, setWarning] = useState<string | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  // Failed refreshes in a row since the last change; the page retries while > 0.
  const [refreshFailures, setRefreshFailures] = useState(0);
  const [feedback, setFeedback] = useState("");
  const [sentRejection, setSentRejection] = useState(false);
  const [tailOpen, setTailOpen] = useState(false);
  const commandRef = useRef<{ key: string; id: string } | null>(null);
  const [publicationOpening, setPublicationOpening] = useState<{
    nonce: string;
    choices: SlackReviewPublicationChoiceJson[];
    selectedKey: string | null;
    preparing: boolean;
    submitting: boolean;
    error: string | null;
  } | null>(null);
  const publicationNonceRef = useRef<string | null>(null);
  const [publicationManagementPending, setPublicationManagementPending] = useState<string | null>(
    null,
  );

  /** Fetch the view. True when the page now shows the server's state. */
  const refresh = useCallback(async (): Promise<boolean> => {
    try {
      const response = await fetch(VIEW_PATH, {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
      if (response.status === 401) {
        setExpired(true);
        return true;
      }
      if (!response.ok) return false;
      setView((await response.json()) as SlackReviewViewJson);
      return true;
    } catch {
      return false;
    }
  }, [token]);

  /** Refresh after a change the page must show; failures retry with backoff. */
  const refreshAfterChange = useCallback(async () => {
    const shown = await refresh();
    setRefreshFailures((failures) => (shown ? 0 : failures + 1));
  }, [refresh]);

  useEffect(() => {
    if (refreshFailures === 0 || expired) return;
    const timer = window.setTimeout(() => {
      void refreshAfterChange();
    }, slackReviewRefreshDelay(refreshFailures));
    return () => {
      window.clearTimeout(timer);
    };
  }, [expired, refreshAfterChange, refreshFailures]);

  const watching =
    publicationOpening !== null ||
    view.status === "document_application_pending" ||
    view.items.some((item) => item.publishStatus === "publishing");
  useEffect(() => {
    if (!watching || expired) return;
    const timer = window.setInterval(() => {
      void refresh();
    }, POLL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [expired, refresh, watching]);

  const trimmedFeedback = feedback.trim();

  // Keep the last decision refusal available to the publish dialog.
  const lastDecisionErrorRef = useRef<string | null>(null);
  const lastDecisionRefusedRef = useRef(false);
  const failDecision = (message: string): false => {
    lastDecisionErrorRef.current = message;
    setError(message);
    return false;
  };
  const decide = async (
    decision: MemberResultDecision,
    documentPublication?: ResultDocumentPublicationRef,
  ): Promise<boolean> => {
    if ((decision === "accept_and_publish") !== (documentPublication !== undefined)) {
      setError("Publishing requires an explicit confirmed destination.");
      return false;
    }
    const body =
      decision === "request_changes"
        ? { decision, feedback: trimmedFeedback }
        : {
            decision,
            ...(documentPublication
              ? {
                  documentPublication: {
                    provider: documentPublication.provider,
                    requestId: documentPublication.requestId,
                  },
                }
              : {}),
          };
    const key = JSON.stringify(body);
    // A retry of the same decision keeps its command id, so the server replays
    // a decision whose response was lost.
    if (commandRef.current?.key !== key) {
      commandRef.current = { key, id: crypto.randomUUID() };
    }
    setPending(decision);
    setError(null);
    setWarning(null);
    lastDecisionErrorRef.current = null;
    lastDecisionRefusedRef.current = false;
    try {
      const response = await fetch(DECISION_PATH, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, commandId: commandRef.current.id }),
        cache: "no-store",
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
      if (response.status === 401) {
        setExpired(true);
        return false;
      }
      if (response.status === 409) {
        const data = (await response.json()) as { error?: string; message?: string };
        commandRef.current = null;
        if (data.error === "acceptance_refused" && data.message) {
          lastDecisionRefusedRef.current = true;
          setWarning(data.message);
          await refreshAfterChange();
          return false;
        }
        failDecision(data.message ?? CONFLICT_COPY);
        await refreshAfterChange();
        return false;
      }
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { message?: string } | null;
        return failDecision(
          `${SEND_FAILED_COPY} (HTTP ${String(response.status)}${data?.message ? `: ${data.message}` : ""})`,
        );
      }
      const result = (await response
        .json()
        .catch(() => null)) as Partial<SlackReviewDecisionResult> | null;
      if (!isOutcome(result?.outcome)) {
        return failDecision(
          `${SEND_FAILED_COPY} (the server returned an unrecognised outcome: ${String(result?.outcome)})`,
        );
      }
      commandRef.current = null;
      const outcome = decisionOutcome(decision, result);
      // Apply the decided state immediately and retain it across refresh failures.
      setView((current) => applySlackReviewOutcome(current, outcome));
      if (decision === "request_changes") {
        setSentRejection(true);
        setRejectOpen(false);
        setFeedback("");
      }
      await refreshAfterChange();
      return true;
    } catch (error) {
      return failDecision(`${SEND_FAILED_COPY} (${errorDetail(error)})`);
    } finally {
      setPending(null);
    }
  };

  const publicationRequest = async (body: SlackReviewPublicationRequest): Promise<JsonValue> => {
    const response = await fetch(PUBLICATION_PATH, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (response.status === 401) {
      setExpired(true);
      throw new Error(SLACK_REVIEW_EXPIRED_COPY);
    }
    const data = jsonValueSchema.parse(await response.json().catch(() => null));
    if (!response.ok) {
      const message =
        data !== null &&
        typeof data === "object" &&
        "message" in data &&
        typeof data.message === "string"
          ? data.message
          : `Couldn't publish (HTTP ${String(response.status)})`;
      throw new Error(message);
    }
    return data;
  };
  const closePublication = () => {
    publicationNonceRef.current = null;
    setPublicationOpening(null);
  };
  const loadPublication = async (requestNonce: string) => {
    setPublicationOpening((current) =>
      current?.nonce === requestNonce ? { ...current, preparing: true, error: null } : current,
    );
    try {
      const data = await publicationRequest({ action: "prepare", provider: "slack", requestNonce });
      if (!data || typeof data !== "object" || !("choices" in data) || !Array.isArray(data.choices))
        throw new Error("the server response has no destination list");
      const parsed = z.array(publicationChoiceJsonSchema).safeParse(data.choices);
      if (!parsed.success) throw new Error("the server's destination list is malformed");
      if (!parsed.data.length) throw new Error("no destinations are available for this Result");
      const choices = parsed.data;
      if (publicationNonceRef.current !== requestNonce) return;
      setPublicationOpening((current) =>
        current?.nonce === requestNonce
          ? {
              ...current,
              choices,
              preparing: false,
              selectedKey:
                current.selectedKey &&
                choices.some((choice) => publicationChoiceKey(choice) === current.selectedKey)
                  ? current.selectedKey
                  : choices.length === 1 && choices[0]
                    ? publicationChoiceKey(choices[0])
                    : null,
            }
          : current,
      );
    } catch (error) {
      if (publicationNonceRef.current !== requestNonce) return;
      setPublicationOpening((current) =>
        current?.nonce === requestNonce
          ? {
              ...current,
              preparing: false,
              error: `Couldn't load destinations: ${errorDetail(error)}`,
            }
          : current,
      );
    }
  };
  const openPublication = () => {
    if (
      !view.allowedActions.includes("accept_and_publish") ||
      pending !== null ||
      publicationNonceRef.current !== null
    )
      return;
    const requestNonce = crypto.randomUUID();
    publicationNonceRef.current = requestNonce;
    setPublicationOpening({
      nonce: requestNonce,
      choices: [],
      selectedKey: null,
      preparing: true,
      submitting: false,
      error: null,
    });
    void loadPublication(requestNonce);
  };
  const confirmPublication = async () => {
    const opening = publicationOpening;
    const choice = opening?.choices.find(
      (candidate) => publicationChoiceKey(candidate) === opening.selectedKey,
    );
    if (
      !opening ||
      !choice ||
      opening.preparing ||
      opening.submitting ||
      pending !== null ||
      !view.allowedActions.includes("accept_and_publish") ||
      !Number.isFinite(publicationChoiceExpiresAt(choice)) ||
      publicationChoiceExpiresAt(choice) <= Date.now()
    )
      return;
    setPublicationOpening({ ...opening, submitting: true, error: null });
    const accepted = await decide("accept_and_publish", choice.documentPublication);
    if (publicationNonceRef.current !== opening.nonce) return;
    // A refused acceptance publishes nothing; its warning shows below the diff.
    if (accepted || lastDecisionRefusedRef.current) closePublication();
    else
      setPublicationOpening((current) =>
        current?.nonce === opening.nonce
          ? {
              ...current,
              submitting: false,
              error: lastDecisionErrorRef.current ?? "Couldn't publish. Try again.",
            }
          : current,
      );
  };
  const managePublication = async (
    action: PublicationManagementAction,
    documentPublication: ResultDocumentPublicationRef,
  ) => {
    if (publicationManagementPending !== null) return;
    setPublicationManagementPending(
      `${action}:${documentPublication.provider}:${documentPublication.requestId}`,
    );
    setError(null);
    try {
      await publicationRequest({ action, documentPublication });
      setView((current) => ({
        ...current,
        reviews: current.reviews.map((review) =>
          review.documentPublication?.provider === documentPublication.provider &&
          review.documentPublication.requestId === documentPublication.requestId
            ? {
                ...review,
                publicationControls: {
                  ...review.publicationControls,
                  canRetry: false,
                  failureReason: null,
                },
              }
            : review,
        ),
      }));
    } catch (error) {
      // The retained failure and Retry action remain beside the publication.
      setError(`Couldn't ${action} the publication: ${errorDetail(error)}`);
    } finally {
      await refreshAfterChange();
      setPublicationManagementPending(null);
    }
  };

  if (expired) return <SlackReviewEmbedMessage text={SLACK_REVIEW_EXPIRED_COPY} />;

  const canReject = view.allowedActions.includes("request_changes");
  const outcomeLine = slackReviewOutcomeLine(view.reviews.at(-1), sentRejection);

  return (
    // React drops the nonce from Base UI's hoisted `<style precedence>` tags,
    // so the CSP would block them. The one rule they carry is in globals.css.
    <CSPProvider nonce={nonce} disableStyleElements>
      <RefIconSprite />
      <div className="flex h-dvh min-h-0 flex-col bg-content text-t1">
        {/* Title and status only; everything else scrolls or sits in one line below. */}
        <header className="flex min-w-0 shrink-0 items-center gap-2 border-b border-line px-4 py-3">
          <h1
            className="min-w-0 break-words text-13 font-medium text-t1 [overflow-wrap:anywhere]"
            title={view.taskTitle}
            data-testid="slack-review-title"
          >
            {view.taskTitle}
          </h1>
          <span
            className="chip shrink-0"
            data-testid="slack-review-status"
            data-status={view.status}
          >
            {SLACK_REVIEW_STATUS_LABELS[view.status]}
          </span>
        </header>
        {outcomeLine || refreshFailures > 0 ? (
          <div className="flex min-w-0 shrink-0 items-center gap-2 border-b border-line px-4 py-1.5 text-12 text-t3">
            {outcomeLine ? (
              <p className="min-w-0 flex-1 truncate" data-testid="slack-review-outcome">
                {outcomeLine}
              </p>
            ) : (
              <span className="flex-1" />
            )}
            {refreshFailures > 0 ? (
              <p
                className="flex shrink-0 items-center gap-1"
                role="status"
                data-testid="slack-review-refresh-failed"
              >
                {REFRESH_FAILED_COPY}
                <Button
                  variant="link"
                  size="xs"
                  className="h-auto px-0"
                  onClick={() => {
                    void refreshAfterChange();
                  }}
                  data-testid="slack-review-refresh-retry"
                >
                  Retry
                </Button>
              </p>
            ) : null}
          </div>
        ) : null}
        <main className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
          {view.attempt.summary ? (
            <div
              className="md-prose px-1 text-15 text-t1"
              data-testid="slack-review-summary"
              // markdown-it with `html: false`: author HTML is escaped, never parsed.
              dangerouslySetInnerHTML={{ __html: renderEmbedMarkdownToHtml(view.attempt.summary) }}
            />
          ) : null}
          <ResultItemList
            items={view.items}
            tailOpen={tailOpen}
            onToggleTail={() => {
              setTailOpen((value) => !value);
            }}
            className="rounded-12 border border-line bg-content p-1"
            renderLine={(item, { nested }) =>
              isDocumentItem(item) ? (
                <EmbedDocumentLine item={item} nested={nested} />
              ) : (
                <ResultItemRow
                  action={
                    item.href ? { kind: "link", href: item.href, newTab: true } : { kind: "inert" }
                  }
                  nested={nested}
                  testId="slack-review-item-line"
                >
                  {itemLineBody(item)}
                </ResultItemRow>
              )
            }
          />
        </main>
        {view.allowedActions.length > 0 ||
        publicationManagementReviews(view.reviews).length > 0 ||
        publicationOpening ||
        error ||
        warning ? (
          <footer className="max-h-[70dvh] shrink-0 space-y-2 overflow-y-auto border-t border-line px-3 py-2">
            {warning ? (
              <p
                className="text-12 text-amber-700 dark:text-amber-400"
                role="status"
                data-testid="slack-review-warning"
              >
                {warning}
              </p>
            ) : null}
            {error && !publicationOpening ? (
              <p className="text-12 text-destructive" role="alert" data-testid="slack-review-error">
                {error}
              </p>
            ) : null}
            {publicationOpening ? (
              <section
                className="space-y-3 rounded-8 border border-line p-3"
                aria-label="Publish to Canvas"
              >
                <h2 className="text-14 font-medium">Publish to Canvas</h2>
                <ResultPublicationConfirmation
                  choices={publicationOpening.choices}
                  selectedKey={publicationOpening.selectedKey}
                  preparing={publicationOpening.preparing}
                  submitting={publicationOpening.submitting}
                  disabled={!view.allowedActions.includes("accept_and_publish")}
                  error={error ?? publicationOpening.error}
                  onSelect={(key) => {
                    setPublicationOpening((current) =>
                      current ? { ...current, selectedKey: key, error: null } : current,
                    );
                  }}
                  onRetryPreparation={(fresh = false) => {
                    setError(null);
                    void refreshAfterChange().then(() => {
                      if (!view.allowedActions.includes("accept_and_publish")) {
                        closePublication();
                        return;
                      }
                      const nonce = fresh ? crypto.randomUUID() : publicationOpening.nonce;
                      publicationNonceRef.current = nonce;
                      setPublicationOpening((current) =>
                        current
                          ? { ...current, nonce, choices: [], selectedKey: null, error: null }
                          : current,
                      );
                      void loadPublication(nonce);
                    });
                  }}
                  onCancel={closePublication}
                  onConfirm={() => {
                    void confirmPublication();
                  }}
                />
              </section>
            ) : null}
            <PublicationManagementControls
              reviews={view.reviews}
              disabled={pending !== null || publicationOpening !== null}
              pending={publicationManagementPending}
              onAction={(action, publication) => {
                void managePublication(action, publication);
              }}
            />
            {rejectOpen && canReject ? (
              <div className="space-y-2" data-testid="slack-review-reject-panel">
                <SurfaceNoteField
                  prose={null}
                  ariaLabel="What needs to change"
                  placeholder="What needs to change?"
                  value={feedback}
                  onChange={setFeedback}
                  disabled={pending !== null}
                />
                <div className="flex items-center gap-2">
                  <span className="flex-1" />
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setRejectOpen(false);
                    }}
                  >
                    Cancel
                  </Button>
                  <Button
                    variant="outline"
                    disabled={pending !== null || !trimmedFeedback}
                    onClick={() => {
                      void decide("request_changes");
                    }}
                    data-testid="slack-review-reject-send"
                  >
                    <PendingIcon pending={pending === "request_changes"} icon={Send} />
                    Send
                  </Button>
                </div>
              </div>
            ) : null}
            {view.allowedActions.length > 0 && publicationOpening === null ? (
              <SlackReviewActions
                allowed={view.allowedActions}
                pending={pending}
                rejectOpen={rejectOpen}
                onDecide={(decision) => {
                  if (decision === "accept_and_publish") openPublication();
                  else void decide(decision);
                }}
                onToggleReject={() => {
                  setRejectOpen((open) => !open);
                }}
              />
            ) : null}
          </footer>
        ) : null}
      </div>
    </CSPProvider>
  );
}
