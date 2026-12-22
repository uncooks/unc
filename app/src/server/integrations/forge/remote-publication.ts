import { TRPCError } from "@trpc/server";
import type { JsonObject } from "@/lib/json-value";
import { assertRemoteCoverageHeld } from "@/server/git/remote-connection";
import type { Tx } from "@/server/task-state/tx";
import {
  forgeConnectionKey,
  forgeRemoteSubscriptionConfigSchema,
  type ForgeProvider,
  type ForgeRemoteAuthority,
} from "./contracts";
import {
  forgeRemoteRef,
  lockForgeRemoteTargets,
  matchesForgeRemoteSubscription,
  revalidateForgeRemoteAuthority,
} from "./remote-authority";

const publications = new WeakMap<Tx, ForgeRemoteAuthority>();
const preparedLoopRepositories = new WeakMap<Tx, ForgeRemoteAuthority>();

/** Manual loop metadata can be saved before activation, but only on the exact live grant. */
export async function prepareForgeLoopPublication(tx: Tx, frozen: ForgeRemoteAuthority) {
  await lockForgeRemoteTargets(tx, [forgeRemoteRef(frozen)]);
  if (!(await revalidateForgeRemoteAuthority(tx, frozen, { activation: "epoch" })))
    throw new TRPCError({ code: "CONFLICT", message: "Repository authorization changed" });
  preparedLoopRepositories.set(tx, frozen);
}

/** Trusted setup/seed root, after metadata and exact remote owners are held. */
export async function withForgeRemotePublication<T>(
  tx: Tx,
  frozen: ForgeRemoteAuthority,
  publish: () => Promise<T>,
): Promise<T> {
  const prior = publications.get(tx);
  if (prior) {
    if (prior !== frozen) throw new Error("Remote Forge publication scope changed");
    return publish();
  }
  assertRemoteCoverageHeld(tx, frozen.accountId);
  async function check() {
    if (!(await revalidateForgeRemoteAuthority(tx, frozen, { activation: "enabled" })))
      throw new TRPCError({ code: "CONFLICT", message: "Repository authorization changed" });
  }
  await check();
  publications.set(tx, frozen);
  try {
    const result = await publish();
    await check();
    return result;
  } finally {
    publications.delete(tx);
  }
}

/** No caller-provided config can opt into this path; the prepared transaction does. */
export function checkForgeRemotePublication(
  tx: Tx,
  provider: ForgeProvider,
  input: { accountId: string; projectId: string; config: JsonObject },
) {
  const frozen = publications.get(tx) ?? preparedLoopRepositories.get(tx);
  if (!frozen) return null;
  const parsed = forgeRemoteSubscriptionConfigSchema.safeParse(input.config);
  if (
    !parsed.success ||
    frozen.provider !== provider ||
    frozen.accountId !== input.accountId ||
    frozen.anchor.projectId !== input.projectId ||
    !matchesForgeRemoteSubscription(frozen, parsed.data)
  )
    return { refused: "repository_identity_mismatch" as const };
  return {
    ok: true as const,
    normalized: parsed.data,
    connectionKey: forgeConnectionKey(provider, frozen.config),
  };
}
