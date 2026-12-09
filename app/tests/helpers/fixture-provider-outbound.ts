import { fixtureCredentialIs, fixtureCredentials } from "./fixture-authority";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { projects } from "@/server/db/schema";
import type { JsonObject } from "@/lib/json-value";
import {
  getAuthorityKind,
  getIntegrationProvider,
  mintSendAuthorityProof,
  registerAuthorityKind,
  registerIntegrationProvider,
  type ChannelKindSpec,
  type DispatchOutcome,
  type OutboundDestinationInput,
  type OutboxHandlerContext,
  type OutboxReconcileContext,
  type OutboxRow,
  type ReconcileOutcome,
} from "@/server/integrations/routing/registry";
import { resolveOutboxRootByProviderMessage } from "@/server/integrations/outbound/roots";
import { registerFixtureProvider } from "./fixture-provider";

export const fixtureOutboundControls: {
  calls: OutboxRow[];
  applications: { payload: OutboxRow["payload"]; seq: number }[];
  receipts: Map<string, { providerMessageId: string; coordinates: JsonObject }>;
  revoked: boolean;
  dispatch?: (
    op: OutboxRow,
    input: OutboundDestinationInput,
    ctx: OutboxHandlerContext,
  ) => Promise<DispatchOutcome>;
  reconcile?: (
    op: OutboxRow,
    input: OutboundDestinationInput,
    ctx: OutboxReconcileContext,
  ) => Promise<ReconcileOutcome>;
  applyLatest?: (payload: OutboxRow["payload"], seq: number) => Promise<DispatchOutcome>;
  reset(): void;
} = {
  calls: [],
  applications: [],
  receipts: new Map(),
  revoked: false,
  reset() {
    this.calls.length = 0;
    this.applications.length = 0;
    this.receipts.clear();
    this.revoked = false;
    delete this.dispatch;
    delete this.reconcile;
    delete this.applyLatest;
  },
};
export function outboundBarrier() {
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  return {
    reached,
    release,
    async wait() {
      entered();
      await waiting;
    },
  };
}
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing_fixture_provider");
  return value;
}
let registered = false;
export function registerFixtureOutboundProvider(): void {
  if (registered) return;
  registered = true;
  registerFixtureProvider();
  registerAuthorityKind({
    ...getAuthorityKind("fixture_api_key"),
    kind: "fixture_outbound",
    async acquireSendAuthority(tx, input) {
      if (input.subject === "connection_user" || input.subject === "task_user")
        return { refused: "destination_unauthorized" };
      const connection =
        input.subject === "task_channel"
          ? input.channelRow.coordinates.connectionKey
          : input.destination.connection.connectionKey;
      if (typeof connection !== "string" || fixtureOutboundControls.revoked)
        return { refused: "destination_access_revoked" };
      const [key] = await tx
        .select({ id: fixtureCredentials.id })
        .from(fixtureCredentials)
        .innerJoin(projects, eq(projects.id, fixtureCredentials.projectId))
        .where(
          and(
            fixtureCredentialIs(connection),
            eq(fixtureCredentials.projectId, input.projectId),
            eq(projects.accountId, input.accountId),
            isNull(fixtureCredentials.deletedAt),
          ),
        )
        .for("share", { of: fixtureCredentials });
      if (!key) return { refused: "destination_access_revoked" };
      return mintSendAuthorityProof(tx, input);
    },
  });
  const coordinateSchema = z.object({
    connectionKey: z.string(),
    conversation: z.string().optional(),
  });
  function channel(kind: "root" | "plain" | "in_place"): ChannelKindSpec {
    const base = required(getIntegrationProvider("fixture-channel").channelKinds?.thread);
    const outbound: NonNullable<ChannelKindSpec["outbound"]> = {
      supportedOps: [
        "create_root",
        "post",
        "update",
        "delete",
        "reaction",
        "status",
        "upload",
        "result_card",
        "callback",
      ],
      postable: true,
      rootRequired: (coords) => kind === "root" && !coords.conversation,
      threadCoordinates: (coords, receipt) => ({ ...coords, ...receipt.coordinates }),
      sendAuthorityKind: "fixture_outbound",
      sendFence: (input) => ({
        authorityKind: "fixture_outbound",
        ...(input.subject === "connection_user"
          ? { projectId: null, subject: "connection_user" as const }
          : { projectId: input.projectId }),
        lockOwner: input.outboxRow.destination.connection.connectionKey,
      }),
      recheckDestination() {
        return Promise.resolve(
          fixtureOutboundControls.revoked
            ? { refused: "destination_access_revoked" }
            : { ok: true },
        );
      },
      label: (coords) =>
        `Fixture ${typeof coords.conversation === "string" ? coords.conversation : kind}`,
      handlers: {},
      reconcile: {
        async reconcile(op, input, ctx) {
          if (fixtureOutboundControls.reconcile)
            return fixtureOutboundControls.reconcile(op, input, ctx);
          const receipt = fixtureOutboundControls.receipts.get(op.marker ?? op.id);
          return receipt
            ? {
                found: true,
                providerMessageId: receipt.providerMessageId,
                receipt: { coordinates: receipt.coordinates },
              }
            : { not_found: true };
        },
      },
    };
    for (const op of outbound.supportedOps)
      outbound.handlers[op] = {
        async dispatch(row, input, ctx) {
          fixtureOutboundControls.calls.push(row);
          if (fixtureOutboundControls.dispatch)
            return fixtureOutboundControls.dispatch(row, input, ctx);
          const providerMessageId = randomUUID();
          const coordinates = {
            ...row.destination.coordinates,
            conversation:
              row.op === "create_root"
                ? providerMessageId
                : typeof row.destination.coordinates.conversation === "string"
                  ? row.destination.coordinates.conversation
                  : "plain",
          };
          fixtureOutboundControls.receipts.set(row.marker ?? row.id, {
            providerMessageId,
            coordinates,
          });
          return { sent: true, providerMessageId, receipt: { coordinates } };
        },
      };
    if (kind === "in_place")
      outbound.inPlaceStatus = {
        maxProcessingMs: 10,
        async applyLatest(payload, seq) {
          fixtureOutboundControls.applications.push({ payload, seq });
          return fixtureOutboundControls.applyLatest
            ? fixtureOutboundControls.applyLatest(payload, seq)
            : { sent: true };
        },
      };
    return {
      ...base,
      kind,
      coordinateSchema,
      outbound,
      connectionKey: (coords) =>
        typeof coords.connectionKey === "string" ? coords.connectionKey : null,
      conversationKey: (coords) =>
        typeof coords.conversation === "string" ? coords.conversation : null,
      replyEventTypes: ["reply"],
    };
  }
  registerIntegrationProvider({
    id: "fixture-outbound",
    source: "webhook",
    eventTypes: {
      reply: {
        ...required(getIntegrationProvider("fixture").eventTypes.reply),
        type: "reply",
        label: "Reply",
        triggerChannelKinds: [{ provider: "fixture-outbound", kind: "root" }],
        resolveParentRoot: (tx, inbox) =>
          resolveOutboxRootByProviderMessage(tx, inbox, inbox.parentSubjectKey ?? ""),
      },
    },
    channelKinds: { root: channel("root"), plain: channel("plain"), in_place: channel("in_place") },
    async listDestinations(db, input) {
      const rows = await db
        .select({ id: fixtureCredentials.id })
        .from(fixtureCredentials)
        .where(
          and(
            eq(fixtureCredentials.projectId, input.projectId),
            isNull(fixtureCredentials.deletedAt),
          ),
        );
      return rows.map((row) => ({
        provider: "fixture-outbound",
        kind: "plain",
        label: "Fixture plain",
        destination: { connectionKey: row.id, conversation: "plain" },
      }));
    },
  });
}
