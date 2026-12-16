import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ProviderOperation, RuntimeCommandBody } from "./protocol";
import { CommandNotDispatchedError } from "./command-errors";

export function maintenanceMode() {
  const value = process.env.UNC_GIT_MAINTENANCE;
  if (value === undefined) return null;
  if (value === "activation" || value === "fenced") return value;
  throw new Error("Invalid maintenance mode");
}

export function maintenanceHttp(
  method: string | undefined,
  path: string | undefined,
  peer: string | undefined,
) {
  if (method === "GET" && path === "/api/health")
    return peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
  if (method === "GET")
    return /^\/api\/kbs\/v0\/resource\/[A-Za-z0-9_-]+\/account-key\/current$/.test(path ?? "");
  if (method !== "POST") return false;
  return (
    path === "/api/kbs/v0/auth" ||
    path === "/api/kbs/v0/attest" ||
    path === "/api/kbs/v0/launch-statement" ||
    (maintenanceMode() === "activation" && path === "/api/trpc/reconcileObserver")
  );
}

const common = { runId: z.uuid(), accountId: z.string().min(1) };
export const maintenanceReadSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("observer"), integrationId: z.string().min(1) }),
  z.strictObject({
    ...common,
    kind: z.literal("signing"),
    remoteId: z.string(),
    branch: z.string(),
    forgeRepoId: z.string(),
  }),
]);
type Scope = z.infer<typeof maintenanceReadSchema>;
const shared = globalThis as {
  __heldProviderRead?: AsyncLocalStorage<Scope>;
  __heldSend?: AsyncLocalStorage<ProviderOperation>;
};
const reads = (shared.__heldProviderRead ??= new AsyncLocalStorage<Scope>());
const sends = (shared.__heldSend ??= new AsyncLocalStorage<ProviderOperation>());
export function withMaintenanceRead<T>(scope: Scope, work: () => Promise<T>) {
  return reads.run(scope, work);
}
export function maintenanceRead() {
  return reads.getStore();
}

export function scopedProviderSend(
  scope: Scope | undefined,
  accountId: string,
  op: ProviderOperation,
  target: string | undefined,
  dispatch: () => void,
) {
  if (!scope) {
    dispatch();
    return;
  }
  const valid =
    scope.kind === "signing"
      ? op.type === "branch_rules" &&
        op.branch === scope.branch &&
        op.expectedRepositoryId === scope.forgeRepoId &&
        target === scope.remoteId
      : (op.type === "verifyGitPatRepository" && op.cutoverExpiry === true && !op.bot) ||
        (target === scope.integrationId &&
          (op.type === "gitlabBotIdentity" ||
            (op.type === "gitlabBotCoverage" && op.includeEvidence && op.cutoverPagination)));
  if (
    !valid ||
    scope.accountId !== accountId ||
    maintenanceMode() !== "activation" ||
    scope.runId !== process.env.UNC_OBSERVER_RUN
  )
    throw new CommandNotDispatchedError("Maintenance scope changed");
  sends.run(op, dispatch);
}

/** Only an executing, validated provider policy can enter this synchronous send. */
export function requireMaintenanceSend(command: RuntimeCommandBody, ready: boolean) {
  if (
    maintenanceMode() !== "activation" ||
    !ready ||
    command.type !== "ProviderOp" ||
    !isDeepStrictEqual(command.op, sends.getStore())
  )
    throw new CommandNotDispatchedError("Ordinary dispatch held");
}
