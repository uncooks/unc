import { useViewer } from "@/contexts/viewer";
import { useCommandMutation } from "@/hooks/use-command-mutation";
import type { CommandOverlayEntry } from "@/lib/command-contract";
import type { BoundPendingQuestion } from "@/hooks/use-task-heavy-slices";
import { questionHasAnswer } from "@/lib/question-submission";
import type { UiEventWire } from "@/lib/ui-event-wire";
import { formatUserWire } from "@/lib/wire-names";

interface QuestionTodoFacts {
  seq: number;
  createdByAgentId: number | null;
  parentSeq: number | null;
}

/**
 * The open `ask_user` question of one task, with its answer and dismiss
 * commands. Shared by the task chat and the manager chat so both surfaces
 * answer the same question through the same exact-action commands.
 */
export function usePendingAskUserQuestion(opts: {
  projectId: string;
  taskId: string;
  events: readonly UiEventWire[];
  sliceQuestion: BoundPendingQuestion | null | undefined;
  todos: readonly QuestionTodoFacts[] | undefined;
  questionCommands: readonly CommandOverlayEntry[];
}) {
  const { projectId, taskId, events, sliceQuestion, todos, questionCommands } = opts;
  const pendingQuestion =
    sliceQuestion && !questionHasAnswer(events, taskId, sliceQuestion.seq) ? sliceQuestion : null;
  const viewer = useViewer();
  const questionTodo = todos?.find((todo) => todo.seq === pendingQuestion?.seq);
  const questionRecipient = questionTodo?.createdByAgentId ?? null;
  const answerQuestion = useCommandMutation("answerUserQuestion", {
    projectId,
    taskId,
    ownerRef: taskId,
    surface: "question",
    label: "Answer submitted",
    draft: {
      values: {
        questionText: pendingQuestion?.content ?? "",
        recipientAgentId: questionRecipient,
        questionContents: pendingQuestion?.questions.map((question) => question.content) ?? [],
        questionSenderWire: viewer ? formatUserWire(viewer.name) : null,
        questionParentSeq: questionTodo?.parentSeq ?? null,
      },
    },
  });
  const dismissQuestion = useCommandMutation("dismissUserQuestion", {
    projectId,
    taskId,
    ownerRef: taskId,
    surface: "question",
    label: "Question dismissed",
    draft: {
      values: { questionText: pendingQuestion?.content ?? "", recipientAgentId: questionRecipient },
    },
  });
  const questionCommand = questionCommands.find(
    (entry) => entry.payload.todoSeq === pendingQuestion?.seq,
  );

  const answer = (
    question: BoundPendingQuestion,
    answers: string[],
    attachChannelRefs?: string[],
  ) =>
    answerQuestion
      .mutateAsync({
        projectId,
        taskId,
        todoSeq: question.seq,
        answers,
        ...(question.documentAccess
          ? { expectedDocumentAccessVersion: question.documentAccess.version }
          : {}),
        ...(question.channelAttachment
          ? {
              expectedChannelAttachmentVersion: question.channelAttachment.version,
              attachChannelRefs: attachChannelRefs ?? [],
            }
          : {}),
        action: question.answerAction,
        commandId: crypto.randomUUID(),
      })
      .then((result) => {
        if (!result.ok) throw new Error(result.error);
      });
  const dismiss = (question: BoundPendingQuestion, message: string) =>
    dismissQuestion
      .mutateAsync({
        projectId,
        taskId,
        todoSeq: question.seq,
        message,
        action: question.dismissAction,
        commandId: crypto.randomUUID(),
      })
      .then((result) => {
        if (!result.ok) throw new Error(result.error);
      });

  return {
    pendingQuestion,
    questionCommand,
    isPersisting: answerQuestion.isPersisting || dismissQuestion.isPersisting,
    answer,
    dismiss,
  };
}
