import { assertAccountDeletionAuthorityHeld } from "@/server/db/account-deletion-authority";
import {
  lockNormalWorkProjects,
  ProjectDeletionStartedError,
} from "@/server/db/normal-work-authority";
import { z } from "zod";
import type { ChannelSpec } from "@/server/db/json-types";
import type { Tx } from "@/server/task-state/tx";
import { channelLogicalKey } from "./channel-identity";
import type { RoutingAuthorityFence } from "./access-fence";
import {
  listIntegrationProviders,
  type AuthorityRefusal,
  type InboxChannelDestinationInput,
  type ResolvedChannelDestination,
} from "./registry";
import { RoutingRefusal } from "./settlement";

const destinationSchema = z.intersection(
  z.object({ coordinates: z.record(z.string(), z.json()).optional() }),
  z.union([
    z.object({
      privacy: z.literal("public"),
      ownerUserId: z.null(),
      accessRevision: z.int().nullable(),
      bindingRevision: z.int().nullable(),
    }),
    z.object({
      privacy: z.literal("private"),
      ownerUserId: z.string().min(1),
      accessRevision: z.int().nullable(),
      bindingRevision: z.int().nullable(),
    }),
  ]),
);

const destinationBrand: unique symbol = Symbol("task-channel-destination");
export interface TaskChannelDestinationProof {
  readonly [destinationBrand]: true;
}
interface DestinationScope {
  tx: Tx;
  accountId: string;
  projectId: string;
  logicalKey: string;
  channel: ChannelSpec;
  stage: InboxChannelDestinationInput["stage"];
  destination: Readonly<ResolvedChannelDestination>;
}
const destinations = new WeakMap<TaskChannelDestinationProof, DestinationScope>();
export interface CheckedTaskChannelDestination {
  channel: ChannelSpec;
  destination: Readonly<ResolvedChannelDestination>;
}

/** Privacy cannot change on attach; owner equality applies only to owner-scoped kinds. */
export function isTaskChannelDestinationCompatible(
  existing: { privacy: string; ownerUserId: string | null } | undefined,
  destination: Pick<ResolvedChannelDestination, "privacy" | "ownerUserId">,
  channel?: Pick<ChannelSpec, "provider" | "kind">,
): boolean {
  const accessScoped =
    channel &&
    listIntegrationProviders().find((provider) => provider.id === channel.provider)?.channelKinds?.[
      channel.kind
    ]?.privateAccess;
  return (
    !existing ||
    (existing.privacy === destination.privacy &&
      (existing.ownerUserId === destination.ownerUserId ||
        (destination.privacy === "private" && Boolean(accessScoped))))
  );
}

function uniqueDestinationInputs(inputs: readonly InboxChannelDestinationInput[]) {
  return [
    ...new Map(
      inputs.map((input) => [
        JSON.stringify([input.accountId, input.projectId, channelLogicalKey(input.channel)]),
        input,
      ]),
    ).values(),
  ];
}

function channelKind(input: InboxChannelDestinationInput) {
  return listIntegrationProviders().find((provider) => provider.id === input.channel.provider)
    ?.channelKinds?.[input.channel.kind];
}

function checkedDestination(result: ResolvedChannelDestination | AuthorityRefusal) {
  if ("refused" in result) return result;
  const parsed = destinationSchema.safeParse(result);
  return parsed.success ? Object.freeze(parsed.data) : { refused: "channel_destination_invalid" };
}

/** Read-only counterpart of the fenced resolution; cannot mint attachment authority. */
export async function checkTaskChannelDestinations(
  tx: Tx,
  inputs: readonly InboxChannelDestinationInput[],
): Promise<
  | AuthorityRefusal
  | {
      destinations: readonly CheckedTaskChannelDestination[];
      pending: "permission_witness"[];
    }
> {
  const checked: CheckedTaskChannelDestination[] = [];
  const pending = new Set<"permission_witness">();
  for (const input of uniqueDestinationInputs(inputs)) {
    const kind = channelKind(input);
    if (!kind) return { refused: "channel_kind_unknown" };
    const result = await kind.checkDestination(tx, input);
    const destination = checkedDestination(result);
    if ("refused" in destination) return destination;
    if (!("refused" in result)) for (const item of result.pending ?? []) pending.add(item);
    checked.push({ channel: input.channel, destination });
  }
  return { destinations: checked, pending: [...pending] };
}

