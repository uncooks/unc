import { z } from "zod";
import { SessionSupersededError } from "./session-superseded-error";
import { defineDispatchPolicy } from "./dispatch-policy-registry";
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
