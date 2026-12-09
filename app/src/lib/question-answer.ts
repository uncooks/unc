export interface QuestionAnswer {
  question: string;
  answer: string;
}

/** A question todo's answers matched to its questions. */
export type MatchedQuestionAnswers =
  | { kind: "single"; answer: string }
  | { kind: "multi"; pairs: readonly QuestionAnswer[] };

/**
 * Answers matched to the todo's questions. A todo with several questions takes
 * exactly one answer per question; any other todo takes its first answer.
 * Null when the answers cannot be matched.
 */
export function matchQuestionAnswers(
  questions: readonly string[],
  answers: readonly string[],
): MatchedQuestionAnswers | null {
  if (questions.length <= 1) {
    const [answer] = answers;
    return answer === undefined ? null : { kind: "single", answer };
  }
  if (answers.length !== questions.length) return null;
  const pairs: QuestionAnswer[] = [];
  for (const [index, question] of questions.entries()) {
    const answer = answers[index];
    if (answer === undefined) return null;
    pairs.push({ question, answer });
  }
  return { kind: "multi", pairs };
}

/** ` (re: blocker #N)` for a question raised under a blocker, otherwise empty. */
export function formatBlockerReference(parentSeq: number | null): string {
  return parentSeq !== null ? ` (re: blocker #${String(parentSeq)})` : "";
}

/** `[question #N answered] by <sender>`, with the blocker it was raised under. */
export function formatQuestionAnsweredHead(
  senderWire: string,
  seq: number,
  parentSeq: number | null,
): string {
  return `[question #${String(seq)} answered] by ${senderWire}${formatBlockerReference(parentSeq)}`;
}

/** Numbered question text shared by transcript bodies and agent delivery. */
export function formatQuestionAnswerLines(pairs: readonly QuestionAnswer[]): string {
  return pairs
    .map(({ question, answer }, index) => {
      const shown = question.length > 50 ? question.slice(0, 50) + "…" : question;
      return `${String(index + 1)}. ${shown}: ${answer}`;
    })
    .join("\n");
}

/** The persisted answer body, also rendered while a browser command is pending. */
export function formatQuestionAnswerBody(
  answered: MatchedQuestionAnswers,
  senderWire: string,
  seq: number,
  parentSeq: number | null,
): string {
  if (answered.kind === "single") return answered.answer;
  return `${formatQuestionAnsweredHead(senderWire, seq, parentSeq)}:\n${formatQuestionAnswerLines(answered.pairs)}`;
}
