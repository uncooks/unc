import { and, eq, isNull, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { onboardingProgress } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { GithubOutcome } from "@/lib/onboarding";

export async function readOnboarding(db: AppDbOrTx, userId: string | undefined) {
  if (!userId) return null;
  const [row] = await db
    .select()
    .from(onboardingProgress)
    .where(and(eq(onboardingProgress.userId, userId), isNull(onboardingProgress.completedAt)))
    .limit(1);
  return row ?? null;
}
/** The user's unfinished progress row, locked for the caller's transaction. */
export async function lockCurrentOnboarding(db: AppDbOrTx, userId: string) {
  const [row] = await db
    .select()
    .from(onboardingProgress)
    .where(and(eq(onboardingProgress.userId, userId), isNull(onboardingProgress.completedAt)))
    .for("update");
  return row ?? null;
}
export async function lockOnboarding(
  db: AppDbOrTx,
  userId: string,
  revision: number,
  accountId?: string,
  step?: string,
) {
  const [row] = await db
    .select()
    .from(onboardingProgress)
    .where(and(eq(onboardingProgress.userId, userId), isNull(onboardingProgress.completedAt)))
    .for("update");
  if (!row) throw new TRPCError({ code: "FORBIDDEN", message: "Onboarding is not in progress" });
  if (row.revision !== revision)
    throw new TRPCError({
      code: "CONFLICT",
      message: "Setup changed in another tab. Reload to continue.",
    });
  if (accountId && row.accountId !== accountId)
    throw new TRPCError({
      code: "CONFLICT",
      message: `Setup moved to organization ${row.accountId ?? "none"}, not ${accountId}. Reload to continue.`,
    });
  if (step && row.step !== step)
    throw new TRPCError({
      code: "CONFLICT",
      message: `Setup moved to the ${row.step} step, not ${step}. Reload to continue.`,
    });
  return row;
}
export async function writeOnboarding(
  db: AppDbOrTx,
  values: Partial<typeof onboardingProgress.$inferInsert>,
) {
  const [row] = await db
    .update(onboardingProgress)
    .set({ ...values, revision: sql`${onboardingProgress.revision} + 1`, updatedAt: new Date() })
    .where(eq(onboardingProgress.id, 1))
    .returning();
  if (!row) throw new TRPCError({ code: "CONFLICT", message: "Setup no longer exists" });
  return row;
}
export async function recordGithubOutcome(
  db: AppDbOrTx,
  userId: string,
  outcome: GithubOutcome | null,
  accountId?: string,
) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(onboardingProgress)
      .where(
        and(
          eq(onboardingProgress.userId, userId),
          isNull(onboardingProgress.completedAt),
          eq(onboardingProgress.step, "git"),
        ),
      )
      .for("update");
    if (!row || (accountId && row.accountId !== accountId)) return;
    if (row.lastGithubOutcome?.code === "link_reauth" && outcome) {
      if (outcome.code === "link_failed")
        await writeOnboarding(tx, {
          lastGithubOutcome: { ...row.lastGithubOutcome, linkFailed: true },
        });
      return;
    }
    await writeOnboarding(tx, { lastGithubOutcome: outcome });
  });
}
