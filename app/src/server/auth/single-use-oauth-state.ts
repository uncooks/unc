import type { DBAdapter, DBTransactionAdapter } from "better-auth/types";

/**
 * Database OAuth state lookup is a claim: only the DELETE RETURNING winner may continue.
 * Better Auth validates the browser cookie next; a refused callback needs a fresh flow.
 */
export async function findManyWithSingleUseOAuthState<T>(
  adapter: DBTransactionAdapter,
  input: Parameters<DBAdapter["findMany"]>[0],
): Promise<T[]> {
  const condition = input.where?.[0];
  if (
    input.model === "verification" &&
    input.where?.length === 1 &&
    condition?.field === "identifier" &&
    (!condition.operator || condition.operator === "eq") &&
    typeof condition.value === "string" &&
    condition.value.startsWith("auth-state:")
  ) {
    const claimed = await adapter.consumeOne<T>({ model: input.model, where: input.where });
    return claimed ? [claimed] : [];
  }
  return adapter.findMany<T>(input);
}
