import { AsyncLocalStorage } from "node:async_hooks";
import type { z } from "zod";
import type { codeTokenResponseSchema, uncCloudIdTokenClaimsSchema } from "./protocol";

export type CloudCallbackError =
  | "cloud_link_failed"
  | "cloud_access_denied"
  | "cloud_registration_changed"
  | "cloud_unlink_first"
  | "cloud_account_in_use"
  | "cloud_newer_link"
  | "cloud_canceled"
  | "cloud_insufficient_org_role"
  | "cloud_instance_unreachable";

export interface CloudGrantRef {
  userId: string;
  clientId: string;
  gid: string;
}

interface CloudExchange extends CloudGrantRef {
  redirectUri: string;
  expiresAt: Date;
  token: z.infer<typeof codeTokenResponseSchema>;
}

export interface VerifiedCloudGrant extends CloudExchange {
  claims: z.infer<typeof uncCloudIdTokenClaimsSchema>;
}

interface CallbackSession {
  callbackURL?: string;
  errorURL?: string;
  refusal?: CloudCallbackError;
  exchange?: CloudExchange;
  grant?: VerifiedCloudGrant;
  committed?: CloudGrantRef & { gen: number };
}

const state = new AsyncLocalStorage<CallbackSession>();

export function runWithUncCloudCallback<T>(fn: (session: CallbackSession) => T): T {
  const session: CallbackSession = {};
  return state.run(session, () => fn(session));
}

function sameOriginTarget(value: string | undefined, origin: string) {
  if (!value) return undefined;
  const url = URL.parse(value, origin);
  if (!url || url.origin !== origin || url.username || url.password) return undefined;
  url.searchParams.delete("error");
  url.searchParams.delete("error_description");
  return url.toString();
}

/** Read return URLs from Better Auth’s validated OAuth state. */
export function recordCloudReturnURLs(
  saved: { callbackURL?: string; errorURL?: string },
  origin: string,
) {
  const session = state.getStore();
  if (!session) return;
  session.callbackURL = sameOriginTarget(saved.callbackURL, origin);
  session.errorURL = sameOriginTarget(saved.errorURL, origin);
}

export function recordCloudRefusal(code: CloudCallbackError): void {
  const session = state.getStore();
  if (session) session.refusal ??= code;
}

export function recordCloudExchange(exchange: CloudExchange): void {
  const session = state.getStore();
  if (!session) throw new Error("unc cloud callback context missing");
  session.exchange = exchange;
}

export function readCloudExchange() {
  return state.getStore()?.exchange;
}

export function recordVerifiedCloudGrant(grant: VerifiedCloudGrant): void {
  const session = state.getStore();
  if (!session) throw new Error("unc cloud callback context missing");
  session.grant = grant;
}

export function readVerifiedCloudGrant() {
  return state.getStore()?.grant;
}

export function recordCommittedCloudGrant(grant: CloudGrantRef & { gen: number }): void {
  const session = state.getStore();
  if (session) session.committed = grant;
}
