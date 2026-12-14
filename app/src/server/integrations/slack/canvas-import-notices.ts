import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { canvasImportRequests, tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { lockRoutingAuthorityFences } from "../routing/access-fence";
import { OutboxError } from "../outbound/errors";
import { enqueueOutboxOp } from "../outbound/enqueue";
import { registerOutboundNoticeKind } from "../outbound/notice-kinds";
import {
  recheckSlackCanvasSourceAuthority,
  slackCanvasSourceAuthorityFences,
  SlackCanvasAuthorityError,
} from "./canvas-authority";

export type CanvasImportFailureReason = "unreadable" | "read_only" | "no_access" | "not_attachable";
const bodies: Record<CanvasImportFailureReason, string> = {
  unreadable:
    "unc couldn't import this Canvas because it can't read it. Share the Canvas into this conversation and post the link again.",
  read_only:
    "unc couldn't import this Canvas because it can only view it. Give unc edit access to the Canvas and post the link again.",
  no_access:
    "unc couldn't import this Canvas because it couldn't confirm you have access to it. Share the Canvas into this conversation and post the link again.",
  not_attachable:
    "unc couldn't attach this Canvas because the unc document it backs is in a project you can't access.",
};
const noticeSchema = z
  .object({
    requestId: z.string().min(1),
    inboxId: z.uuid(),
    deliveryId: z.uuid(),
    reason: z.enum(["unreadable", "read_only", "no_access", "not_attachable", "overflow"]),
    overflow: z.number().int().positive().optional(),
  })
  .strict();
type Notice = z.infer<typeof noticeSchema>;
const noticeKind = "slack.canvas_import";
function body(data: Notice): string {
  if (data.reason !== "overflow") return bodies[data.reason];
  return `unc imports at most 10 Canvas links per message. ${String(data.overflow)} ${data.overflow === 1 ? "link was" : "links were"} not imported.`;
}
async function sourceRequest(tx: Tx, data: Notice) {
  const [request] = await tx
    .select()
    .from(canvasImportRequests)
    .where(eq(canvasImportRequests.id, data.requestId))
    .limit(1);
  const source = request?.sourceAuthority;
  if (
    !request ||
    !source ||
    source.inboxId !== data.inboxId ||
    source.deliveryId !== data.deliveryId
  )
    return null;
  return { request, source };
}
let registered = false;
export function registerCanvasImportNotices(): void {
  if (registered) return;
  registered = true;
  registerOutboundNoticeKind({
    kind: noticeKind,
    payloadSchema: noticeSchema,
    disclosure: "result",
    async prelock(tx, input) {
      const current = await sourceRequest(tx, noticeSchema.parse(input.data));
      if (!current) throw new OutboxError("destination_unauthorized");
      try {
        await lockRoutingAuthorityFences(tx, slackCanvasSourceAuthorityFences(current.source));
      } catch (error) {
        if (error instanceof SlackCanvasAuthorityError)
          throw new OutboxError("destination_unauthorized");
        throw error;
      }
    },
    async authorize(tx, input) {
      const current = await sourceRequest(tx, noticeSchema.parse(input.data));
      if (
        !current ||
        input.op.taskId !== current.request.hostTaskId ||
        input.op.channelId !== current.source.channel.id
      )
        return false;
      try {
        await recheckSlackCanvasSourceAuthority(tx, current.source);
      } catch (error) {
        if (error instanceof SlackCanvasAuthorityError) return false;
        throw error;
      }
      return true;
    },
    render(_tx, input) {
      return Promise.resolve({ text: body(noticeSchema.parse(input.data)) });
    },
  });
}

/** Source authority is already admitted and task-owned; outbox freezes this exact source only. */
export async function enqueueCanvasImportNotice(
  tx: Tx,
  input: {
    request: typeof canvasImportRequests.$inferSelect;
    reason: Notice["reason"];
    overflow?: number;
  },
): Promise<void> {
  const source = input.request.sourceAuthority;
  if (!source) return;
  const [task] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(eq(tasks.id, input.request.hostTaskId), eq(tasks.projectId, input.request.projectId)),
    )
    .limit(1);
  if (!task) return;
  const data: Notice = {
    requestId: input.request.id,
    inboxId: source.inboxId,
    deliveryId: source.deliveryId,
    reason: input.reason,
    ...(input.overflow === undefined ? {} : { overflow: input.overflow }),
  };
  await enqueueOutboxOp(tx, {
    subject: { taskId: input.request.hostTaskId, channelId: source.channel.id },
    op: "post",
    payload: { op: "post", text: body(data), notice: { kind: noticeKind, data } },
    actor: { kind: "system" },
    idempotencyKey: JSON.stringify([
      noticeKind,
      source.channel.id,
      source.inboxId,
      input.reason === "overflow" ? "overflow" : input.request.canvasId,
    ]),
  });
}
