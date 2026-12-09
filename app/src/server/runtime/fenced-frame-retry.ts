import { getDb } from "@/server/db/client";
import { withDbRetry, type DbRetryOptions } from "@/server/db/retry";
import { flushCommitEffects } from "@/server/engine/spawn-repair";
import {
  collectCommitEffects,
  handOffCommittedEffects,
  hasCommitEffects,
} from "@/server/task-state/effects/deferred-dispatch";
import { withExpectedLockContention } from "@/server/tracing/expected-contention";

/** A frame waits in its existing delivery lane; every attempt owns a fresh DB transaction. */
export async function withRuntimeFencedFrameRetry<T>(
  attempt: () => Promise<T>,
  retry: Pick<DbRetryOptions, "sleep" | "random"> = {},
): Promise<T> {
  const committed = await withDbRetry(
    async () => {
      // Only the committed attempt hands effects over. External work stays outside retry/telemetry.
      const collected = await withExpectedLockContention(() =>
        collectCommitEffects("scope", attempt),
      );
      if (!collected.ok) return collected.rethrow();
      return collected;
    },
    {
      extraRetryableCodes: new Set(["55P03"]),
      maxRetries: 8,
      budgetMs: 45_000,
      baseDelayMs: 100,
      maxDelayMs: 12_900,
      ...retry,
    },
  );
  const effects = handOffCommittedEffects(committed.effects);
  if (hasCommitEffects(effects))
    await flushCommitEffects(getDb(), effects, {
      awaitStarted: false,
      retainSettledConversationRevive: false,
    });
  return committed.value;
}
