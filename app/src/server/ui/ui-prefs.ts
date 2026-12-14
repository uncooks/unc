import { eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { users } from "@/server/db/schema";
import { DEFAULT_UI_PREFS, normalizeUiPrefs, type UiPrefs } from "@/lib/ui-theme";
import type { Tx } from "@/server/task-state/tx";

/** The user's stored UI preferences with every key defaulted. */
export async function readUiPrefs(
  db: AppDb | Tx,
  userId: string,
): Promise<ReturnType<typeof normalizeUiPrefs>> {
  const rows = await db
    .select({ uiPrefs: users.uiPrefs })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return normalizeUiPrefs(rows[0]?.uiPrefs);
}

/**
 * Merge `patch` into the user's stored prefs with one `||` jsonb UPDATE.
 *
 * The merge reads the row under the UPDATE's own row lock, so two in-flight
 * patches to different keys both land. A select-then-write would let the later
 * writer overwrite the earlier key with the copy it read before that commit.
 */
export async function applyUiPrefsPatch(
  db: AppDb | Tx,
  userId: string,
  patch: UiPrefs,
): Promise<UiPrefs> {
  const rows = await db
    .update(users)
    .set({
      uiPrefs: sql`coalesce(${users.uiPrefs}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`,
      updatedAt: new Date(),
    })
    .where(eq(users.id, userId))
    .returning({ uiPrefs: users.uiPrefs });
  return { ...DEFAULT_UI_PREFS, ...(rows[0]?.uiPrefs ?? {}) };
}
