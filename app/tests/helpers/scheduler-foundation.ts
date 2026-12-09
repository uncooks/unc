import type { AppDb } from "@/server/db/client";
import { eq } from "drizzle-orm";
import { accounts, members, runtimes, users } from "@/server/db/schema";
import type { LocalReadySession } from "@/server/runtime/connection";
import { seedAccount } from "./secrets";
import { seedRuntimeAuthorityGates } from "./runtime-fixtures";

export const NOW = new Date("2030-01-02T10:00:00Z");
export const at = (offsetMs: number): Date => new Date(NOW.getTime() + offsetMs);

export async function seedSchedulerRuntime(
  db: AppDb,
  runtimeId: string,
  now = NOW,
  options: { maxAgents?: number | null } = {},
): Promise<LocalReadySession> {
  const ownerId = `${runtimeId}-owner`;
  const accountId = `${ownerId}-account`;
  const [account] = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!account) await seedAccount(db, { id: accountId, slug: accountId });
  await db
    .insert(users)
    .values({ id: ownerId, name: ownerId, email: `${ownerId}@test.local` })
    .onConflictDoNothing({ target: users.id });
  await db
    .insert(members)
    .values({
      id: `${ownerId}-membership`,
      userId: ownerId,
      organizationId: accountId,
      role: "owner",
      createdAt: now,
    })
    .onConflictDoNothing({ target: members.id });
  const session = { runtimeId, connectionId: `${runtimeId}-connection`, activeConnectionSeq: 1 };
  await db.insert(runtimes).values({
    id: runtimeId,
    accountId,
    assigneeUserId: ownerId,
    name: runtimeId,
    maxAgents: options.maxAgents ?? null,
    apiKeyHash: `${runtimeId}-hash`,
    status: "connected",
    activeConnectionId: session.connectionId,
    activeConnectionSeq: session.activeConnectionSeq,
    connectionLeaseAt: now,
    safetyCheckAt: null,
    availableAdapters: [
      {
        id: "claude",
        name: "Claude",
        models: [
          { efforts: [], id: "opus" },
          { efforts: [], id: "sonnet" },
        ],
      },
    ],
  });
  await seedRuntimeAuthorityGates(db);
  return session;
}

export const safetyColumns = {
  table: runtimes,
  idColumn: runtimes.id,
  dueColumn: runtimes.safetyCheckAt,
  retryAttemptsColumn: runtimes.safetyRetryAttempts,
  retryNotBeforeColumn: runtimes.safetyRetryNotBefore,
  retryLastErrorColumn: runtimes.safetyRetryLastError,
  claimTokenColumn: runtimes.claimToken,
  claimUntilColumn: runtimes.claimUntil,
  rowLock: "update" as const,
};
