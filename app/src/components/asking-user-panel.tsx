"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { X } from "lucide-react";

import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useComposerUploadOwnership } from "@/hooks/use-composer-upload-ownership";
import { useCommandDraftState } from "@/components/command-draft-provider";
import { Check } from "lucide-react";
import type { WireUserQuestion, WireQuestionAnswer } from "@/server/runtime/protocol";
import type { UiProvideAnswersAck } from "@/lib/ui-event-wire";
import { stripMarkdownToPlainText } from "@/lib/strip-markdown";
import { useFileDrop } from "@/hooks/use-file-drop";
import { FileDropOverlay } from "@/components/file-drop-overlay";
import { ComposerAddMenu, useWireframeInsert } from "@/components/composer-add-menu";
import type { InsertRef, MilkdownComposerHandle } from "@/components/milkdown-editor";
import { ProseInput, useProseUploads } from "@/components/prose-input";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import { MarkdownView } from "@/components/markdown-view";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { cn } from "@/lib/utils";
import { useChatScroller } from "@/contexts/chat-scroll";
import { containsCustomLink } from "@/lib/custom-link";
import { TUI_ANSWER_ACK_TIMEOUT_MS, tuiAnswerAttemptLost } from "@/lib/tui-answer-attempt";

// ---------------------------------------------------------------------------
// Normalized shape
// ---------------------------------------------------------------------------

interface NormalizedOption {
  number: number;
  label: string;
  isFreeText?: boolean;
  /** Initial checkbox state for multi-select questions (Claude's defaults). */
  checked?: boolean;
}

interface NormalizedQuestion {
  title: string;
  /** Original markdown content — only set for ask_user when title was truncated (> 120 chars). */
  body?: string;
  options: NormalizedOption[];
  /** True when the question accepts multiple selections (checkbox options). */
  multiSelect?: boolean;
}

/**
 * Seed the per-question multi-select sets from each option's `checked` default
 * (Claude may pre-check options). Single-select questions are skipped.
 */
