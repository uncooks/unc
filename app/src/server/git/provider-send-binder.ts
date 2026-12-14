import { AsyncLocalStorage } from "node:async_hooks";
import type { ResolvedGitCredential } from "./credentials";

export interface ProviderSendInput {
  operation: string;
  credential: ResolvedGitCredential;
  fresh: boolean;
}
export interface ProviderSendBinder {
  /** The enclosing durable owner re-arms a certified-unsent provider send. */
  nonWaiting?: true;
  tracks(operation: string): boolean;
  prepare?(operation: string): Promise<void>;
  run<T>(input: ProviderSendInput, send: () => Promise<T>): Promise<T>;
}
const scope = new AsyncLocalStorage<ProviderSendBinder>();
/** One opt-in owner context, shared by pre-issuance preparation and every actual send. */
export function withProviderSendBinder<T>(binder: ProviderSendBinder, run: () => T): T {
  return scope.run(binder, run);
}
export function currentProviderSendBinder(): ProviderSendBinder | undefined {
  return scope.getStore();
}
export function runProviderSend<T>(input: ProviderSendInput, send: () => Promise<T>): Promise<T> {
  const binder = scope.getStore();
  return binder?.tracks(input.operation) ? binder.run(input, send) : send();
}
