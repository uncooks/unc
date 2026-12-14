import { isSlackUnfurlRichLive } from "./unfurl-disclosure";
import type { AppDb } from "@/server/db/client";
import type {
  DispatchOutcome,
  OutboxHandlerContext,
  OutboxRow,
  ReconcileOutcome,
} from "../routing/registry";
import type { SlackClient, SlackUnfurlMap } from "./client";
import { registerDisclosureRevokeHook } from "../outbound/disclosure-grants";
import {
  restrictSlackUnfurlProjection,
  readSlackUnfurlOperation,
  settleSlackUnfurlWrite,
  restrictSlackGrantUnfurls,
} from "./provider-storage";

let registered = false;
export function registerSlackUnfurlConvergence(): void {
  if (registered) return;
  registered = true;
  registerDisclosureRevokeHook(restrictSlackGrantUnfurls);
}

/** I/O stays outside the projection transaction; obsolete completions durably request newest state. */
export async function dispatchSlackUnfurlOutbox(input: {
  client: SlackClient;
  op: OutboxRow;
  ctx: Pick<OutboxHandlerContext, "db" | "signal">;
}): Promise<DispatchOutcome> {
  const row = await readSlackUnfurlOperation(input.ctx.db, input.op);
  if (!row || !("op" in input.op.payload) || input.op.payload.op !== "unfurl")
    return { rejected: true, code: "destination_unauthorized" };
  if (input.op.payload.generation !== row.generation) {
    if (input.op.idempotencyKey.endsWith(":converge"))
      await settleSlackUnfurlWrite(input.ctx.db, row.id, input.op.payload.generation, false);
    return { sent: true };
  }
  if (row.desired === "rich" && !(await isSlackUnfurlRichLive(input.ctx.db, row))) {
    await restrictSlackUnfurlProjection(input.ctx.db, row.id, row.generation);
    return { sent: true };
  }
  const unfurls: SlackUnfurlMap = {
    [row.url]: row.desired === "rich" && row.rich ? row.rich : row.restricted,
  };
  let confirmed = false;
  try {
    await input.client.chatUnfurl(
      { channel: row.channel, ts: row.messageTs, unfurls, maxRetries: 0 },
      { signal: input.ctx.signal },
    );
    confirmed = true;
    // A vanished human message has no remaining decoration; it is not a bot delete target.
    return { sent: true };
  } finally {
    await settleSlackUnfurlWrite(input.ctx.db, row.id, row.generation, confirmed);
  }
}

export async function reconcileSlackUnfurlOutbox(input: {
  db: AppDb;
  client: SlackClient;
  op: OutboxRow;
  signal: AbortSignal;
}): Promise<ReconcileOutcome> {
  const row = await readSlackUnfurlOperation(input.db, input.op);
  if (!row || !("op" in input.op.payload) || input.op.payload.op !== "unfurl")
    return { unknown: true };
  if (input.op.payload.generation !== row.generation) {
    await settleSlackUnfurlWrite(
      input.db,
      row.id,
      input.op.payload.generation,
      false,
      new Date(Date.now() + 60_000),
    );
    return {
      found: true,
      providerMessageId: row.messageTs,
      receipt: { coordinates: row.destination.coordinates },
    };
  }
  const outcome = await dispatchSlackUnfurlOutbox({
    client: input.client,
    op: input.op,
    ctx: { db: input.db, signal: input.signal },
  });
  return "sent" in outcome
    ? {
        found: true,
        providerMessageId: row.messageTs,
        receipt: { coordinates: row.destination.coordinates },
      }
    : { unknown: true };
}
