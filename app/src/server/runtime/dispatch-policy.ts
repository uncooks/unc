import type { RuntimeCommandBody } from "./protocol";
import type { DispatchPolicy } from "./dispatch-policy-schema";
import { CommandNotDispatchedError } from "./command-errors";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { z } from "zod";
import { SessionSupersededError } from "./session-superseded-error";
import { defineDispatchPolicy } from "./dispatch-policy-registry";
export const PINNED_PR_POLICY = "git-pinned-publication-v1";

/** Neither a bare session nor a different policy can carry a publication command. */
export function pinnedSocketPolicy(
  command: RuntimeCommandBody,
  policy?: DispatchPolicy,
  before?: boolean,
) {
  const staged =
    command.type === "ProviderOp" &&
    (command.pinnedPublication === true ||
      (command.op.type === "createPullRequest" && command.op.expectedHeadSha !== undefined) ||
      (command.op.type === "listForgeItems" && command.op.recoveryBranch !== undefined));
  if (!staged && policy?.kind !== PINNED_PR_POLICY) return;
  if (
    !staged ||
    !command.pinnedPublication ||
    before ||
    policy?.kind !== PINNED_PR_POLICY ||
    !policy.args ||
    typeof policy.args !== "object" ||
    !("digest" in policy.args) ||
    policy.args.digest !== hashTaskStatePayload(command)
  )
    throw new CommandNotDispatchedError("Pinned publication policy mismatch");
  return policy;
}

export const REMOTE_HOOK_DISPATCH_POLICY = "git-remote-hook-v1";

export type { DispatchPolicy } from "./dispatch-policy-schema";
export {
  defineDispatchPolicy,
  validateDispatchPolicy,
  executeDispatchPolicy,
  defineDispatchOwnerPolicy,
  executeDispatchOwnerPolicy,
  type BeforeRuntimeDispatch,
  type RuntimeDispatchFence,
  type RuntimeOwnerCheck,
} from "./dispatch-policy-registry";

export const spawnCoverageSchema = z.array(
  z.object({
    integrationId: z.string(),
    lifecycleRevision: z.number(),
    accessRevision: z.number(),
  }),
);

export const sessionDispatchPolicy = defineDispatchPolicy(
  "session",
  z.null(),
  async ({ db, authority }, _args, dispatch) => {
    const sent = await authority.runFenced(db, () => {
      dispatch?.();
      return Promise.resolve(true);
    });
    if (sent !== true) throw new SessionSupersededError();
  },
);
