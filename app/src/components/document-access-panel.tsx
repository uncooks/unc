"use client";

import { Check } from "lucide-react";
import { useRef } from "react";
import type { DocumentAccessRequestJson } from "@/server/db/json-types";
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import { useCommandDraftState } from "@/components/command-draft-provider";
import { useOpenCustomLink } from "@/hooks/use-custom-link-interceptor";
import { parseCustomLink } from "@/lib/custom-link";
import type { MilkdownComposerHandle } from "@/components/milkdown-editor";
import { ProseInput } from "@/components/prose-input";
import { MarkdownView } from "@/components/markdown-view";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { PendingIcon } from "@/components/ui/pending-icon";
import { isBlankMarkdown } from "@/lib/blank-markdown";

/**
 * The answer a Grant sends. Citing a ref in a browser answer is what attaches
 * the document, so the text names exactly the documents the user kept checked.
 */
export function documentAccessGrantAnswer(refs: readonly string[], note: string): string {
  const granted = `Granted access to:\n${refs.map((ref) => `- ${ref}`).join("\n")}`;
  return isBlankMarkdown(note) ? granted : `${granted}\n\n${note.trim()}`;
}

/** The answer a Deny sends. */
export function documentAccessDenyAnswer(note: string): string {
  return isBlankMarkdown(note) ? "Access denied." : `Access denied.\n\n${note.trim()}`;
}

interface DocumentAccessQuestion {
  seq: number;
  targetUser: string | null;
  documentAccess: DocumentAccessRequestJson;
}

/**
 * A pending `request_document_access` question, in the slot an `ask_user`
 * question takes. Grant and Deny both answer the question; the server grants
 * the cited documents and refuses an answer to a list the agent has since grown.
 */
export function DocumentAccessPanel({
  projectId,
  taskId,
  question,
  isPending,
  onAnswer,
}: {
  projectId: string;
  taskId: string;
  question: DocumentAccessQuestion;
  isPending: boolean;
  onAnswer: (answers: string[]) => Promise<void>;
}) {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  // The shared opener resolves the ref's own project, so a linked project's
  // document opens there rather than at the same seq in this task's project.
  const { openCustomLink } = useOpenCustomLink({ projectId, taskId });
  const { documents, messages, version } = question.documentAccess;
  // Keyed by version: a merged request starts again with everything checked.
  const owner = `access:${taskId}:${String(question.seq)}:${String(version)}`;
  const [unchecked, setUnchecked] = useCommandDraftState<string[]>(owner, "unchecked", []);
  const [note, setNote] = useCommandDraftState(owner, "note", "");
  const noteRef = useRef<MilkdownComposerHandle | null>(null);
  const checkedRefs = documents
    .filter((document) => !unchecked.includes(document.documentId))
    .map((document) => document.ref);
  const disabled = !readiness.actionsConfirmed || isPending;

  const send = (answer: string) => {
    void onAnswer([answer]).catch(() => {
      /* The command owner reports the failure; the draft stays. */
    });
  };
  const currentNote = () => noteRef.current?.getMarkdown() ?? note;
  const open = (ref: string) => {
    const link = parseCustomLink(ref);
    if (link) openCustomLink(link, { metaKey: false, ctrlKey: false }, ref);
  };

  return (
    <div
      className="flex flex-col gap-1 py-2 pl-6 max-w-[min(100%,56rem)]"
      data-testid="document-access-panel"
    >
      {question.targetUser && (
        <p className="mb-1 text-xs text-[var(--t3)]">
          asking{" "}
          <span className="font-medium text-[var(--t1)]/80">@user_{question.targetUser}</span>
        </p>
      )}
      <p className="text-sm font-medium text-[var(--t1)]">
        Requesting access to {String(documents.length)}{" "}
        {documents.length === 1 ? "document" : "documents"}
      </p>
      <MarkdownView
        value={messages.join("\n\n")}
        projectId={projectId}
        taskId={taskId}
        className="mb-1 text-sm text-[var(--t1)]"
      />
      <ul className="flex flex-col gap-1">
        {documents.map((document) => (
          <li key={document.documentId} className="flex min-w-0 items-center gap-2.5 py-1">
            <Checkbox
              checked={!unchecked.includes(document.documentId)}
              disabled={disabled}
              aria-label={`Grant ${document.title}`}
              onCheckedChange={(checked) => {
                setUnchecked((previous) =>
                  checked
                    ? previous.filter((id) => id !== document.documentId)
                    : [...previous, document.documentId],
                );
              }}
            />
            <button
              type="button"
              className="min-w-0 cursor-pointer truncate text-left text-sm font-medium text-[var(--t1)] underline-offset-2 hover:underline"
              onClick={() => {
                open(document.ref);
              }}
            >
              {document.title}
            </button>
            <button
              type="button"
              className="min-w-0 cursor-pointer truncate font-mono text-xs text-[var(--t3)] underline-offset-2 hover:underline"
              onClick={() => {
                open(document.ref);
              }}
            >
              {document.ref}
            </button>
          </li>
        ))}
      </ul>
      <ProseInput
        projectId={projectId}
        taskId={taskId}
        value={note}
        onChange={setNote}
        composerRef={noteRef}
        attachesDocuments
        addMenu="none"
        placeholder="Add a note (optional)…"
        ariaLabel="Note"
        className="mt-1 rounded border border-[var(--line)] bg-transparent px-2 py-1 text-sm text-[var(--t1)]"
      />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={disabled || checkedRefs.length === 0}
          onClick={() => {
            send(documentAccessGrantAnswer(checkedRefs, currentNote()));
          }}
        >
          <PendingIcon pending={isPending} icon={Check} />
          Grant access ({String(checkedRefs.length)})
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={() => {
            send(documentAccessDenyAnswer(currentNote()));
          }}
        >
          Deny
        </Button>
      </div>
      <p className="text-xs text-[var(--t3)]">
        Grant attaches the checked documents to this task with edit access. Deny sends your note to
        the coordinator.
      </p>
    </div>
  );
}