export interface PreparedTaskChannelDestinations {
  readonly fences: readonly RoutingAuthorityFence[];
}
const resolutions = new WeakMap<
  PreparedTaskChannelDestinations,
  {
    count: number;
    refusals: AuthorityRefusal[];
    byTx: WeakMap<Tx, (TaskChannelDestinationProof | AuthorityRefusal)[]>;
  }
>();

/** Pure preparation; each registered resolver acquires its own chain in the global fence order. */
export function prepareTaskChannelDestinations(
  inputs: readonly InboxChannelDestinationInput[],
): PreparedTaskChannelDestinations {
  const unique = uniqueDestinationInputs(inputs);
  const byTx = new WeakMap<Tx, (TaskChannelDestinationProof | AuthorityRefusal)[]>();
  const fences: RoutingAuthorityFence[] = [];
  const refusals: AuthorityRefusal[] = [];
  for (const input of unique) {
    const kind = channelKind(input);
    if (!kind) {
      refusals.push({ refused: "channel_kind_unknown" });
      continue;
    }
    fences.push({
      identity: kind.destinationFence(input),
      acquire: async (tx) => {
        const account = await assertAccountDeletionAuthorityHeld(tx, input.accountId);
        let result =
          account.deletionStartedAt !== null
            ? { refused: "account_is_being_deleted" }
            : checkedDestination(await kind.resolveDestination(tx, input));
        if (!("refused" in result)) {
          try {
            await lockNormalWorkProjects(tx, [input.projectId]);
          } catch (error) {
            if (error instanceof ProjectDeletionStartedError)
              result = { refused: "project_is_being_deleted" };
            else throw error;
          }
        }
        if (
          !("refused" in result) &&
          result.coordinates &&
          channelLogicalKey({ ...input.channel, destination: result.coordinates }) !==
            channelLogicalKey(input.channel)
        )
          result = { refused: "channel_destination_invalid" };
        const entries = byTx.get(tx) ?? [];
        if ("refused" in result) entries.push(result);
        else {
          const proof: TaskChannelDestinationProof = { [destinationBrand]: true };
          destinations.set(proof, {
            tx,
            accountId: input.accountId,
            projectId: input.projectId,
            logicalKey: channelLogicalKey(input.channel),
            channel: input.channel,
            stage: input.stage,
            destination: result,
          });
          entries.push(proof);
        }
        byTx.set(tx, entries);
      },
    });
  }
  const prepared: PreparedTaskChannelDestinations = { fences };
  resolutions.set(prepared, { count: fences.length, refusals, byTx });
  return prepared;
}

/** Read retained outcomes only after the holder probe and current-candidate gates. No locks or I/O. */
export function resolveTaskChannelDestinations(
  tx: Tx,
  prepared: PreparedTaskChannelDestinations,
): readonly TaskChannelDestinationProof[] {
  const scope = resolutions.get(prepared);
  const entries = scope?.byTx.get(tx) ?? [];
  if (!scope || scope.count !== entries.length)
    throw new Error("task_channel_destinations_unfenced");
  if (scope.refusals[0]) throw new RoutingRefusal(scope.refusals[0].refused);
  const proofs: TaskChannelDestinationProof[] = [];
  for (const entry of entries) {
    if ("refused" in entry) throw new RoutingRefusal(entry.refused);
    proofs.push(entry);
  }
  return proofs;
}

export function readTaskChannelDestination(
  tx: Tx,
  projectId: string,
  proof: TaskChannelDestinationProof,
): Readonly<DestinationScope> {
  const scope = destinations.get(proof);
  if (
    !scope ||
    scope.tx !== tx ||
    scope.projectId !== projectId ||
    scope.logicalKey !== channelLogicalKey(scope.channel)
  )
    throw new Error("task_channel_destination_proof_missing");
  return scope;
}
