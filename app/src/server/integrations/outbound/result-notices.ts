import type { AppDb } from "@/server/db/client";
import type { taskChannels } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  getIntegrationProvider,
  listIntegrationProviders,
  type ChannelOutboundSpec,
} from "../routing/registry";

type ResultNoticeHook = NonNullable<ChannelOutboundSpec["armResultNotice"]>;
type ResultNoticeInput = Parameters<ResultNoticeHook>[1];
type ResultNoticeBatch = Map<ResultNoticeHook, Map<string, ResultNoticeInput>>;
const resultNoticeBatches = new WeakMap<object, ResultNoticeBatch>();

/** Savepoint handles and transaction proxies share the owning Drizzle session. */
function transactionKey(tx: Tx): object {
  if ("session" in tx && typeof tx.session === "object" && tx.session !== null) return tx.session;
  throw new Error("Result notice batching requires a transaction");
}

/** Flush final Result state once per provider/attempt before the owning transaction returns. */
export async function withResultNoticeBatch<T>(tx: Tx, run: () => Promise<T>): Promise<T> {
  const key = transactionKey(tx);
  const parent = resultNoticeBatches.get(key);
  // Nested failures discard their own registrations without losing an outer scope's demand.
  const batch: ResultNoticeBatch = new Map(
    [...(parent ?? [])].map(([hook, inputs]) => [hook, new Map(inputs)]),
  );
  resultNoticeBatches.set(key, batch);
  try {
    const result = await run();
    if (parent) {
      parent.clear();
      for (const [hook, inputs] of batch) parent.set(hook, inputs);
    } else {
      resultNoticeBatches.delete(key);
      for (const [hook, inputs] of batch) {
        for (const input of inputs.values()) await hook(tx, input);
      }
    }
    return result;
  } finally {
    if (parent) resultNoticeBatches.set(key, parent);
    else resultNoticeBatches.delete(key);
  }
}

function projectionSpecs(channels?: (typeof taskChannels.$inferSelect)[]) {
  return channels
    ? channels.flatMap((channel) => {
        const spec = getIntegrationProvider(channel.provider).channelKinds?.[channel.kind]
          ?.outbound;
        return spec ? [spec] : [];
      })
    : listIntegrationProviders().flatMap((provider) =>
        Object.values(provider.channelKinds ?? {}).flatMap((kind) =>
          kind.outbound ? [kind.outbound] : [],
        ),
      );
}

/** Lifecycle facts and terminal notices share the same provider-owned Result projection boundary. */
export async function armResultNotice(
  db: AppDb | Tx,
  input: { attemptId: string; deleted?: boolean },
  channels?: (typeof taskChannels.$inferSelect)[],
): Promise<void> {
  const hooks = new Set(
    projectionSpecs(channels).flatMap((spec) =>
      spec.armResultNotice ? [spec.armResultNotice] : [],
    ),
  );
  const batch = "rollback" in db ? resultNoticeBatches.get(transactionKey(db)) : undefined;
  for (const hook of hooks) {
    if (!batch) {
      await hook(db, input);
      continue;
    }
    let inputs = batch.get(hook);
    if (!inputs) {
      inputs = new Map();
      batch.set(hook, inputs);
    }
    const previous = inputs.get(input.attemptId);
    inputs.set(input.attemptId, {
      attemptId: input.attemptId,
      ...(previous?.deleted || input.deleted ? { deleted: true } : {}),
    });
  }
}

export async function refreshPublishedResultNoticesForDocument(
  db: AppDb | Tx,
  documentId: string,
): Promise<void> {
  const hooks = new Set(
    projectionSpecs().flatMap((spec) =>
      spec.refreshPublishedResultForDocument ? [spec.refreshPublishedResultForDocument] : [],
    ),
  );
  for (const hook of hooks) await hook(db, documentId);
}
