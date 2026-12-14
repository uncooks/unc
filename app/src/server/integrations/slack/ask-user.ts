/** Slack question modal construction and answer extraction. */
import type { UserQuestionItemsJson } from "@/server/db/json-types";
import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import { markdownToMrkdwn, restoreSpans, truncateProtectedSpans } from "./mrkdwn";
/** `callback_id` of the modal the button opens. */
export const ASK_USER_CALLBACK_ID = "unc_ask_user";
/** `private_metadata` schema version — an old modal left open must not be misread. */
export const ASK_USER_METADATA_VERSION = 1;

const SECTION_TEXT_MAX = 3_000;
const OPTION_TEXT_MAX = 75;
const OPTION_MAX = 100;
const INPUT_MAX_CHARS = 3_000;

/* ————————————————————————————————————————————————————————————————————————— */
/*  The question message                                                      */
/* ————————————————————————————————————————————————————————————————————————— */

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

const QUESTION_TRUNCATION_NOTICE =
  "\n\n_(Question truncated by unc; additional text is available in unc.)_";

function plainText(text: string, max = OPTION_TEXT_MAX): JsonObject {
  // Slack rejects an empty `plain_text`, and a question can be whitespace after
  // sanitisation, so the fallback is a visible placeholder rather than "".
  return { type: "plain_text", text: truncate(text.trim() || "(no text)", max), emoji: true };
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  The modal                                                                 */
/* ————————————————————————————————————————————————————————————————————————— */

export interface AskUserModalMetadata {
  v: number;
  /** The action token — re-verified on submission, never trusted as authorization. */
  tok: string;
  /** The `block_actions` response_url, used for the follow-up after submission. */
  r?: string;
}

export function blockId(index: number): { choice: string; text: string } {
  return { choice: `q${String(index)}`, text: `f${String(index)}` };
}

/**
 * Build the modal.
 *
 * Per question: a `section` with the text, then a REQUIRED input, then an
 * optional free-text override when there are choices.
 *
 * The required select is a deliberate divergence from `AskingUserPanel`, which
 * lets a human answer purely in free text. Making both inputs optional would
 * make "neither supplied" representable, and the only way to reject that is
 * `response_action: errors` — which means computing a payload-dependent response
 * on the route promise instead of acking. Slack's own required-field validation
 * doing the work is what lets `view_submission` always be an empty 200.
 */
export function buildAskUserModal(args: {
  questions: UserQuestionItemsJson;
  metadata: AskUserModalMetadata;
  todoSeq: number;
}): JsonObject {
  const blocks: JsonValue[] = [];
  args.questions.forEach((question, index) => {
    const ids = blockId(index);
    const choices = question.choices ?? [];
    const converted = markdownToMrkdwn(question.content.trim() || "(no text)");
    const truncated = truncateProtectedSpans(
      converted.text,
      converted.spans,
      SECTION_TEXT_MAX,
      QUESTION_TRUNCATION_NOTICE,
    );
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: restoreSpans(truncated, converted.spans) },
    });
    if (choices.length > 0) {
      blocks.push({
        type: "input",
        block_id: ids.choice,
        label: plainText(
          args.questions.length > 1 ? `Choice ${String(index + 1)}` : "Choice",
          2000,
        ),
        element: {
          type: "static_select",
          action_id: "choice",
          placeholder: plainText("Pick one"),
          // The VALUE is the index, so a 512-character choice cannot breach
          // Slack's 150-character value limit and the answer never depends on
          // the truncated label.
          options: choices.slice(0, OPTION_MAX).map((choice, choiceIndex) => ({
            text: plainText(choice),
            value: String(choiceIndex),
          })),
        },
      });
    }
    blocks.push({
      type: "input",
      block_id: ids.text,
      // Optional only when a required select already guarantees an answer.
      optional: choices.length > 0,
      label: plainText(
        choices.length > 0 ? "Or answer in your own words (overrides the choice)" : "Answer",
        2000,
      ),
      element: {
        type: "plain_text_input",
        action_id: "text",
        multiline: true,
        max_length: INPUT_MAX_CHARS,
      },
    });
  });

  return {
    type: "modal",
    callback_id: ASK_USER_CALLBACK_ID,
    private_metadata: JSON.stringify(args.metadata),
    // Slack caps a modal title at 24 characters.
    title: plainText(`Question #${String(args.todoSeq)}`, 24),
    submit: plainText("Send", 24),
    close: plainText("Cancel", 24),
    blocks,
  };
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  Reading the submission                                                    */
/* ————————————————————————————————————————————————————————————————————————— */

function stateValue(
  state: JsonValue | undefined,
  block: string,
  action: string,
): JsonObject | null {
  if (state === undefined || !isJsonObject(state)) return null;
  const values: JsonValue | undefined = state.values;
  if (values === undefined || !isJsonObject(values)) return null;
  const blockValues: JsonValue | undefined = values[block];
  if (blockValues === undefined || !isJsonObject(blockValues)) return null;
  const actionValue: JsonValue | undefined = blockValues[action];
  return actionValue !== undefined && isJsonObject(actionValue) ? actionValue : null;
}

/**
 * Turn `view.state.values` into the positional `answers[]` that
 * `answerQuestionCore` consumes.
 *
 * Returns null when the payload cannot be read as an answer to THIS todo, and
 * every narrowing below is load-bearing rather than defensive: the shape is
 * attacker-influenceable in principle, `answers.length` must match
 * `questions.length` or the core throws mid-delivery, and a free-text box that
 * arrives as `null` (Slack sends null, not "", for an untouched optional input)
 * must fall through to the choice rather than being read as an empty answer.
 *
 * Free text wins when non-empty — the panel's rule.
 */
export function extractAskUserAnswers(
  questions: UserQuestionItemsJson,
  viewState: JsonValue | undefined,
): string[] | null {
  const answers: string[] = [];
  for (const [index, question] of questions.entries()) {
    const ids = blockId(index);
    const choices = question.choices ?? [];

    const freeRaw = stateValue(viewState, ids.text, "text")?.value;
    const free = typeof freeRaw === "string" ? freeRaw.trim() : "";
    if (free.length > 0) {
      answers.push(free);
      continue;
    }

    if (choices.length === 0) return null; // required input, so empty is malformed

    const selected: JsonValue | undefined = stateValue(
      viewState,
      ids.choice,
      "choice",
    )?.selected_option;
    if (selected === undefined || !isJsonObject(selected) || typeof selected.value !== "string")
      return null;
    // The value is an index we minted. Anything else — a non-integer, a
    // negative, one past the end — is a payload we did not produce.
    if (!/^\d+$/.test(selected.value)) return null;
    const choiceIndex = Number(selected.value);
    const choice = choices[choiceIndex];
    if (choice === undefined) return null;
    answers.push(choice);
  }
  return answers.length === questions.length ? answers : null;
}
