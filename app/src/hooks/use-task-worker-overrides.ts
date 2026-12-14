"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { trpc } from "@/components/providers";
import { useAsyncWrite } from "@/hooks/use-async-control";
import { useTaskSettingSources } from "@/hooks/use-task-setting-source";
import { AsyncValueCore } from "@/lib/async-value-core";
import { AsyncWriteQueue } from "@/lib/async-write-queue";
import type { AgentConfig } from "@/server/db/json-types";
import { parseChildConfigKey } from "@/lib/child-workflow-keys";

type Overrides = Record<string, AgentConfig>;
const EMPTY: Overrides = {};
export interface WorkerRoleEdit {
  key: string;
  before: AgentConfig;
  after: AgentConfig;
  defaults: AgentConfig;
}

interface RolePatch {
  base: AgentConfig;
  fields: Partial<AgentConfig>;
  removeIfDefault?: AgentConfig;
  /** Pins an allowed child workflow: never recreates a key removed since. */
  pinOnly?: boolean;
}
type Changes = Record<string, RolePatch | null>;
interface Intent {
  changes: Changes;
  guard?: () => void;
  /** The parent kind a Subtasks control edited child-workflow keys for. */
  childPolicyKind?: "goal" | "collab";
  /** The Subtasks group this edit changed, if any. */
  childGroup?: ChildGroupEdit;
}

interface ChildGroupEdit {
  projectId: string;
  /** The edit was made on a group the view showed unrestricted (empty). */
  wasUnrestricted: boolean;
  /** The edit left the group restricted. */
  leftRestricted: boolean;
}

/** One Subtasks control's edit: its parent kind and its project's group. */
export interface ChildPolicyEdit {
  kind: "goal" | "collab";
  projectId: string;
  workflowIds: readonly string[];
}

/** A batch's per-project claims: what each group's first edit saw and what
 *  its last edit left. Only the server knows which workflows a project owns,
 *  so it checks the claims against the stored policy. */
export interface ChildGroupClaim {
  projectId: string;
  wasUnrestricted?: true;
  staysRestricted?: true;
}

function groupHasKeys(overrides: Overrides, group: ReadonlySet<string>) {
  return Object.keys(overrides).some((key) => {
    const workflowId = parseChildConfigKey(key)?.workflowId;
    return workflowId !== undefined && group.has(workflowId);
  });
}

function childGroupClaims(intents: readonly Intent[]): ChildGroupClaim[] {
  const claims = new Map<string, ChildGroupClaim>();
  for (const { childGroup } of intents) {
    if (!childGroup) continue;
    const first = claims.get(childGroup.projectId);
    claims.set(childGroup.projectId, {
      projectId: childGroup.projectId,
      ...((first ? first.wasUnrestricted : childGroup.wasUnrestricted)
        ? { wasUnrestricted: true }
        : {}),
      ...(childGroup.leftRestricted ? { staysRestricted: true } : {}),
    });
  }
  return [...claims.values()].filter((claim) => claim.wasUnrestricted ?? claim.staysRestricted);
}

function sameConfig(a: AgentConfig, b: AgentConfig) {
  return a.type === b.type && a.model === b.model && a.effort === b.effort;
}

function diffFields(old: AgentConfig, next: AgentConfig): Partial<AgentConfig> {
  return {
    ...(old.type !== next.type ? { type: next.type } : {}),
    ...(old.model !== next.model ? { model: next.model } : {}),
    ...(old.effort !== next.effort ? { effort: next.effort } : {}),
  };
}

function diff(before: Overrides, after: Overrides, role?: WorkerRoleEdit): Changes {
  const result = Object.create(null) as Changes;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const old = before[key];
    const next = after[key];
    // A child-workflow key the edit saw is a pin on an allowed workflow; only
    // an absent one is an allow-list addition.
    const pinOnly = old !== undefined && parseChildConfigKey(key) !== null ? { pinOnly: true } : {};
    if (role?.key === key && !sameConfig(role.before, role.after)) {
      result[key] = {
        base: role.defaults,
        fields: diffFields(role.before, role.after),
        removeIfDefault: next ? undefined : role.defaults,
        ...pinOnly,
      };
    } else if (!next) result[key] = null;
    else if (!old) {
      // Extra keys from a role edit mark allow-list entries and preserve
      // model and effort fields in concurrent overrides.
      result[key] = { base: next, fields: role ? {} : next };
    } else if (!sameConfig(old, next))
      result[key] = { base: old, fields: diffFields(old, next), ...pinOnly };
  }
  return result;
}

function apply(base: Overrides, intents: Iterable<Intent>): Overrides {
  const next = new Map(Object.entries(base));
  for (const { changes } of intents) {
    for (const [key, edit] of Object.entries(changes)) {
      if (!edit) {
        next.delete(key);
        continue;
      }
      const current = next.get(key);
      if (edit.pinOnly && !current) continue;
      const config = { ...(current ?? edit.base), ...edit.fields };
      if (edit.removeIfDefault && sameConfig(config, edit.removeIfDefault)) next.delete(key);
      else next.set(key, config);
    }
  }
  return Object.fromEntries(next);
}

/** Whether a pin edit in the batch targets a child workflow another view
 *  unchecked since: writing it would drop the pin, and recreating the key
 *  would re-allow the workflow. */
