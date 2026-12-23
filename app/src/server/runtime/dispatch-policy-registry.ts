import type { DispatchPolicy } from "./dispatch-policy-schema";
import { CommandNotDispatchedError } from "./command-errors";
import type { z } from "zod";
import type { RuntimeCommandBody } from "./protocol";
import type { AppDb } from "@/server/db/client";
import { replicaValueSchema, type ReplicaValue } from "@/server/replica/transport";
import type { AppDbOrTx, SessionAuthority } from "./session-authority";

export type BeforeRuntimeDispatch = (() => Promise<void>) & {
  policy?: DispatchPolicy;
  onRemoteEntered?: () => void;
  onRemoteResult?: (value: ReplicaValue) => void;
};
export type RuntimeDispatchFence = ((dispatch: () => void) => Promise<void>) & {
  policy?: DispatchPolicy;
};
export interface DispatchPolicyContext {
  db: AppDb;
  authority: SessionAuthority;
  writer?: AppDbOrTx;
  command?: RuntimeCommandBody;
}
type Executor = (
  context: DispatchPolicyContext,
  value: ReplicaValue,
  dispatch?: () => void,
) => Promise<ReplicaValue>;
const globalRegistry = globalThis as {
  __runtimeDispatchPolicies?: Map<string, Executor>;
  __runtimeDispatchValidators?: Map<string, (value: ReplicaValue) => void>;
};
const policies = (globalRegistry.__runtimeDispatchPolicies ??= new Map<string, Executor>());

const validators = (globalRegistry.__runtimeDispatchValidators ??= new Map<
  string,
  (value: ReplicaValue) => void
>());

// Error classes differ per server bundle, and in-process dispatch does not restore
// prototypes. Preferring a bundle's own policies keeps refusals recognisable to its
// callers; the shared maps serve kinds the bundle does not define.
const localPolicies: typeof policies = new Map();
const localValidators: typeof validators = new Map();

/** Named checks are parsed and executed beside the owning runtime socket. */
export function defineDispatchPolicy<T>(
  kind: string,
  schema: z.ZodType<T>,
  execute: (
    context: DispatchPolicyContext,
    args: T,
    dispatch?: () => void,
  ) => Promise<ReplicaValue> | Promise<void>,
) {
  const validate = (value: ReplicaValue) => {
    schema.parse(value);
  };
  const executor: Executor = async (context, value, dispatch) =>
    (await execute(context, schema.parse(value), dispatch)) ?? undefined;
  localValidators.set(kind, validate);
  validators.set(kind, validate);
  localPolicies.set(kind, executor);
  policies.set(kind, executor);
  return {
    descriptor(args: T): DispatchPolicy {
      return { kind, args: replicaValueSchema.parse(schema.parse(args)) };
    },
    before(context: DispatchPolicyContext, args: T): BeforeRuntimeDispatch {
      const before = async () => {
        await execute(context, args);
      };
      return Object.assign(before, { policy: this.descriptor(args) });
    },
    fence(context: DispatchPolicyContext, args: T): RuntimeDispatchFence {
      const fence = async (dispatch: () => void) => {
        await execute(context, args, dispatch);
      };
      return Object.assign(fence, { policy: this.descriptor(args) });
    },
  };
}

export function validateDispatchPolicy(policy: DispatchPolicy): void {
  const validate = localValidators.get(policy.kind) ?? validators.get(policy.kind);
  if (!validate)
    throw new CommandNotDispatchedError(`Unknown runtime dispatch policy: ${policy.kind}`);
  try {
    validate(policy.args);
  } catch {
    throw new CommandNotDispatchedError("Invalid runtime dispatch policy witness");
  }
}

export function executeDispatchPolicy(
  context: DispatchPolicyContext,
  policy: DispatchPolicy,
  dispatch?: () => void,
): Promise<ReplicaValue> {
  const executor = localPolicies.get(policy.kind) ?? policies.get(policy.kind);
  if (!executor)
    throw new CommandNotDispatchedError(`Unknown runtime dispatch policy: ${policy.kind}`);
  return executor(context, policy.args, dispatch);
}

export type RuntimeOwnerCheck = ((tx: AppDbOrTx) => Promise<void>) & { policy?: DispatchPolicy };
const ownerRegistry = globalThis as {
  __runtimeOwnerPolicies?: Map<string, (tx: AppDbOrTx, args: ReplicaValue) => Promise<void>>;
};
const ownerPolicies = (ownerRegistry.__runtimeOwnerPolicies ??= new Map<
  string,
  (tx: AppDbOrTx, args: ReplicaValue) => Promise<void>
>());
export function executeDispatchOwnerPolicy(tx: AppDbOrTx, policy: DispatchPolicy): Promise<void> {
  const check = ownerPolicies.get(policy.kind);
  if (!check) throw new Error("Unknown runtime owner policy");
  return check(tx, policy.args);
}
export function defineDispatchOwnerPolicy<T>(
  kind: string,
  schema: z.ZodType<T>,
  check: (writer: AppDbOrTx, args: T) => Promise<void>,
) {
  ownerPolicies.set(kind, (tx, args) => check(tx, schema.parse(args)));
  const policy = defineDispatchPolicy(kind, schema, async ({ writer }, args) => {
    if (!writer) throw new Error("Owner policy requires the dispatch transaction");
    await check(writer, args);
  });
  return {
    bind(args: T): RuntimeOwnerCheck {
      return Object.assign((writer: AppDbOrTx) => check(writer, args), {
        policy: policy.descriptor(args),
      });
    },
  };
}
