import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { effectiveGitRepoUrl } from "../git/repo-url";
import { z } from "zod";
import type { ProviderOperation, RuntimeCommandBody } from "./protocol";
import { CommandNotDispatchedError } from "./command-errors";

const startup = globalThis as { __gitUpgradeRun?: string };
export function installUpgradeHold(run: string) {
  if (process.env.UNC_SIGNED_POLICY_ACTIVATION_DIR || process.env.UNC_GIT_MAINTENANCE)
    throw new Error("Remove manual maintenance settings before Git upgrade.");
  startup.__gitUpgradeRun = run;
  process.env.UNC_OBSERVER_RUN = run;
}
export function upgradeRun() {
  return startup.__gitUpgradeRun;
}

export function maintenanceMode() {
  if (upgradeRun()) return "activation";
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
    (!upgradeRun() && maintenanceMode() === "activation" && path === "/api/trpc/reconcileObserver")
  );
}

const common = { runId: z.uuid(), accountId: z.string().min(1) };
export const upgradeScope = z.strictObject({
  ...common,
  kind: z.literal("upgrade"),
  projectId: z.string(),
  attempt: z.uuid(),
  repoUrl: z.string(),
  forgeRepoId: z.string(),
  source: z.enum(["project_pat", "github_app", "gitlab_bot"]),
});
export type UpgradeScope = z.infer<typeof upgradeScope>;
export const maintenanceReadSchema = z.discriminatedUnion("kind", [
  upgradeScope,
  z.strictObject({
    ...common,
    automatic: z.uuid().optional(),
    kind: z.literal("observer"),
    integrationId: z.string().min(1),
    provider: z.enum(["git_pat", "gitlab_bot"]),
    lifecycleRevision: z.number().int(),
    accessRevision: z.number().int(),
  }),
  z.strictObject({
    ...common,
    automatic: z.uuid().optional(),
    kind: z.literal("signing"),
    remoteId: z.string(),
    branch: z.string(),
    forgeRepoId: z.string(),
  }),
]);
type HeldCommand = Pick<
  Extract<RuntimeCommandBody, { type: "ProviderOp" }>,
  "provider" | "repoUrl" | "op"
>;
type Scope = z.infer<typeof maintenanceReadSchema>;
const shared = globalThis as {
  __heldProviderRead?: AsyncLocalStorage<Scope>;
  __heldSend?: AsyncLocalStorage<HeldCommand>;
};
const reads = (shared.__heldProviderRead ??= new AsyncLocalStorage<Scope>());
const sends = (shared.__heldSend ??= new AsyncLocalStorage<HeldCommand>());
export function withMaintenanceRead<T>(scope: Scope, work: () => Promise<T>) {
  return reads.run(scope, work);
}
export function maintenanceRead() {
  return reads.getStore();
}

export function scopedProviderSend(
  scope: Scope | undefined,
  route: { accountId: string; provider: "github" | "gitlab"; repoUrl: string },
  op: ProviderOperation,
  target: string | undefined,
  dispatch: () => void,
) {
  if (!scope) {
    dispatch();
    return;
  }
  const valid =
    scope.kind === "upgrade"
      ? scope.runId === upgradeRun() &&
        scope.repoUrl === route.repoUrl &&
        (scope.source === "github_app"
          ? op.type === "probe" && op.expectedRepositoryId === scope.forgeRepoId
          : op.type === "verifyGitPatRepository" &&
            !!op.bot === (scope.source === "gitlab_bot") &&
            op.cutoverExpiry &&
            op.expectedRepositoryId === scope.forgeRepoId)
      : (scope.automatic ? scope.runId === upgradeRun() : !upgradeRun()) &&
        (scope.kind === "signing"
          ? op.type === "branch_rules" &&
            op.branch === scope.branch &&
            op.expectedRepositoryId === scope.forgeRepoId &&
            target === scope.remoteId
          : target === scope.integrationId &&
            (scope.provider === "git_pat"
              ? op.type === "verifyGitPatRepository" &&
                op.cutoverExpiry === true &&
                !op.bot &&
                !!op.expectedRepositoryId
              : route.provider === "gitlab" &&
                (op.type === "gitlabBotIdentity" ||
                  (op.type === "gitlabBotCoverage" &&
                    op.includeEvidence &&
                    op.cutoverPagination))));
  if (
    !valid ||
    scope.accountId !== route.accountId ||
    maintenanceMode() !== "activation" ||
    scope.runId !== process.env.UNC_OBSERVER_RUN
  )
    throw new CommandNotDispatchedError("Maintenance scope changed");
  const endpoint = new URL(effectiveGitRepoUrl(route.repoUrl));
  sends.run(
    {
      op,
      provider: route.provider,
      repoUrl: endpoint.pathname === "/" ? endpoint.origin : endpoint.href,
    },
    dispatch,
  );
}

/** Only an executing, validated provider policy can enter this synchronous send. */
export function requireMaintenanceSend(command: RuntimeCommandBody, ready: boolean) {
  if (
    maintenanceMode() !== "activation" ||
    !ready ||
    command.type !== "ProviderOp" ||
    !isDeepStrictEqual(
      { op: command.op, repoUrl: command.repoUrl, provider: command.provider },
      sends.getStore(),
    )
  )
    throw new CommandNotDispatchedError("Ordinary dispatch held");
}
