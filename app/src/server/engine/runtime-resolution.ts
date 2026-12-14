import { asc, sql } from "drizzle-orm";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { runtimes } from "@/server/db/schema";
import { runtimeActorEligibleSql, runtimeTaskEligibleSql } from "@/server/runtime/ownership";
import { McpToolError } from "./mcp-tool-error";

export interface RuntimeResolutionScope {
  accountId: string;
  userId: string | null;
}

function eligibleRuntimeCondition({ accountId, userId }: RuntimeResolutionScope) {
  return userId === null
    ? runtimeTaskEligibleSql("runtimes", sql`${accountId}`, sql`NULL::text`)
    : runtimeActorEligibleSql("runtimes", sql`${accountId}`, sql`${userId}`);
}

/** Shared and actor-eligible Dedicated runtimes, including offline hosts. */
export function listEligibleRoutingRuntimes(db: AppDbOrTx, scope: RuntimeResolutionScope) {
  return db
    .select({ id: runtimes.id, name: runtimes.name, status: runtimes.status })
    .from(runtimes)
    .where(eligibleRuntimeCondition(scope))
    .orderBy(asc(runtimes.name), asc(runtimes.id));
}

/** Cached model catalogs for the same runtimes that the actor can route to. */
export function listEligibleRuntimeCatalogs(db: AppDbOrTx, scope: RuntimeResolutionScope) {
  return db
    .select({ id: runtimes.id, availableAdapters: runtimes.availableAdapters })
    .from(runtimes)
    .where(eligibleRuntimeCondition(scope))
    .orderBy(asc(runtimes.id));
}

/** Exact names may collide between eligible hosts; ambiguity never chooses an arbitrary runtime. */
export async function resolveEligibleRoutingRuntime(
  db: AppDbOrTx,
  scope: RuntimeResolutionScope,
  name: string,
): Promise<string> {
  const matches = (await listEligibleRoutingRuntimes(db, scope)).filter(
    (runtime) => runtime.name === name,
  );
  if (matches.length > 1) throw new McpToolError(`runtime name "${name}" is ambiguous`);
  const [runtime] = matches;
  if (!runtime) throw new McpToolError(`runtime "${name}" not found`);
  return runtime.id;
}
