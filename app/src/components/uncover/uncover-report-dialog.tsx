"use client";

import { keepPreviousData } from "@tanstack/react-query";
import { ArrowBigUp, ArrowUpRight, Bug } from "lucide-react";
import { useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { toast } from "sonner";
import { lazyComponent } from "@/components/lazy-component";
import type { MilkdownComposerHandle } from "@/components/milkdown-editor";
import { trpc } from "@/components/providers";
import { DISCUSSIONS_URL, ISSUES_URL } from "@/components/help-tips";
import { GithubIcon } from "@/components/icons/forge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import { cn } from "@/lib/utils";
import { UncoverExplainModal } from "./uncover-explain-modal";
import { retryUncoverQuery, type UncoverEntry, type UncoverSearchHit } from "./uncover-ui";

const MilkdownEditor = lazyComponent(
  () => import("@/components/milkdown-editor").then((mod) => mod.MilkdownEditor),
  { fallback: () => <div className="min-h-9" /> },
);

const REPORT_TITLE = "Report unc bug";
const MAX_LENGTH = 333;
const REPORT_RETRY_HINT = "unc.sh didn't respond. Your draft is still here — try again.";
const UPVOTE_RETRY_HINT = "unc.sh didn't respond. Try again.";

interface Match {
  ref: string;
  title: string;
  url: string | null;
}
type Vote = { state: "pending" | "done" } | { state: "error"; hint: string };

/**
 * The dialog's scrolling middle, between the header and the footer that both stay in view.
 * The popup itself never scrolls: it is the containing block of the editor's hidden fixed
 * slash menu, which would extend its scroll area past the footer.
 */
const REPORT_BODY = "-mx-4 flex min-h-0 flex-col gap-4 overflow-y-auto px-4";

function MatchingIssues({
  rows,
  fetching,
  loading,
  votes,
  onUpvote,
}: {
  rows: (Match & { own: boolean | null; votable: boolean })[];
  fetching: boolean;
  loading: boolean;
  votes: Record<string, Vote>;
  onUpvote: (ref: string) => void;
}) {
  const labelId = useId();
  return (
    <section aria-labelledby={labelId} data-testid="uncover-matches">
      <h3 id={labelId} className="mb-2 flex items-center gap-2 font-medium text-t1">
        Matching issues
        {fetching && (
          <Spinner
            className="size-3 text-t3"
            aria-hidden={loading || undefined}
            data-testid="uncover-matches-spinner"
          />
        )}
      </h3>
      {loading && (
        <SkeletonRows
          widths={[44, 34, 49]}
          rowClassName="h-8"
          data-testid="uncover-matches-skeleton"
        />
      )}
      {!loading && rows.length === 0 && <p className="text-13 text-t3">No matching issues</p>}
      <ul className="flex flex-col gap-0.5">
        {rows.map((row) => {
          const vote = votes[row.ref];
          const disable = vote?.state === "pending" || vote?.state === "done";
          const rowClass = "min-w-0 flex-1 truncate rounded-6 px-2 py-1 text-13 text-t1";
          return (
            <li key={row.ref} data-testid="uncover-match">
              <div className="-ml-2 flex min-h-8 items-center gap-2">
                {row.url ? (
                  <a
                    className={cn(rowClass, "hover:bg-(--hover-soft)")}
                    href={row.url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {row.title}
                  </a>
                ) : (
                  <span className={rowClass}>{row.title}</span>
                )}
                {row.own && <span className="shrink-0 text-12 text-t3">Yours</span>}
                {row.votable && (
                  <Tooltip>
                    <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          onUpvote(row.ref);
                        }}
                        disabled={disable}
                        data-testid="uncover-upvote"
                        data-state={vote?.state ?? "idle"}
                      >
                        {vote?.state === "pending" ? (
                          <Spinner aria-hidden="true" />
                        ) : (
                          <ArrowBigUp
                            aria-hidden="true"
                            fill={vote?.state === "done" ? "currentColor" : "none"}
                          />
                        )}
                        Upvote
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="left">I have this too</TooltipContent>
                  </Tooltip>
                )}
              </div>
              {vote?.state === "error" && (
                <p role="alert" className="mb-1 text-12 text-destructive">
                  {vote.hint}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function BugComposer({
  version,
  onBusyChange,
  onUnavailable,
  onClose,
}: {
  version: string;
  onBusyChange: (busy: boolean) => void;
  onUnavailable: (reason: "github" | "unavailable") => Promise<boolean>;
  onClose: () => void;
}) {
  const editor = useRef<MilkdownComposerHandle | null>(null);
  const [draft, setDraft] = useState("");
  const [empty, setEmpty] = useState(true);
  const [error, setError] = useState<{ text: string; hint: string } | null>(null);
  const [duplicates, setDuplicates] = useState<{
    text: string;
    candidates: Match[];
    exact: boolean;
  } | null>(null);
  const [votes, setVotes] = useState<Record<string, Vote>>({});
  const activeVotes = useRef(new Set<string>());
  const voteAttempts = useRef(new Map<string, string>());
  const submitAttempt = useRef<{ key: string; requestId: string } | null>(null);
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const utils = trpc.useUtils();

  const trimmed = draft.trim();
  // The editor already coalesces Markdown changes for 200ms.
  const canSearch =
    trimmed.length >= 3 && trimmed.length <= MAX_LENGTH && !isBlankMarkdown(trimmed);
  const query = useDebouncedValue(canSearch ? trimmed : "", 100);
  const matches = trpc.uncover.search.useQuery(
    { query },
    {
      enabled: canSearch && query.length >= 3,
      placeholderData: keepPreviousData,
      retry: retryUncoverQuery,
    },
  );
  const submit = trpc.uncover.submit.useMutation();
  const vote = trpc.uncover.upvote.useMutation();

  const hits: UncoverSearchHit[] = canSearch ? (matches.data?.results ?? []) : [];
  const reviewed = duplicates?.text === trimmed ? duplicates : null;
  const rows = [
    ...hits.map((hit) => ({ ...hit, votable: hit.own === false })),
    ...(reviewed?.candidates ?? [])
      .filter((candidate) => !hits.some((hit) => hit.ref === candidate.ref))
      .map((candidate) => ({ ...candidate, own: null, votable: false })),
  ];
  const showMatches =
    (canSearch && query.length >= 3 && !matches.isError && matches.data !== null) ||
    Boolean(reviewed?.candidates.length);
  const fetching = canSearch && matches.isFetching;

  async function createIssue() {
    if (submitting.current) return;
    const markdown = editor.current?.getMarkdown() ?? draft;
    const text = markdown.trim();
    setDraft(markdown);
    if (isBlankMarkdown(text)) return;
    if (text.length > MAX_LENGTH) {
      setError({ text, hint: "Keep your report to 333 characters or fewer." });
      return;
    }
    const sameDraft = duplicates?.text === text ? duplicates : null;
    if (sameDraft?.exact) return;
    const distinctFrom = sameDraft?.candidates.map(({ ref }) => ref);
    const key = JSON.stringify([text, distinctFrom]);
    const requestId =
      submitAttempt.current?.key === key ? submitAttempt.current.requestId : crypto.randomUUID();
    submitAttempt.current = { key, requestId };
    submitting.current = true;
    setBusy(true);
    onBusyChange(true);
    setError(null);
    try {
      const result = await submit.mutateAsync({ text, distinctFrom, requestId });
      if (result.ok) {
        void utils.uncover.me.invalidate();
        onClose();
        if (result.status === "queued") {
          toast.success("Issue queued for review");
        } else {
          toast.success(
            result.url ? (
              <span>
                Issue created ·{" "}
                <a
                  className="inline-flex items-center gap-0.5 underline"
                  href={result.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {result.url.replace(/^https?:\/\//, "")}
                  <ArrowUpRight aria-hidden="true" className="size-3" />
                </a>
              </span>
            ) : (
              "Issue created"
            ),
          );
        }
        return;
      }
      if ("retry" in result) {
        setError({ text, hint: REPORT_RETRY_HINT });
        return;
      }
      if ("unavailable" in result || "reason" in result) {
        const switched = await onUnavailable("reason" in result ? result.reason : "unavailable");
        if (!switched) setError({ text, hint: REPORT_RETRY_HINT });
        return;
      }
      const { rejection } = result;
      if (rejection.duplicate_of) {
        const hit = hits.find((hit) => hit.ref === rejection.duplicate_of);
        setDuplicates({
          text,
          candidates: [
            hit ?? {
              ref: rejection.duplicate_of,
              url: rejection.duplicate_url ?? null,
              title: "Existing issue",
            },
          ],
          exact: true,
        });
      } else if (
        rejection.rule === "possible_duplicates" &&
        rejection.possible_duplicates?.length
      ) {
        setDuplicates({ text, candidates: rejection.possible_duplicates, exact: false });
        return;
      }
      setError({ text, hint: rejection.hint || "Couldn't create the issue." });
    } catch {
      setError({ text, hint: REPORT_RETRY_HINT });
    } finally {
      setBusy(false);
      onBusyChange(false);
      submitting.current = false;
    }
  }

  async function upvote(ref: string) {
    if (activeVotes.current.has(ref) || votes[ref]?.state === "done") return;
    activeVotes.current.add(ref);
    const requestId = voteAttempts.current.get(ref) ?? crypto.randomUUID();
    voteAttempts.current.set(ref, requestId);
    setVotes((current) => ({ ...current, [ref]: { state: "pending" } }));
    const fail = (hint: string) => {
      setVotes((current) => ({ ...current, [ref]: { state: "error", hint } }));
    };
    try {
      const result = await vote.mutateAsync({ topicRef: ref, requestId });
      if (result.ok) {
        setVotes((current) => ({ ...current, [ref]: { state: "done" } }));
        void utils.uncover.me.invalidate();
      } else if ("retry" in result) {
        fail(UPVOTE_RETRY_HINT);
      } else if ("unavailable" in result || "reason" in result) {
        const switched = await onUnavailable("reason" in result ? result.reason : "unavailable");
        if (!switched) fail(UPVOTE_RETRY_HINT);
      } else {
        voteAttempts.current.delete(ref);
        fail(result.rejection.hint || "Couldn't upvote this issue.");
      }
    } catch {
      fail(UPVOTE_RETRY_HINT);
    } finally {
      activeVotes.current.delete(ref);
    }
  }

  return (
    <>
      <div className={REPORT_BODY}>
        <UncoverIntro version={version} />
        <div className="space-y-1">
          <div
            className="rounded-8 border border-line px-3 pt-2 pb-1 focus-within:border-t3"
            data-testid="uncover-report-editor"
          >
            <MilkdownEditor
              editable
              readOnly={busy}
              value={draft}
              onChange={setDraft}
              onEmptyChange={setEmpty}
              composerRef={editor}
              onMetaEnter={() => {
                void createIssue();
              }}
              ariaLabel="Explain what went wrong"
              required
              placeholder="What went wrong?"
              className="[&_.ProseMirror]:max-h-44 [&_.ProseMirror]:min-h-9 [&_.ProseMirror]:overflow-auto"
            />
            <div
              className={cn(
                "text-right text-11 text-t3",
                trimmed.length > MAX_LENGTH && "text-destructive",
              )}
              data-testid="uncover-report-length"
            >
              {trimmed.length}/{MAX_LENGTH}
            </div>
          </div>
          <p className="text-12 text-muted-foreground">First line becomes the title.</p>
        </div>
        {error?.text === trimmed && (
          <p role="alert" className="text-13 text-destructive" data-testid="uncover-report-error">
            {error.hint}
          </p>
        )}
        {reviewed && !reviewed.exact && (
          <p className="text-13 text-t2" role="status">
            Similar issues found — upvote one, or press Create issue again to file a new one.
          </p>
        )}
        {showMatches && (
          <MatchingIssues
            rows={rows}
            fetching={fetching}
            loading={fetching && matches.data === undefined && rows.length === 0}
            votes={votes}
            onUpvote={(ref) => {
              void upvote(ref);
            }}
          />
        )}
      </div>
      <ReportFooter>
        <Button variant="ghost" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button
          disabled={busy || empty || trimmed.length > MAX_LENGTH || Boolean(reviewed?.exact)}
          onClick={() => {
            void createIssue();
          }}
          data-testid="uncover-create-issue"
        >
          {busy && <Spinner aria-hidden="true" />}
          Create issue
        </Button>
      </ReportFooter>
    </>
  );
}

function UncoverReportContent({
  onClose,
  onBusyChange,
}: {
  onClose: () => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const [writeRefusal, setWriteRefusal] = useState<Exclude<UncoverEntry, { kind: "post" }>>();
  const utils = trpc.useUtils();
  const entry = trpc.uncover.entry.useQuery(undefined, {
    retry: retryUncoverQuery,
    refetchOnMount: "always",
  });

  async function refreshAvailability(reason: "github" | "unavailable") {
    // Keep this check outside the opening query so a transient link check
    // cannot change the mounted composer's eligibility through the query cache.
    try {
      const refreshed = await utils.client.uncover.entry.query();
      if (refreshed.kind !== "post") {
        setWriteRefusal(refreshed);
        return true;
      }
    } catch {
      // A failed refresh cannot infer a new link state.
    }
    if (reason === "unavailable") {
      setWriteRefusal({ kind: "explain", reason: "server_outdated" });
      return true;
    }
    return false;
  }

  // Cached eligibility is useful for other readers, but opening a report always
  // checks the current link and capabilities before showing a writable form.
  const unavailable: UncoverEntry | undefined =
    writeRefusal ??
    (entry.isError
      ? {
          kind: "explain",
          reason: entry.error.data?.code === "NOT_FOUND" ? "server_outdated" : "unreachable",
        }
      : undefined);
  const content = unavailable ?? (entry.isFetchedAfterMount ? entry.data : undefined);
  if (content?.kind === "post") {
    return (
      <BugComposer
        version={content.version}
        onClose={onClose}
        onBusyChange={onBusyChange}
        onUnavailable={refreshAvailability}
      />
    );
  }
  return (
    <>
      <div className={REPORT_BODY}>
        {content ? <UncoverExplainModal entry={content} /> : <Spinner />}
      </div>
      <ReportFooter />
    </>
  );
}

function ReportFooter({ children }: { children?: ReactNode }) {
  return (
    <DialogFooter className="shrink-0 flex-row flex-wrap items-center sm:justify-between">
      <div className="flex items-center gap-1">
        {[
          { label: "Issues", href: ISSUES_URL },
          { label: "Discussions", href: DISCUSSIONS_URL },
        ].map(({ label, href }) => (
          <a
            key={label}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonVariants({ variant: "ghost", size: "sm" })}
          >
            <GithubIcon aria-hidden="true" />
            {label}
          </a>
        ))}
      </div>
      {children && <div className="ml-auto flex items-center gap-2">{children}</div>}
    </DialogFooter>
  );
}

export function UncoverReportButton({
  buttonRef,
  onClick,
}: {
  buttonRef: RefObject<HTMLButtonElement | null>;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            ref={buttonRef}
            type="button"
            className="iconbtn size-7"
            aria-label={REPORT_TITLE}
            aria-haspopup="dialog"
            data-testid="uncover-report-bug"
            onClick={onClick}
          />
        }
      >
        <Bug aria-hidden="true" className="size-4" />
      </TooltipTrigger>
      <TooltipContent side="top">{REPORT_TITLE}</TooltipContent>
    </Tooltip>
  );
}

function UncoverIntro({ version }: { version: string }) {
  const links = trpc.uncover.links.useQuery();
  const issuesUrl = links.data?.issuesUrl;
  return (
    <DialogDescription data-testid="uncover-report-intro">
      Post as yourself on{" "}
      {issuesUrl ? (
        <a href={issuesUrl} target="_blank" rel="noopener noreferrer" className="underline">
          unc’s uncover issues board
        </a>
      ) : (
        "unc’s uncover issues board"
      )}{" "}
      · v{version}
    </DialogDescription>
  );
}

export function UncoverReportDialog({
  open,
  onOpenChange,
  trigger,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: RefObject<HTMLButtonElement | null>;
}) {
  const busyRef = useRef(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busyRef.current) onOpenChange(next);
      }}
    >
      <DialogContent
        className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-xl"
        finalFocus={trigger}
        data-testid="uncover-report-dialog"
      >
        <DialogHeader className="shrink-0">
          <DialogTitle>{REPORT_TITLE}</DialogTitle>
        </DialogHeader>
        {open && (
          <UncoverReportContent
            onClose={() => {
              onOpenChange(false);
            }}
            onBusyChange={(busy) => {
              busyRef.current = busy;
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
