import { and, asc, count, eq, inArray, or, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { serverEnv } from "@/env/server";
import { kbsTrustAnchorSchema, kbsUrlSchema, type AccountKeyBundle } from "@/lib/kbs-account-key";
import {
  accounts,
  accountKeys,
  gitPushRequests,
  projects,
  runtimes,
  secrets,
} from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { dbNow } from "@/server/db/sql-clock";
import { verifyAccountKeyBundle } from "./account-key-bundle";

export function isHostedKbs(account: {
  kbsUrl: string | null;
  kbsTrustAnchor: typeof accounts.$inferSelect.kbsTrustAnchor;
}): boolean {
  const hosted = serverEnv().UNC_HOSTED_KBS;
  if (!hosted || !account.kbsUrl || !account.kbsTrustAnchor) return false;
  const anchor = kbsTrustAnchorSchema.parse(account.kbsTrustAnchor);
  return (
    kbsUrlSchema.parse(account.kbsUrl) === hosted.url &&
    anchor.x === hosted.trustAnchor.x &&
    anchor.y === hosted.trustAnchor.y
  );
}

/** Account locking serializes manual registration and hosted retry. */
export async function registerAccountKey(
  db: AppDbOrTx,
  accountId: string,
  bundle: AccountKeyBundle,
): Promise<void> {
  const [account] = await db
    .select()
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .for("no key update");
  if (!account?.kbsUrl || account.kbsAuthorityType !== "trustee")
    throw new TRPCError({ code: "BAD_REQUEST", message: "Account has no remote KBS" });
  const [active] = await db
    .select({ id: accountKeys.id })
    .from(accountKeys)
    .where(and(eq(accountKeys.accountId, accountId), eq(accountKeys.status, "active")))
    .limit(1);
  if (active)
    throw new TRPCError({ code: "CONFLICT", message: "Account key is already registered" });
  try {
    await verifyAccountKeyBundle(
      bundle,
      { accountId },
      kbsTrustAnchorSchema.parse(account.kbsTrustAnchor),
    );
  } catch {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid account key bundle" });
  }
  await db.insert(accountKeys).values({
    id: bundle.kid,
    accountId,
    publicKey: bundle.publicKey,
    authoritySignature: bundle.signature,
    privateKeyWrapped: null,
    status: "active",
  });
}

const generationFences = new WeakMap<AppDbOrTx, Map<string, "share" | "update">>();

/**
 * Producers lock their owner rows (including account FK KEY SHARE), then keys FOR SHARE.
 * Demand-producing puts (allowRetiringKey) and store reports take FOR UPDATE upfront:
 * updating a due column after SHARE would deadlock concurrent lock upgrades.
 * Custody locks the account FOR NO KEY UPDATE, then keys FOR UPDATE. The account
 * lock admits producer FK checks so retirement cannot deadlock their inserts.
 * PostgreSQL race tests must exercise both acquisition orders with real FK writes.
 */
export async function lockAccountKeyGenerations(
  tx: AppDbOrTx,
  accountId: string,
  mode: "share" | "update" = "share",
): Promise<void> {
  const held = generationFences.get(tx)?.get(accountId);
  if (held === "share" && mode === "update")
    throw new Error("Account key fence cannot upgrade SHARE to UPDATE");
  if (held) return;
  await tx
    .select({ id: accountKeys.id })
    .from(accountKeys)
    .where(eq(accountKeys.accountId, accountId))
    .orderBy(asc(accountKeys.id))
    .for(mode);
  let fences = generationFences.get(tx);
  if (!fences) {
    fences = new Map();
    generationFences.set(tx, fences);
  }
  fences.set(accountId, mode);
}

export async function requireRemoteAccount(db: AppDbOrTx, accountId: string) {
  const [account] = await db.select().from(accounts).where(eq(accounts.id, accountId));
  if (!account?.kbsUrl || account.kbsAuthorityType !== "trustee")
    throw new TRPCError({ code: "BAD_REQUEST", message: "Account has no remote KBS" });
  return account;
}

/** Install a signed public generation without ever holding its private half. */
export async function rotateAccountKeyRegistration(
  tx: AppDbOrTx,
  accountId: string,
  expectedKid: string,
  bundle: AccountKeyBundle,
): Promise<void> {
  await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .for("no key update");
  const account = await requireRemoteAccount(tx, accountId);
  try {
    await verifyAccountKeyBundle(
      bundle,
      { accountId },
      kbsTrustAnchorSchema.parse(account.kbsTrustAnchor),
    );
  } catch {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid account key bundle" });
  }
  await lockAccountKeyGenerations(tx, accountId, "update");
  const keys = await tx.select().from(accountKeys).where(eq(accountKeys.accountId, accountId));
  const active = keys.find((key) => key.status === "active");
  const retiring = keys.find((key) => key.status === "retiring");
  if (
    active?.id === bundle.kid &&
    retiring?.id === expectedKid &&
    active.publicKey === bundle.publicKey &&
    active.authoritySignature === bundle.signature
  )
    return;
  if (active?.id !== expectedKid || retiring)
    throw new TRPCError({
      code: "CONFLICT",
      message: "Account key rotation changed or is in progress",
    });
  const [existing] = await tx
    .select({ id: accountKeys.id })
    .from(accountKeys)
    .where(eq(accountKeys.id, bundle.kid));
  if (existing)
    throw new TRPCError({ code: "CONFLICT", message: "Account key generation already exists" });
  await tx
    .update(accountKeys)
    .set({ status: "retiring", resealDueAt: dbNow() })
    .where(eq(accountKeys.id, expectedKid));
  await tx.insert(accountKeys).values({
    id: bundle.kid,
    accountId,
    publicKey: bundle.publicKey,
    authoritySignature: bundle.signature,
    privateKeyWrapped: null,
    status: "active",
  });
}

export interface RuntimeStoreReport {
  encrypted: boolean;
  tokenKid: string | null;
}

/** Persist device truth even when it reports a generation already being retired. */
export async function persistRuntimeStoreReport(
  tx: AppDbOrTx,
  runtimeId: string,
  accountId: string,
  store: RuntimeStoreReport,
): Promise<void> {
  if (store.encrypted !== (store.tokenKid !== null))
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid runtime store report" });
  await tx
    .select({ id: runtimes.id })
    .from(runtimes)
    .where(eq(runtimes.id, runtimeId))
    .for("update");
  await lockAccountKeyGenerations(tx, accountId, "update");
  const keys = await tx.select().from(accountKeys).where(eq(accountKeys.accountId, accountId));
  const key = keys.find((row) => row.id === store.tokenKid);
  if (key && (key.status === "retired" || key.retireRequestedAt))
    console.error("[kbs] Runtime reports retired store generation", runtimeId, accountId, key.id);
  await tx
    .update(runtimes)
    .set({ storeEncrypted: store.encrypted, storeKeyKid: store.tokenKid, storeReportedAt: dbNow() })
    .where(eq(runtimes.id, runtimeId));
}

async function runtimeStoreReports(
  db: AppDbOrTx,
  accountId: string,
  activeKid: string | undefined,
) {
  const reports = await db
    .select({
      id: runtimes.id,
      name: runtimes.name,
      storeEncrypted: runtimes.storeEncrypted,
      storeKeyKid: runtimes.storeKeyKid,
      reportedAt: runtimes.storeReportedAt,
    })
    .from(runtimes)
    .where(eq(runtimes.accountId, accountId))
    .orderBy(asc(runtimes.id));
  const runtimeReports = reports.map((row) => ({
    id: row.id,
    name: row.name,
    storeEncrypted: row.storeEncrypted,
    storeKeyKid: row.storeKeyKid,
    state:
      !row.reportedAt || row.storeEncrypted === null
        ? ("not_reported" as const)
        : !row.storeEncrypted
          ? ("plain" as const)
          : row.storeKeyKid === activeKid
            ? ("converged" as const)
            : ("old_key" as const),
  }));
  return runtimeReports;
}

export async function accountKeyConvergence(db: AppDbOrTx, accountId: string, retiringKid: string) {
  const [active] = await db
    .select({ id: accountKeys.id })
    .from(accountKeys)
    .where(and(eq(accountKeys.accountId, accountId), eq(accountKeys.status, "active")));
  const [old] = await db
    .select({ count: count() })
    .from(secrets)
    .where(and(eq(secrets.accountId, accountId), eq(secrets.kid, retiringKid)));
  const [pushes] = await db
    .select({ count: count() })
    .from(gitPushRequests)
    .innerJoin(projects, eq(projects.id, gitPushRequests.projectId))
    .where(
      and(
        eq(projects.accountId, accountId),
        inArray(gitPushRequests.state, ["dispatching", "awaiting_result", "running"]),
        or(
          sql`${gitPushRequests.command}->'gitToken'->>'kid' = ${retiringKid}`,
          sql`${gitPushRequests.command}->'probeCredential'->'gitToken'->>'kid' = ${retiringKid}`,
          sql`${gitPushRequests.renewalCommand}->'body'->'probeCredential'->'gitToken'->>'kid' = ${retiringKid}`,
          sql`${gitPushRequests.renewalCommand}->'body'->'gitToken'->>'kid' = ${retiringKid}`,
        ),
      ),
    );
  const runtimeReports = await runtimeStoreReports(db, accountId, active?.id);
  const oldSecrets = old?.count ?? 0;
  const pendingPushes = pushes?.count ?? 0;
  const unconvergedRuntimes = runtimeReports.filter(
    (row) => row.state === "old_key" || row.state === "not_reported",
  ).length;
  return {
    oldSecrets,
    pendingPushes,
    runtimes: runtimeReports,
    unconvergedRuntimes,
    converged: !!active && oldSecrets === 0 && pendingPushes === 0 && unconvergedRuntimes === 0,
  };
}

export async function accountKeyRotationStatus(db: AppDbOrTx, accountId: string) {
  const rows = await db
    .select()
    .from(accountKeys)
    .where(eq(accountKeys.accountId, accountId))
    .orderBy(asc(accountKeys.createdAt), asc(accountKeys.id));
  const retiring = rows.find((key) => key.status === "retiring");
  const generations = rows.map((key) => ({
    kid: key.id,
    status: key.status,
    createdAt: key.createdAt,
    retireRequestedAt: key.retireRequestedAt,
    retiredAt: key.retiredAt,
  }));
  if (!retiring)
    return {
      generations,
      rotation: null,
      runtimes: await runtimeStoreReports(
        db,
        accountId,
        rows.find((key) => key.status === "active")?.id,
      ),
    };
  const progress = await accountKeyConvergence(db, accountId, retiring.id);
  return {
    generations,
    runtimes: progress.runtimes,
    rotation: {
      retiringKid: retiring.id,
      oldSecrets: progress.oldSecrets,
      pendingPushes: progress.pendingPushes,
      converged: progress.converged,
      resealError: retiring.resealLastError,
      phase: retiring.retireRequestedAt
        ? ("awaiting_authority" as const)
        : progress.converged
          ? ("ready" as const)
          : ("resealing" as const),
    },
  };
}

/** tx1 freezes old-kid producers before the authority's irreversible operation. */
export async function requestAccountKeyRetirement(tx: AppDbOrTx, accountId: string, kid: string) {
  await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .for("no key update");
  const account = await requireRemoteAccount(tx, accountId);
  await lockAccountKeyGenerations(tx, accountId, "update");
  const keys = await tx.select().from(accountKeys).where(eq(accountKeys.accountId, accountId));
  const key = keys.find((row) => row.id === kid);
  if (!key || key.status === "active")
    throw new TRPCError({ code: "BAD_REQUEST", message: "Account key is not retiring" });
  if (key.status === "retired") return { hosted: isHostedKbs(account), retired: true };
  if (!key.retireRequestedAt) {
    const progress = await accountKeyConvergence(tx, accountId, kid);
    if (!progress.converged)
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `key_not_converged:${JSON.stringify({
          oldSecrets: progress.oldSecrets,
          pendingPushes: progress.pendingPushes,
          unconvergedRuntimes: progress.unconvergedRuntimes,
        })}`,
      });
    await tx
      .update(accountKeys)
      .set({ retireRequestedAt: dbNow(), resealDueAt: null })
      .where(eq(accountKeys.id, kid));
  }
  return { hosted: isHostedKbs(account), retired: false };
}

/** tx2 runs only after authority confirmation; its status transition forces readmission. */
export async function completeAccountKeyRetirement(tx: AppDbOrTx, accountId: string, kid: string) {
  await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .for("no key update");
  await requireRemoteAccount(tx, accountId);
  await lockAccountKeyGenerations(tx, accountId, "update");
  const keys = await tx.select().from(accountKeys).where(eq(accountKeys.accountId, accountId));
  const key = keys.find((row) => row.id === kid);
  if (key?.status === "retired") return;
  if (key?.status !== "retiring" || !key.retireRequestedAt)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Account key retirement has not been requested",
    });
  await tx
    .update(accountKeys)
    .set({ status: "retired", retiredAt: dbNow(), resealDueAt: null })
    .where(eq(accountKeys.id, kid));
}
