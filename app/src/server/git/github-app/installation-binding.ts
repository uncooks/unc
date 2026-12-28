import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { and, eq, sql } from "drizzle-orm";
import {
  accounts,
  accountIntegrations as integrations,
  externalFailureCredentialEpochs as epochs,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { lockProjectCoverage } from "../remote-connection";

export interface InstallationBinding {
  accountId: string;
  integrationId: string;
  epoch: number;
}

export const appEpoch = sql<number>`coalesce((select ${epochs.epoch} from ${epochs} where
  ${epochs.accountId}=${integrations.accountId} and ${epochs.credentialKey}='app:'||${integrations.id}),0)`.mapWith(
  Number,
);

export function installationLockSql(installationId: number) {
  return sql`pg_advisory_xact_lock(hashtextextended(${"github_app_installation|" + String(installationId)}, 0))`;
}

export async function currentBinding(tx: Tx, id: string): Promise<InstallationBinding | null> {
  const [binding] = await tx
    .select({ accountId: integrations.accountId, integrationId: integrations.id, epoch: appEpoch })
    .from(integrations)
    .where(and(eq(integrations.provider, "github_app"), eq(integrations.externalId, id)));
  return binding ?? null;
}

export function sameBinding(a: InstallationBinding | null, b: InstallationBinding | null) {
  return (
    a?.accountId === b?.accountId && a?.integrationId === b?.integrationId && a?.epoch === b?.epoch
  );
}

export class InstallationBindingChangedError extends Error {
  constructor() {
    super("Installation binding changed");
    this.name = "InstallationBindingChangedError";
  }
}

/** `expected` carries the binding an earlier attempt observed, null for an unbound installation. */
export async function lockIngressBinding(
  tx: Tx,
  id: string,
  routed = false,
  expected?: InstallationBinding | null,
) {
  const original = expected === undefined ? await currentBinding(tx, id) : expected;
  if (original) {
    if (routed) await lockProjectCoverage(tx, original.accountId, []);
    else {
      // A lifecycle receipt waits behind its own reconcile, not unrelated definitions.
      await lockAccountNotDeleting(tx, original.accountId);
      await tx
        .select({ id: integrations.id })
        .from(integrations)
        .where(eq(integrations.id, original.integrationId))
        .for("key share");
    }
  } else {
    await tx.execute(sql`select ${installationLockSql(Number(id))}`);
  }
  if (!sameBinding(original, await currentBinding(tx, id)))
    throw new InstallationBindingChangedError();
  return original;
}

/** Serialize response-time signals with Remove, reconnect and final account deletion.
 * The account lock precedes the integration, never the other way round. */
export async function lockCurrentBinding(
  tx: Tx,
  id: string,
  expected: InstallationBinding | null,
  mode: "definition" | "receipt" = "definition",
) {
  if (expected) {
    const [active] = await tx
      .select({ id: accounts.id })
      .from(accounts)
      .where(and(eq(accounts.id, expected.accountId), sql`${accounts.deletionStartedAt} is null`))
      .for("share");
    if (!active) return false;
    await tx
      .select({ id: integrations.id })
      .from(integrations)
      .where(
        and(
          eq(integrations.id, expected.integrationId),
          eq(integrations.accountId, expected.accountId),
        ),
      )
      .for(mode === "receipt" ? "key share" : "update");
  } else await tx.execute(sql`select ${installationLockSql(Number(id))}`);
  return sameBinding(expected, await currentBinding(tx, id));
}
