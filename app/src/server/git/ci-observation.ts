import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import type { GitProvider } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

export interface CiObservedInput {
  accountId: string;
  provider: GitProvider;
  host: string;
  forgeRepoId: string;
  sha: string;
  prNumber?: number;
}
export interface GitProviderHooks {
  onCiObserved?: (tx: Tx, input: CiObservedInput) => Promise<void>;
}
const hooks = new Map<GitProvider, GitProviderHooks>();
export function registerGitProviderHooks(provider: GitProvider, value: GitProviderHooks): void {
  hooks.set(provider, value);
}
/** Optional provider-owned demand projection; called under the recovery transaction's owner fences. */
export async function notifyCiObserved(tx: Tx, input: CiObservedInput): Promise<void> {
  ensureRoutingProviders();
  await hooks.get(input.provider)?.onCiObserved?.(tx, input);
}
