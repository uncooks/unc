/**
 * Signed value of the Result card details panel's identity link control
 * (`result_card_link`). The value names the card, the exact attempt, the
 * frozen task ref and the action; the MAC keeps a forged or edited value from
 * starting the link flow. A verified token is a lookup key: the handler still
 * re-reads the card and attempt state. Decision buttons are not signed here.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { serverEnv } from "@/env/server";

export const RESULT_CARD_TOKEN_PREFIX = "slack-result-card:";

/** Slack's limit on a Work Object action `value`. */
const MAX_TOKEN_LENGTH = 2000;

/** Decision buttons are routing capabilities; only the identity link control signs here. */
export const resultCardActions = ["link"] as const;
export type ResultCardAction = (typeof resultCardActions)[number];

export interface ResultCardActionTarget {
  cardId: string;
  attemptId: string;
  refId: string;
  action: ResultCardAction;
}

function isResultCardAction(value: string): value is ResultCardAction {
  return (resultCardActions as readonly string[]).includes(value);
}

function mac(target: ResultCardActionTarget): string {
  return createHmac("sha256", serverEnv().BETTER_AUTH_SECRET)
    .update(
      `${RESULT_CARD_TOKEN_PREFIX}${target.cardId}:${target.attemptId}:${target.refId}:${target.action}`,
    )
    .digest("base64url");
}

export function signResultCardAction(target: ResultCardActionTarget): string {
  for (const part of [target.cardId, target.attemptId, target.refId]) {
    if (part === "" || part.includes(".") || part.includes(":")) {
      throw new Error("Result card token parts must be non-empty and free of '.' and ':'");
    }
  }
  const value = `${RESULT_CARD_TOKEN_PREFIX}${target.cardId}.${target.attemptId}.${target.refId}.${target.action}.${mac(target)}`;
  if (value.length > MAX_TOKEN_LENGTH) {
    throw new Error("Result card token exceeds Slack's action value limit");
  }
  return value;
}

/** The target a token names, or null for a value that is not a valid Result card token. */
export function verifyResultCardAction(value: string): ResultCardActionTarget | null {
  if (value.length > MAX_TOKEN_LENGTH || !value.startsWith(RESULT_CARD_TOKEN_PREFIX)) return null;
  const parts = value.slice(RESULT_CARD_TOKEN_PREFIX.length).split(".");
  if (parts.length !== 5) return null;
  const [cardId, attemptId, refId, action, provided] = parts;
  if (!cardId || !attemptId || !refId || !action || !provided) return null;
  if (!isResultCardAction(action)) return null;
  const target = { cardId, attemptId, refId, action };
  const expected = mac(target);
  // Length-guarded before `timingSafeEqual`, which throws on a length mismatch.
  if (provided.length !== expected.length) return null;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(provided)) ? target : null;
}