function pinsLostElsewhere(expected: Overrides, intents: readonly Intent[]) {
  let base = expected;
  for (const intent of intents) {
    if (Object.entries(intent.changes).some(([key, edit]) => edit?.pinOnly && !(key in base)))
      return true;
    base = apply(base, [intent]);
  }
  return false;
}

function isConflict(error: Error) {
  const data = "data" in error ? error.data : null;
  return !!data && typeof data === "object" && "code" in data && data.code === "CONFLICT";
}

class WorkerDisplay extends AsyncValueCore<Overrides> {
  latest = 0;
  show(value: Overrides) {
    this.latest = this.begin(value);
    return this.latest;
  }
}

export function useTaskWorkerOverrides({
  projectId,
  taskId,
  value,
  queue,
}: {
  projectId: string;
  taskId: string;
  value: Overrides | null | undefined;
  queue?: AsyncWriteQueue;
}) {
  const { meta, readMeta } = useTaskSettingSources(projectId, taskId);
  const read = () => {
    const task = readMeta();
    return task ? (task.workerAgentOverrides ?? EMPTY) : undefined;
  };
  const confirmation = meta(read);
  const { lane, pending, core, scope } = useMemo(
    () => ({
      scope: { projectId, taskId },
      lane: queue ?? new AsyncWriteQueue(),
      pending: new Set<Intent>(),
      core: new WorkerDisplay(),
    }),
    [projectId, taskId, queue],
  );
  useEffect(() => {
    core.activate();
    return () => {
      core.dispose();
    };
  }, [core]);
  const state = useSyncExternalStore(core.subscribe, core.getSnapshot, core.getSnapshot);
  const mutation = trpc.task.setWorkerAgentOverrides.useMutation();
  const mutate = mutation.mutateAsync;
  const fallback = () => read() ?? value ?? EMPTY;
  const acknowledged = () => core.getSnapshot().acked?.value ?? fallback();
  const [editedKeys, setEditedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const feedback = useAsyncWrite({ key: taskId, write: mutate });
  const refresh = async () => {
    await confirmation.confirm();
    const current = read();
    if (current === undefined) throw new Error("Task settings could not be read");
    return current;
  };
  const set = (
    before: Overrides,
    after: Overrides,
    guard?: () => void,
    role?: WorkerRoleEdit,
    child?: ChildPolicyEdit,
  ) => {
    const changes = diff(before, after, role);
    if (Object.keys(changes).length === 0) return;
    const workflowIds = child ? new Set(child.workflowIds) : undefined;
    const intent: Intent = {
      changes,
      guard,
      childPolicyKind: child?.kind,
      childGroup: child &&
        workflowIds && {
          projectId: child.projectId,
          wasUnrestricted: !groupHasKeys(before, workflowIds),
          leftRestricted: groupHasKeys(after, workflowIds),
        },
    };
    const keys = role ? [role.key] : Object.keys(changes);
    const joinsWaitingEdits = pending.size > 0;
    setEditedKeys((previous) => new Set([...(joinsWaitingEdits ? previous : []), ...keys]));
    pending.add(intent);
    const revision = core.show(apply(acknowledged(), pending));
    let recovered: Overrides | undefined;
    let attempted: readonly Intent[] = [intent];
    let revisionAtDispatch = revision;
    const write = lane.enqueueIntent(
      `worker-overrides:${scope.projectId}:${scope.taskId}`,
      intent,
      {
        async write(intents) {
          attempted = intents;
          revisionAtDispatch = core.latest;
          for (const edit of intents) edit.guard?.();
          const expected = recovered ?? acknowledged();
          if (pinsLostElsewhere(expected, intents)) {
            throw new Error("Subtask workflows changed elsewhere — reapply your edit");
          }
          const next = apply(expected, intents);
          const childPolicyKind = intents.findLast((edit) => edit.childPolicyKind)?.childPolicyKind;
          const childGroups = childGroupClaims(intents);
          try {
            await mutate({
              projectId,
              taskId,
              expected,
              overrides: next,
              ...(childPolicyKind ? { childPolicyKind } : {}),
              ...(childGroups.length > 0 ? { childGroups } : {}),
            });
          } catch (error) {
            if (recovered && error instanceof Error && isConflict(error)) {
              try {
                recovered = await refresh();
              } catch {
                // Keep the last confirmed map if the latest read fails.
              }
              throw new Error("Overrides changed elsewhere — reapply your edit");
            }
            throw error;
          }
          for (const edit of intents) pending.delete(edit);
          core.acknowledge(revisionAtDispatch, next, confirmation);
          if (pending.size) core.show(apply(next, pending));
        },
        async recover(error) {
          if (!isConflict(error)) return false;
          recovered = await refresh();
          core.show(apply(recovered, pending));
          return true;
        },
      },
    );
    void feedback.track(
      write.then((result) => {
        if (!result.ok && pending.has(intent)) {
          for (const edit of attempted) pending.delete(edit);
          if (recovered) {
            const current = core.show(recovered);
            core.acknowledge(current, recovered, confirmation);
          } else {
            core.reject(revisionAtDispatch, confirmation);
          }
          if (pending.size) core.show(apply(recovered ?? acknowledged(), pending));
        }
        return result;
      }),
    );
  };
  return {
    value: state.overlay.has ? state.overlay.value : fallback(),
    set,
    asyncProps: feedback.asyncProps,
    stateForRole: (role: string) => (editedKeys.has(role) ? feedback.state : "idle"),
  };
}
