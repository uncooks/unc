import { prevalidateCapabilityPress } from "../routing/capability-prevalidation";
import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { admitAndProcessNow, IntegrationAdmissionRefused } from "../routing/admission";
import { RoutingRetry } from "../routing/settlement";
import { getCapabilityHandler } from "../routing/registry";
import { jsonValueSchema } from "@/lib/json-value";
import {
  parseResultAcceptanceRefusalReason,
  resultAcceptanceRefusalWarning,
} from "@/lib/result-acceptance-refusal";
import type { SlackPressContext, NormalizedSlackPress } from "./press-normalize";
import {
  defaultAccountSlackClientFactory,
  type AccountSlackClientFactory,
  type SlackAccountIntegrationRow,
} from "./client";

const modalIntent = z.object({
  ui: z.literal("modal"),
  view: z.record(z.string(), jsonValueSchema),
});
export const SLACK_PRESS_INLINE_MS = 1800;

/** Bound of each Slack call that answers a press. */
const SLACK_PRESS_RESPONSE_TIMEOUT_MS = 600;

/** A handler returns data, never a persisted Slack trigger or response URL. */
export async function respondToSlackPress(
  installation: SlackAccountIntegrationRow,
  transient: SlackPressContext,
  result: { decision: string | null; reason: string | null; actionResult?: JsonValue | null },
  options: {
    clientFactory?: AccountSlackClientFactory;
    opener?: boolean;
    allowModal?: boolean;
  } = {},
): Promise<void> {
  const client = (options.clientFactory ?? defaultAccountSlackClientFactory)(installation);
  const modal = modalIntent.safeParse(result.actionResult);
  const signal = AbortSignal.timeout(SLACK_PRESS_RESPONSE_TIMEOUT_MS);
  let modalFailed = false;
  if (
    options.allowModal !== false &&
    options.opener &&
    result.decision === "action" &&
    modal.success &&
    transient.triggerId
  ) {
    try {
      const view = modal.data.view;
      let metadata: Record<string, JsonValue> = {};
      if (typeof view.private_metadata === "string") {
        const parsed = z
          .record(z.string(), jsonValueSchema)
          .safeParse(JSON.parse(view.private_metadata));
        if (parsed.success) metadata = parsed.data;
      }
      await client.viewsOpen(
        {
          trigger_id: transient.triggerId,
          view: {
            ...view,
            private_metadata: JSON.stringify({
              ...metadata,
              r: transient.responseUrl,
              c: transient.channelId,
            }),
          },
        },
        { signal },
      );
      return;
    } catch {
      modalFailed = true;
    }
  }
  const confirmation = z
    .object({ confirmation: z.string().min(1).max(10000) })
    .safeParse(result.actionResult);
  const acceptanceRefusal =
    result.decision === "refused" && result.reason
      ? parseResultAcceptanceRefusalReason(result.reason)
      : null;
  const text = modalFailed
    ? "This form could not be opened. Press again to retry."
    : acceptanceRefusal
      ? resultAcceptanceRefusalWarning(acceptanceRefusal.cause, acceptanceRefusal.disposition)
      : result.decision === "action"
        ? result.reason === "already_applied"
          ? `This action has already been applied.${confirmation.success ? `\n${confirmation.data.confirmation}` : ""}`
          : confirmation.success
            ? confirmation.data.confirmation
            : result.actionResult &&
                typeof result.actionResult === "object" &&
                !Array.isArray(result.actionResult) &&
                result.actionResult.ui === "feedback" &&
                typeof result.actionResult.text === "string"
              ? result.actionResult.text
              : "Action applied."
        : result.reason === "inline_timeout" || result.reason === "delivery_processing"
          ? "This action is still processing. Press again to check it."
          : "This action is no longer available, or you do not have permission. Reopen the latest control and try again.";
  const postEphemeral = (channel: string, bounded: AbortSignal) =>
    client.chatPostEphemeral(
      { channel, user: transient.providerUserId, text, maxRetries: 0 },
      { signal: bounded },
    );
  try {
    if (transient.responseUrl) {
      try {
        await client.postInteractionResponse(
          { responseUrl: transient.responseUrl, text },
          { signal },
        );
      } catch (error) {
        // An acceptance warning names what the user must wait for; an
        // unusable response URL falls back to an ephemeral message.
        if (!acceptanceRefusal || !transient.channelId) throw error;
        await postEphemeral(
          transient.channelId,
          AbortSignal.timeout(SLACK_PRESS_RESPONSE_TIMEOUT_MS),
        );
      }
    } else if (transient.channelId) await postEphemeral(transient.channelId, signal);
  } catch {
    /* UI feedback never changes a committed action receipt. */
  }
}