function seedMultiChosen(questions: NormalizedQuestion[]): Map<number, Set<number>> {
  const seeded = new Map<number, Set<number>>();
  questions.forEach((q, qi) => {
    if (!q.multiSelect) return;
    const set = new Set<number>();
    for (const o of q.options) {
      if (o.checked && !o.isFreeText) set.add(o.number);
    }
    if (set.size > 0) seeded.set(qi, set);
  });
  return seeded;
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface CommonProps {
  projectId: string;
  taskId: string;
  /** Task chat: the `@` menu offers roles a mention adds to the task. */
  offerJoinableRoles?: boolean;
}

interface TuiProps extends CommonProps {
  kind: "tui";
  questions: WireUserQuestion[];
  provideAnswersAck: UiProvideAnswersAck | null;
  connectionState: "idle" | "open" | "reconnecting";
  onSubmit: (answers: WireQuestionAnswer[], requestId: string) => boolean;
}

interface AskUserQuestionShape {
  seq: number;
  content: string;
  questions: { content: string; choices?: string[] }[];
  targetUser: string | null;
}

interface AskUserProps extends CommonProps {
  kind: "ask_user";
  question: AskUserQuestionShape;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  onAnswer: (answers: string[]) => Promise<void>;
  /** Resolves once the dismissal is queued locally; rejects when local queueing fails. */
  onDismiss: (message: string) => Promise<void>;
  isPending?: boolean;
}

type AskingUserPanelProps = TuiProps | AskUserProps;

/** TUI answers belong to the mounted request; ask_user drafts survive outbox retries. */
function usePanelDraftState<T>(
  kind: AskingUserPanelProps["kind"],
  owner: string,
  field: string,
  initial: T,
): [T, React.Dispatch<React.SetStateAction<T>>] {
  const local = useState(initial);
  const draft = useCommandDraftState(owner, field, initial);
  return kind === "tui" ? local : draft;
}

// ---------------------------------------------------------------------------
// Label split — "Short label — Description text" → ["Short label", "Description"]
// ---------------------------------------------------------------------------

function splitLabel(raw: string): [string, string | null] {
  const sep = raw.indexOf(" — ");
  if (sep === -1) return [raw, null];
  return [raw.slice(0, sep), raw.slice(sep + 3)];
}

// ---------------------------------------------------------------------------
// Main panel
// ---------------------------------------------------------------------------

export function AskingUserPanel(props: AskingUserPanelProps) {
  const { kind, projectId, taskId, offerJoinableRoles } = props;
  const readiness = useTaskDetailReadiness(projectId, taskId);

  // -- Normalize input ---------------------------------------------------------
  // Extract the variant-specific source up front so the useMemo dep list can
  // reference scalar values (eslint react-hooks/exhaustive-deps requires this).
  const tuiQuestions = kind === "tui" ? props.questions : null;
  const askQuestionList = kind === "ask_user" ? props.question.questions : null;

  const questions = useMemo<NormalizedQuestion[]>(() => {
    if (tuiQuestions) {
      return tuiQuestions.map((q) => ({
        title: q.title,
        multiSelect: q.multiSelect,
        options: q.options.map((o) => ({
          number: o.number,
          label: o.label,
          isFreeText: o.isFreeText,
          checked: o.checked,
        })),
      }));
    }
    if (askQuestionList) {
      return askQuestionList.map((q) => {
        const title = stripMarkdownToPlainText(q.content) || "(empty question)";
        // If the stripped title was truncated (> 120 chars), store the original
        // markdown so it can be rendered in full between the tabs and choices.
        const body = title.endsWith("…") || containsCustomLink(q.content) ? q.content : undefined;
        return {
          title,
          body,
          options: (q.choices ?? []).map((label, ci) => ({ number: ci + 1, label })),
        };
      });
    }
    return [];
  }, [tuiQuestions, askQuestionList]);

  const isMulti = questions.length > 1;
  const isAsk = kind === "ask_user";

  // -- State -------------------------------------------------------------------
  // Unified for both flows: each question has an optional chosen option AND
  // an optional free-text. Free-text wins at submit time when non-empty. We
  // never erase a chosen option just because the user typed and then cleared
  // free text — both stay independent until submit.
  const owner =
    kind === "ask_user" ? `question:${taskId}:${String(props.question.seq)}` : `tui:${taskId}`;
  const [activeTab, setActiveTab] = usePanelDraftState(kind, owner, "activeTab", 0);
  const [chosenEntries, setChosenEntries] = usePanelDraftState<[number, NormalizedOption][]>(
    kind,
    owner,
    "chosen",
    [],
  );
  const chosen = useMemo(() => new Map(chosenEntries), [chosenEntries]);
  const setChosen = useCallback(
    (update: React.SetStateAction<Map<number, NormalizedOption>>) => {
      setChosenEntries((previous) => [
        ...(typeof update === "function" ? update(new Map(previous)) : update),
      ]);
    },
    [setChosenEntries],
  );
  // Multi-select questions hold a set of selected option numbers per question
  // (seeded from Claude's pre-checked defaults).
  const [multiEntries, setMultiEntries] = usePanelDraftState<[number, number[]][]>(
    kind,
    owner,
    "multiChosen",
    [...seedMultiChosen(questions)].map(([index, values]) => [index, [...values]]),
  );
  const multiChosen = useMemo(
    () => new Map(multiEntries.map(([index, values]) => [index, new Set(values)])),
    [multiEntries],
  );
  const setMultiChosen = useCallback(
    (update: React.SetStateAction<Map<number, Set<number>>>) => {
      setMultiEntries((previous) =>
        [
          ...(typeof update === "function"
            ? update(new Map(previous.map(([index, values]) => [index, new Set(values)])))
            : update),
        ].map(([index, values]) => [index, [...values]]),
      );
    },
    [setMultiEntries],
  );
  const [textEntries, setTextEntries] = usePanelDraftState<[number, string][]>(
    kind,
    owner,
    "freeTexts",
    [],
  );
  const freeTexts = useMemo(() => new Map(textEntries), [textEntries]);
  const setFreeTexts = useCallback(
    (update: React.SetStateAction<Map<number, string>>) => {
      setTextEntries((previous) => [
        ...(typeof update === "function" ? update(new Map(previous)) : update),
      ]);
    },
    [setTextEntries],
  );
  const [submitted, setSubmitted] = useState(false); // TUI: hide after submit
  const [submittingRequestId, setSubmittingRequestId] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [dismissOpen, setDismissOpen] = usePanelDraftState(kind, owner, "dismissOpen", false);
  const [dismissMessage, setDismissMessage] = usePanelDraftState(kind, owner, "dismissMessage", "");
  const [dismissUploading, setDismissUploading] = useState(false);
  // Every answer and the dismiss message share one owner. An ask_user draft
  // lives in the command draft store under `owner`; a TUI draft is this
  // panel's state, so its uploads belong to this instance.
  const instanceId = useId();
  const uploadOwnership = useComposerUploadOwnership(
    kind === "ask_user" ? owner : `${owner}:${instanceId}`,
    { storage: "page" },
  );
  const addUploads = useCallback(
    (ids: string[]) => {
      uploadOwnership?.add(ids);
    },
    [uploadOwnership],
  );
  // The TUI answer whose ack is outstanding, and the ids it reserved.
  const tuiReservation = useRef<{ requestId: string; token: number; text: string } | null>(null);

  // A tab switch the chat still has to bring into view, and the one waiting for
  // its answer editor, which adds a line once ready. Both name the question set
  // they belong to, so a new set (a TUI reset to tab 0 included) never
  // inherits them.
  const pendingRevealRef = useRef<{ tab: number; key: string } | null>(null);
  const awaitingEditorRef = useRef<{ tab: number; key: string } | null>(null);

  // Reset state when the question source identity changes — handles the case
  // of back-to-back TUI dialogs reusing this component instance. Uses the
  // documented setState-during-render pattern keyed on a prior-snapshot
  // useState (not a ref, which the lint rule forbids during render).
  const questionsKey = useMemo(
    () => questions.map((q) => `${q.title}|${q.options.map((o) => o.number).join(",")}`).join("␟"),
    [questions],
  );
  const [lastKey, setLastKey] = useState(questionsKey);
  if (lastKey !== questionsKey) {
    setLastKey(questionsKey);
    if (kind === "tui") {
      setActiveTab(0);
      setChosenEntries([]);
      setMultiEntries(
        [...seedMultiChosen(questions)].map(([index, values]) => [index, [...values]]),
      );
      setTextEntries([]);
    }
    setSubmitted(false);
    setSubmittingRequestId(null);
    setSubmitError(null);
  }

  const provideAnswersAck = kind === "tui" ? props.provideAnswersAck : null;
  const tuiConnectionState = kind === "tui" ? props.connectionState : null;
  if (provideAnswersAck?.requestId === submittingRequestId) {
    if (provideAnswersAck.ok) {
      setSubmitted(true);
      setSubmitError(null);
    } else {
      setSubmitError(provideAnswersAck.error ?? "Could not submit answers");
    }
    setSubmittingRequestId(null);
  }
  if (
    kind === "tui" &&
    tuiAnswerAttemptLost(submittingRequestId, provideAnswersAck, tuiConnectionState)
  ) {
    setSubmittingRequestId(null);
    setSubmitError("Connection lost before answer confirmation. Check task state before retrying.");
  }

  useEffect(() => {
    if (kind !== "tui" || submittingRequestId === null) return;
    const timeout = window.setTimeout(() => {
      setSubmittingRequestId(null);
      setSubmitError("No answer confirmation received. Check task state before retrying.");
    }, TUI_ANSWER_ACK_TIMEOUT_MS);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [kind, submittingRequestId]);

  // Only an ok ack settles a TUI answer. An error ack, a lost connection, a
  // timeout or a new question leave it unknown: the runtime may have typed
  // it, so its ids leave ownership without being deleted.
  useEffect(() => {
    const reservation = tuiReservation.current;
    if (!reservation || submittingRequestId === reservation.requestId) return;
    tuiReservation.current = null;
    if (submitted) void uploadOwnership?.settleSent(reservation.token, reservation.text, "");
    else uploadOwnership?.forgetReserved(reservation.token);
  }, [submittingRequestId, submitted, uploadOwnership]);

  // -- Active tab title truncation --------------------------------------------
  // The tab title uses `truncate`; when the narrow tab clips it we render the
  // full question text below the tab bar. Measure the active tab's title span
  // (scrollWidth > clientWidth) and observe resizes / tab switches.
  const activeTitleRef = useRef<HTMLSpanElement | null>(null);
  const [activeTitleTruncated, setActiveTitleTruncated] = useState(false);
  useLayoutEffect(() => {
    const el = activeTitleRef.current;
    if (!isMulti || !el) {
      setActiveTitleTruncated(false);
      return;
    }
    const measure = () => {
      setActiveTitleTruncated(el.scrollWidth > el.clientWidth + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, [isMulti, activeTab, questionsKey]);

  // -- Tab switch reveal --------------------------------------------------------
  // A switched-to question is judged against its settled layout: the full
  // title below the tab bar lands one commit after the switch, so the reveal
  // waits until the measured truncation is the rendered one.
  const chatScroller = useChatScroller();
  const tabBarRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const pending = pendingRevealRef.current;
    if (pending?.tab !== activeTab || pending.key !== questionsKey) return;
    const title = activeTitleRef.current;
    const truncated = isMulti && !!title && title.scrollWidth > title.clientWidth + 1;
    if (truncated !== activeTitleTruncated) return;
    pendingRevealRef.current = null;
    const tabBar = tabBarRef.current;
    if (!tabBar || !chatScroller) return;
    awaitingEditorRef.current = pending;
    chatScroller.revealFrom(tabBar);
  }, [activeTab, activeTitleTruncated, questionsKey, isMulti, chatScroller]);
  const handleEditorReady = useCallback(
    (qi: number) => {
      const awaiting = awaitingEditorRef.current;
      if (awaiting?.tab !== qi || awaiting.key !== questionsKey) return;
      awaitingEditorRef.current = null;
      const tabBar = tabBarRef.current;
      if (tabBar) chatScroller?.revealFrom(tabBar);
    },
    [questionsKey, chatScroller],
  );

  // -- File upload wiring ------------------------------------------------------
  // One uploader, drop target and add menu for the panel. Uploaded files land
  // as upload pills in the active question's free text; the answer delivery
  // (`forwardProvideAnswers` for the TUI, the pending-input drain for
  // ask_user) attaches them and rewrites them to repository file links.
  const uploadScope = useMemo(() => ({ type: "task" as const, taskId }), [taskId]);
  const activeTabRef = useRef(activeTab);
  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  // Per-question insert handles, allocated up front (memoized on question
  // count) so uploads reach the active question's editor without mutating
  // refs during render.
  const insertRefs = useMemo(
    () =>
      Array.from({ length: questions.length }, (): React.RefObject<InsertRef | null> => ({
        current: null,
      })),
    [questions.length],
  );
  // Each free-text editor's live handle. A button submit reads these, since
  // `freeTexts` runs 200ms behind the caret.
  const composerRefs = useMemo(
    () =>
      Array.from(
        { length: questions.length },
        (): React.RefObject<MilkdownComposerHandle | null> => ({ current: null }),
      ),
    [questions.length],
  );
  const dismissComposerRef = useRef<MilkdownComposerHandle | null>(null);
  const emptyInsertRef = useRef<InsertRef | null>(null);
  const uploads = useProseUploads({
    projectId,
    uploadScope,
    insertRef: insertRefs[activeTab] ?? emptyInsertRef,
    captureDestination: () => {
      const qi = activeTabRef.current;
      return {
        insertRef: insertRefs[qi] ?? emptyInsertRef,
        onFallback: (markdown: string) => {
          setFreeTexts((prev) => {
            const cur = prev.get(qi) ?? "";
            const sep = cur.length > 0 && !cur.endsWith(" ") ? " " : "";
            return new Map(prev).set(qi, `${cur}${sep}${markdown}`);
          });
        },
      };
    },
    onUploaded: addUploads,
  });

  // -- Derived per-question helpers -------------------------------------------
  /** Has the user answered question `qi` (chosen or non-empty free-text)? */
  const isAnsweredWith = useCallback(
    (texts: ReadonlyMap<number, string>, qi: number): boolean => {
      if (!isBlankMarkdown(texts.get(qi) ?? "")) return true;
      if (questions[qi]?.multiSelect) return (multiChosen.get(qi)?.size ?? 0) > 0;
      return chosen.has(qi);
    },
    [chosen, multiChosen, questions],
  );
  const isAnswered = useCallback(
    (qi: number): boolean => isAnsweredWith(freeTexts, qi),
    [isAnsweredWith, freeTexts],
  );

  const answeredCount = useMemo(
    () => questions.reduce((n, _, qi) => n + (isAnswered(qi) ? 1 : 0), 0),
    [questions, isAnswered],
  );
  const allAnswered = questions.length > 0 && answeredCount === questions.length;

  /** Moves to question `qi`; a real change also asks the chat to show it. */
  const switchTab = useCallback(
    (qi: number) => {
      if (qi === activeTab) return;
      pendingRevealRef.current = { tab: qi, key: questionsKey };
      awaitingEditorRef.current = null;
      setActiveTab(qi);
    },
    [activeTab, questionsKey, setActiveTab],
  );

  const handleTabClick = useCallback(
    (qi: number) => {
      if (qi === activeTab) return;
      // The departing editor unmounts and cancels its pending change flush.
      const live = composerRefs[activeTab]?.current?.getMarkdown();
      if (live !== undefined) {
        setFreeTexts((prev) => new Map(prev).set(activeTab, live));
      }
      switchTab(qi);
    },
    [activeTab, composerRefs, setFreeTexts, switchTab],
  );

  const advanceTab = useCallback(
    (qi: number) => {
      if (!isMulti) return;
      for (let i = 1; i <= questions.length; i++) {
        const candidate = (qi + i) % questions.length;
        if (!isAnswered(candidate)) {
          switchTab(candidate);
          return;
        }
      }
    },
    [isMulti, questions.length, isAnswered, switchTab],
  );

  // -- Choice click ------------------------------------------------------------
  const handleChoiceClick = useCallback(
    (qi: number, opt: NormalizedOption) => {
      if (submitted || submittingRequestId !== null) return;
      // Choice click clears free-text — user is explicitly switching back.
      composerRefs[qi]?.current?.clear();
      setFreeTexts((prev) => {
        if (!prev.has(qi)) return prev;
        const next = new Map(prev);
        next.delete(qi);
        return next;
      });
      if (questions[qi]?.multiSelect) {
        // Multi-select: toggle the option in/out of the set; stay on the
        // question so the user can pick more.
        setMultiChosen((prev) => {
          const next = new Map(prev);
          const set = new Set(next.get(qi) ?? []);
          if (set.has(opt.number)) set.delete(opt.number);
          else set.add(opt.number);
          next.set(qi, set);
          return next;
        });
        return;
      }
      setChosen((prev) => new Map(prev).set(qi, opt));
      advanceTab(qi);
    },
    [
      submitted,
      submittingRequestId,
      advanceTab,
      composerRefs,
      questions,
      setFreeTexts,
      setChosen,
      setMultiChosen,
    ],
  );

  // -- Free-text change --------------------------------------------------------
  // Note: `chosen` is intentionally NOT cleared when free-text becomes empty.
  // The user may have picked an option earlier, then experimented with typing,
  // then cleared the text — they expect their original choice to remain.
  // Edits made while a TUI answer awaits its ack still land in the draft: the
  // editor stays editable, the sent payload is already fixed, and a refused or
  // lost attempt must come back to a draft that matches the editor.
  const handleFreeTextChange = useCallback(
    (qi: number, text: string) => {
      if (submitted) return;
      setFreeTexts((prev) => new Map(prev).set(qi, text));
    },
    [submitted, setFreeTexts],
  );

  // -- Compute final answers ---------------------------------------------------
  const buildAskAnswers = useCallback(
    (texts: ReadonlyMap<number, string>): string[] => {
      return questions.map((_, qi) => {
        const txt = texts.get(qi) ?? "";
        if (!isBlankMarkdown(txt)) return txt.trim();
        return chosen.get(qi)?.label ?? "";
      });
    },
    [questions, chosen],
  );

  const buildTuiAnswers = useCallback(
    (texts: ReadonlyMap<number, string>): WireQuestionAnswer[] | null => {
      const ordered: (WireQuestionAnswer | undefined)[] = questions.map((q, qi) => {
        const txt = texts.get(qi) ?? "";
        if (!isBlankMarkdown(txt)) return { type: "freeText", text: txt.trim() };
        if (q.multiSelect) {
          const set = multiChosen.get(qi);
          if (set && set.size > 0) {
            return { type: "selectOptions", options: [...set].sort((a, b) => a - b) };
          }
          return undefined;
        }
        const c = chosen.get(qi);
        if (c) return { type: "selectOption", option: c.number };
        return undefined;
      });
      if (ordered.some((a) => a == null)) return null;
      return ordered as WireQuestionAnswer[];
    },
    [questions, chosen, multiChosen],
  );

  // The texts the panel still holds when a send settles: every answer's free
  // text and the dismiss message.
  const heldRef = useRef({ freeTexts, dismissMessage });
  useEffect(() => {
    heldRef.current = { freeTexts, dismissMessage };
  });
  const heldText = useCallback(() => {
    const texts = new Map(heldRef.current.freeTexts);
    composerRefs.forEach((ref, qi) => {
      const live = ref.current?.getMarkdown();
      if (live !== undefined) texts.set(qi, live);
    });
    const dismiss = dismissComposerRef.current?.getMarkdown() ?? heldRef.current.dismissMessage;
    return [...texts.values(), dismiss].join("\n\n");
  }, [composerRefs]);

  // -- Submit ------------------------------------------------------------------
  /**
   * Free texts are read from their mounted editors, not from `freeTexts`,
   * which runs 200ms behind the caret. `edited` is the text Cmd/Ctrl+Enter
   * already read from its editor.
   */
  const handleSubmit = useCallback(
    (edited?: { qi: number; text: string }) => {
      // An upload in flight has not inserted its pill yet; answering now would drop it.
      if (
        !readiness.actionsConfirmed ||
        submitted ||
        (props.kind === "ask_user" && props.isPending === true) ||
        submittingRequestId !== null ||
        uploads.pending
      )
        return;
      const texts = new Map(freeTexts);
      composerRefs.forEach((ref, qi) => {
        const live = ref.current?.getMarkdown();
        if (live !== undefined) texts.set(qi, live);
      });
      if (edited) texts.set(edited.qi, edited.text);
      // If keyboard shortcut fires with partial answers, jump to the first
      // unanswered tab rather than silently no-op'ing.
      const firstUnanswered = questions.findIndex((_, qi) => !isAnsweredWith(texts, qi));
      if (firstUnanswered !== -1) {
        setFreeTexts(texts);
        switchTab(firstUnanswered);
        return;
      }
      if (isAsk) {
        setFreeTexts(texts);
        const answers = buildAskAnswers(texts);
        const send = async () => {
          await props.onAnswer(answers);
          return true;
        };
        void (
          uploadOwnership ? uploadOwnership.track(answers.join("\n\n"), send, heldText) : send()
        ).catch(() => {
          /* Source draft stays available. */
        });
      } else {
        const answers = buildTuiAnswers(texts);
        if (!answers) return;
        const requestId = crypto.randomUUID();
        const text = answers
          .map((answer) => (answer.type === "freeText" ? answer.text : ""))
          .join("\n\n");
        setSubmitError(null);
        setSubmittingRequestId(requestId);
        const token = uploadOwnership?.reserve(text);
        if (!props.onSubmit(answers, requestId)) {
          // Nothing left the browser: the ids stay owned.
          if (token !== undefined) uploadOwnership?.release(token);
          setSubmittingRequestId(null);
          setSubmitError("Connection unavailable. Try again.");
        } else if (token !== undefined) {
          tuiReservation.current = { requestId, token, text };
        }
      }
    },
    [
      readiness.actionsConfirmed,
      submitted,
      submittingRequestId,
      uploads.pending,
      freeTexts,
      composerRefs,
      isAsk,
      props,
      uploadOwnership,
      heldText,
      buildAskAnswers,
      setFreeTexts,
      switchTab,
      buildTuiAnswers,
      questions,
      isAnsweredWith,
    ],
  );

  // -- Dismiss (ask_user only) -------------------------------------------------
  // The message is optional. The dialog stays open until the dismissal is
  // recorded, so a failed one keeps what the user wrote.
  const handleDismiss = useCallback(
    async (message: string) => {
      if (!readiness.actionsConfirmed || !isAsk || props.isPending === true) return;
      const msg = isBlankMarkdown(message) ? "user did not answer" : message.trim();
      const send = async () => {
        await props.onDismiss(msg);
        return true;
      };
      try {
        setDismissMessage(message);
        await (uploadOwnership ? uploadOwnership.track(message, send, heldText) : send());
      } catch {
        // The owner already reported the failure.
        return;
      }
    },
    [isAsk, props, readiness.actionsConfirmed, setDismissMessage, uploadOwnership, heldText],
  );

  const insertWireframe = useCallback(
    (ref: string) => {
      const qi = activeTab;
      const question = questions[qi];
      if (!question) return;
      const current = freeTexts.get(qi) ?? "";
      let selectedLabels = "";
      if (!current.trim()) {
        if (question.multiSelect) {
          const selected = multiChosen.get(qi) ?? new Set<number>();
          selectedLabels = question.options
            .filter((option) => selected.has(option.number))
            .map((option) => option.label)
            .join(", ");
        } else {
          selectedLabels = chosen.get(qi)?.label ?? "";
        }
      }
      const text = `${selectedLabels}${selectedLabels ? " " : ""}${ref} `;
      const insert = insertRefs[qi]?.current;
      if (insert) {
        insert(text);
      } else {
        const separator = current && !current.endsWith(" ") ? " " : "";
        setFreeTexts((previous) => new Map(previous).set(qi, `${current}${separator}${text}`));
      }
    },
    [activeTab, chosen, freeTexts, insertRefs, multiChosen, questions, setFreeTexts],
  );

  // One wireframe editor for the panel: its `+` menu and every answer field's
  // `/` menu open it, and a save lands in the active question.
  const wireframe = useWireframeInsert({
    projectId,
    sourceTaskId: taskId,
    onSaved: insertWireframe,
  });

  const handleFiles = useCallback(
    async (files: File[]) => {
      if (submitted || submittingRequestId !== null) return;
      await uploads.onFiles(files);
    },
    [uploads, submitted, submittingRequestId],
  );
  const { isDragging, dropRef } = useFileDrop({ onFiles: handleFiles });
  // The answer editor takes pasted and dropped files itself; they go through
  // the same submit guard as the panel's drop target.
  const answerUploads = useMemo(
    () => ({ ...uploads, onFiles: handleFiles }),
    [uploads, handleFiles],
  );

  // -- Render guards -----------------------------------------------------------
  if (submitted && !isAsk) {
    return <div className="py-2 pl-6 text-xs text-[var(--t3)]/60">Answer submitted</div>;
  }

  // -- Repo/branch for editor mention popovers (ask_user passes them through) --
  const editorRepoUrl = isAsk ? (props.repoUrl ?? undefined) : undefined;
  const editorDefaultBranch = isAsk ? (props.defaultBranch ?? undefined) : undefined;
  const isPending = isAsk ? props.isPending === true : submittingRequestId !== null;

  return (
    <div ref={dropRef} className="relative flex flex-col gap-0 py-2 pl-6 max-w-[min(100%,56rem)]">
      <FileDropOverlay isDragging={isDragging} />

      {/* Dismiss dialog — ask_user only */}
      {isAsk && (
        <AlertDialog
          open={dismissOpen}
          onOpenChange={(open) => {
            // Closing unmounts the editor, which drops its 200ms-delayed
            // `onChange`: keep the live text so a reopened dialog shows it.
            if (!open && dismissComposerRef.current) {
              setDismissMessage(dismissComposerRef.current.getMarkdown());
            }
            setDismissOpen(open);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Dismiss question</AlertDialogTitle>
              <AlertDialogDescription>
                Your response will be sent to the coordinator.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <Field>
              <FieldLabel id="dismiss-msg-label">Message (optional)</FieldLabel>
              <ProseInput
                id="dismiss-msg"
                ariaLabelledBy="dismiss-msg-label"
                value={dismissMessage}
                onChange={setDismissMessage}
                onSubmit={(message) => void handleDismiss(message)}
                composerRef={dismissComposerRef}
                onUploadPendingChange={setDismissUploading}
                projectId={projectId}
                taskId={taskId}
                uploadScope={uploadScope}
                onUploaded={addUploads}
                attachesDocuments
                offerJoinableRoles={offerJoinableRoles}
                repoUrl={editorRepoUrl}
                defaultBranch={editorDefaultBranch}
                autoFocus
                placeholder="Explain why you're dismissing…"
                editorClassName="[&_.ProseMirror]:min-h-16"
              />
            </Field>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <Button
                variant="destructive"
                onClick={() =>
                  void handleDismiss(dismissComposerRef.current?.getMarkdown() ?? dismissMessage)
                }
                disabled={!readiness.actionsConfirmed || isPending || dismissUploading}
              >
                <PendingIcon pending={isPending} icon={X} /> Dismiss
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}

      {/* targetUser chip — ask_user only */}
      {isAsk && props.question.targetUser && (
        <p className="mb-1 text-xs text-[var(--t3)]">
          asking{" "}
          <span className="font-medium text-[var(--t1)]/80">@user_{props.question.targetUser}</span>
        </p>
      )}

      {/* Tab bar for multi-question */}
      {isMulti && (
        <div
          ref={tabBarRef}
          data-testid="question-tabs"
          className="flex items-center gap-3 mb-2 border-b border-[var(--line)]"
        >
          {questions.map((q, qi) => {
            const answered = isAnswered(qi);
            const active = qi === activeTab;
            return (
              <button
                key={qi}
                type="button"
                onClick={() => {
                  handleTabClick(qi);
                }}
                className={cn(
                  "flex min-w-0 cursor-pointer items-center gap-1.5 border-b-2 px-0.5 pb-1.5 pt-0.5 text-sm font-medium transition-colors",
                  active ? "flex-[2]" : "flex-1",
                  active
                    ? "border-primary text-[var(--t1)]"
                    : "border-transparent text-[var(--t3)] hover:text-[var(--t1)]/70",
                )}
              >
                {answered ? (
                  <Check className="size-3.5 shrink-0 text-green-500" />
                ) : (
                  <span className="size-3.5 shrink-0 rounded-sm border border-[var(--t3)]/30" />
                )}
                <span ref={active ? activeTitleRef : undefined} className="truncate">
                  {q.title}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Active question */}
      {questions.map((q, qi) => {
        if (isMulti && qi !== activeTab) return null;
        const regularOptions = q.options.filter((o) => !o.isFreeText);
        const freeTextActive = !isBlankMarkdown(freeTexts.get(qi) ?? "");
        const chosenForQ = chosen.get(qi) ?? null;

        return (
          <div key={qi} className="flex flex-col gap-1">
            {/* Title as plain label above options — shown when the title is the
                complete question text (no richer `body`) and it isn't already
                fully visible in a tab: single-question mode always, multi-question
                mode only when the active tab clips the title. */}
            {q.title && !q.body && (!isMulti || activeTitleTruncated) && (
              <p className="mb-1 text-sm font-medium text-[var(--t1)]">{q.title}</p>
            )}

            {/* Full question body — when the tab/question title was truncated (single or multi-question) */}
            {q.body && (
              <MarkdownView
                value={q.body}
                projectId={projectId}
                taskId={taskId}
                repoUrl={editorRepoUrl}
                defaultBranch={editorDefaultBranch}
                className="mb-1 text-sm text-[var(--t1)]"
              />
            )}

            {/* Options — chosen wins UI highlight only when free-text is
                empty; free-text always wins at submit time. */}
            {regularOptions.map((opt) => {
              const isActive =
                !freeTextActive &&
                (q.multiSelect
                  ? (multiChosen.get(qi)?.has(opt.number) ?? false)
                  : chosenForQ?.number === opt.number);
              const [label, desc] = splitLabel(opt.label);
              return (
                <button
                  key={opt.number}
                  type="button"
                  disabled={!readiness.actionsConfirmed || isPending || submitted}
                  onClick={() => {
                    handleChoiceClick(qi, opt);
                  }}
                  className={cn(
                    "group flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-8)] border px-3 py-2 text-left transition-colors",
                    isActive
                      ? "border-primary/40 bg-primary/10"
                      : "border-transparent hover:bg-[var(--bubble)]/50",
                  )}
                >
                  <span
                    className={cn(
                      "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border text-[0.6rem] font-semibold",
                      isActive
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-[var(--t3)]/30 text-[var(--t3)]/60 group-hover:border-[var(--t3)]/50",
                    )}
                  >
                    {isActive ? <Check className="size-2.5" /> : opt.number}
                  </span>
                  {/* text-sm on the wrapper sets a 20px line box, which the
                      circle's mt-0.5 centers on. */}
                  <div className="min-w-0 text-sm">
                    <span
                      className={cn(
                        "font-medium",
                        isActive ? "text-[var(--t1)]" : "text-[var(--t1)]/80",
                      )}
                    >
                      {label}
                    </span>
                    {desc && (
                      <p
                        className={cn(
                          "mt-0.5 text-xs leading-tight",
                          isActive ? "text-[var(--t1)]/60" : "text-[var(--t3)]",
                        )}
                      >
                        {desc}
                      </p>
                    )}
                  </div>
                </button>
              );
            })}

            {/* Free-text — MilkdownEditor (mentions, paste, cmd-enter submit) */}
            <div
              className={cn(
                "flex items-start gap-2.5 rounded-[var(--radius-8)] border px-3 py-1.5 transition-colors",
                freeTextActive ? "border-primary/40 bg-primary/10" : "border-transparent",
              )}
            >
              {/* mt-2 centers the circle on the editor's first line: 1px border
                  + py-1 + half of a 22.75px leading-relaxed line. */}
              <span
                className={cn(
                  "mt-2 flex size-4 shrink-0 items-center justify-center rounded-full border text-[0.6rem] font-semibold",
                  freeTextActive
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-[var(--t3)]/30 text-[var(--t3)]/60",
                )}
              >
                {freeTextActive ? <Check className="size-2.5" /> : regularOptions.length + 1}
              </span>
              <ProseInput
                variant="bare"
                projectId={projectId}
                taskId={taskId}
                repoUrl={editorRepoUrl}
                defaultBranch={editorDefaultBranch}
                uploads={answerUploads}
                wireframe={wireframe}
                attachesDocuments
                offerJoinableRoles={offerJoinableRoles}
                insertRef={insertRefs[qi]}
                composerRef={composerRefs[qi]}
                onReady={() => {
                  handleEditorReady(qi);
                }}
                value={freeTexts.get(qi) ?? ""}
                onChange={(text) => {
                  handleFreeTextChange(qi, text);
                }}
                onSubmit={(text) => {
                  handleSubmit({ qi, text });
                }}
                placeholder={
                  regularOptions.length > 0 ? "Or type your own answer…" : "Type something…"
                }
                ariaLabel={isMulti ? `Your answer: ${q.title}` : "Your answer"}
                className="min-w-0 flex-1 rounded border border-[var(--line)] bg-transparent px-2 py-1 text-sm text-[var(--t1)]"
              />
            </div>
          </div>
        );
      })}

      {/* Footer — Submit + (ask_user only) Dismiss + paperclip + counter */}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {isAsk ? (
          <>
            <Button
              disabled={!readiness.actionsConfirmed || !allAnswered || isPending || uploads.pending}
              onClick={() => {
                handleSubmit();
              }}
              size="sm"
            >
              <PendingIcon pending={isPending} icon={Check} />
              {isMulti ? "Submit answers" : "Answer"}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!readiness.actionsConfirmed || isPending}
              onClick={() => {
                setDismissOpen(true);
              }}
            >
              Dismiss
            </Button>
          </>
        ) : (
          <button
            type="button"
            disabled={!readiness.actionsConfirmed || !allAnswered || isPending || uploads.pending}
            onClick={() => {
              handleSubmit();
            }}
            className={cn(
              "rounded-[var(--radius-8)] px-3 py-1.5 text-xs font-medium transition-colors",
              allAnswered && !isPending && !uploads.pending
                ? "cursor-pointer bg-primary text-primary-foreground hover:bg-primary/80"
                : "cursor-not-allowed bg-[var(--bubble)] text-[var(--t3)]/40",
            )}
          >
            <PendingIcon pending={isPending} icon={Check} /> Submit
          </button>
        )}
        <ComposerAddMenu
          projectId={projectId}
          onFiles={handleFiles}
          wireframe={wireframe}
          disabled={!readiness.actionsConfirmed || uploads.pending || submitted || isPending}
          className="iconbtn size-7 text-[var(--t3)]/60 hover:text-[var(--t3)]"
        />
        {wireframe.element}
        {isMulti && (
          <span className="ml-auto text-xs text-[var(--t3)]">
            {answeredCount}/{questions.length} answered
          </span>
        )}
      </div>
      {!isAsk && submitError ? (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {submitError}
        </p>
      ) : null}
    </div>
  );
}
