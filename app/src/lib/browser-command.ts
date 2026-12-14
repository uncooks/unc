import { z } from "zod";

export const browserCommandKinds = [
  "sendCoordinatorInput",
  "createManager",
  "retryChatDelivery",
  "retryChatRouting",
  "answerUserQuestion",
  "dismissUserQuestion",
  "approvePlan",
  "rejectPlan",
  "commentOnPlan",
  "reviewResult",
  "closeConversation",
  "submitReviewComments",
  "startTask",
  "spawnCoordinator",
  "stopAgent",
  "respawnAgent",
  "pauseTask",
  "resumeTask",
] as const;
export const browserCommandKindSchema = z.enum(browserCommandKinds);
export type BrowserCommandKind = (typeof browserCommandKinds)[number];

export interface CommandOutcome {
  commandId: string;
  kind: BrowserCommandKind;
  replayed: boolean;
  committedVersion: number | null;
  eventId?: string;
  attemptId?: string;
  state?: "accepted" | "accepted_pending" | "refused";
  refusal?: string;
  settleBy?: "event" | "slice";
}

type CanonicalJsonValue =
  | null
  | string
  | number
  | boolean
  | undefined
  | readonly CanonicalJsonValue[]
  | { readonly [key: string]: CanonicalJsonValue };

/** JSON toJSON runs first. Object keys sort with localeCompare, undefined object fields disappear, array order and JSON scalar/Date encoding stay unchanged. */
export function canonicalCommandRequest(input: { commandId: string }): string {
  const { commandId, ...payload } = input;
  void commandId;
  return JSON.stringify(payload, (_key: string, value: CanonicalJsonValue) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter((entry) => entry[1] !== undefined)
        .sort((left, right) => left[0].localeCompare(right[0])),
    );
  });
}

/** Lowercase SHA-256 of the parsed browser input with commandId omitted. */
export async function browserCommandRequestHash(input: { commandId: string }): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalCommandRequest(input)),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