/**
 * Press kinds whose refusal can be a Result acceptance refusal, the only late
 * outcome a "still processing" reply is followed up with.
 */
const RESULT_ACCEPTANCE_PRESS_KINDS: ReadonlySet<string> = new Set([
  "result.accept",
  "result.publish_confirm",
]);

/**
 * How long the continuation waits for a routing worker's decision on a
 * Result acceptance press after the inline wait gave up.
 */
const SLACK_PRESS_FOLLOW_UP_WAIT_MS = 60_000;

/** Durable admission is retained even if the transient HTTP/UI budget expires. */
export async function processSlackPressInline(
  db: AppDb,
  installation: SlackAccountIntegrationRow,
  press: NormalizedSlackPress,
  options: {
    clientFactory?: AccountSlackClientFactory;
    budgetMs?: number;
    after(work: () => Promise<void>): void;
  },
): Promise<void> {
  const budgetMs = options.budgetMs ?? SLACK_PRESS_INLINE_MS;
  const work = (async () => {
    const validation = await prevalidateCapabilityPress(db, press.occurrence);
    if (validation && "refused" in validation)
      return { decision: "refused", reason: validation.refused, actionResult: null };
    // A routing worker may lease the delivery first: wait for its decision within the budget.
    return admitAndProcessNow(press.occurrence, db, { decisionWaitMs: budgetMs });
  })().catch((error) => ({
    decision: "refused",
    reason:
      error instanceof IntegrationAdmissionRefused
        ? "admission_refused"
        : error instanceof RoutingRetry
          ? "delivery_processing"
          : "press_unavailable",
    actionResult: null,
  }));
  let toldStillProcessing = false;
  let markReplied: () => void = () => undefined;
  const replied = new Promise<void>((resolve) => {
    markReplied = resolve;
  });
  // Keep work alive after the response without giving a delayed worker the expired trigger.
  options.after(async () => {
    let late = await work;
    await replied;
    // A Result acceptance refusal that outlived the inline reply already told
    // the user "still processing"; follow up with what to wait for.
    if (!toldStillProcessing) return;
    if (!RESULT_ACCEPTANCE_PRESS_KINDS.has(press.occurrence.capabilityTarget?.kind ?? "")) return;
    if (late.decision === "refused" && late.reason === "delivery_processing") {
      // A routing worker owns the press: wait, bounded, for its decision.
      const pending = late;
      late = await admitAndProcessNow(press.occurrence, db, {
        decisionWaitMs: SLACK_PRESS_FOLLOW_UP_WAIT_MS,
      }).catch(() => pending);
    }
    if (late.decision !== "refused" || !late.reason) return;
    if (!parseResultAcceptanceRefusalReason(late.reason)) return;
    await respondToSlackPress(installation, press.transient, late, {
      clientFactory: options.clientFactory,
      allowModal: false,
    });
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    work,
    new Promise<{ decision: string; reason: string; actionResult: null }>((resolve) => {
      timer = setTimeout(() => {
        resolve({ decision: "refused", reason: "inline_timeout", actionResult: null });
      }, budgetMs);
    }),
  ]);
  clearTimeout(timer);
  toldStillProcessing =
    result.decision === "refused" &&
    (result.reason === "inline_timeout" || result.reason === "delivery_processing");
  try {
    await respondToSlackPress(installation, press.transient, result, {
      clientFactory: options.clientFactory,
      opener:
        getCapabilityHandler(press.occurrence.capabilityTarget?.kind ?? "")?.opensModal === true,
      allowModal: result.reason !== "inline_timeout",
    });
  } finally {
    markReplied();
  }
}
