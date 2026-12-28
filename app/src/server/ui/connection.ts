import { assertBrowserAgentExecutionUnpaused } from "@/server/engine/browser-agent-pause";
import { withMcpPauseScopeRetry } from "@/server/mcp/pause-authority";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { z } from "zod";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import { browserPublications } from "@/server/replica/browser";
import { publicErrorMessage } from "@/server/public-error";
import { admitBrowserUpgrade } from "./browser-origin";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { ulid } from "ulid";
import { and, eq } from "drizzle-orm";
import { startWsHeartbeat } from "@/server/ws-heartbeat";
import { getAuth } from "@/server/auth/auth";
import { gateSessionAccess } from "@/server/auth/access-gate";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { agents, events, members, projects, tasks } from "@/server/db/schema";
import { TRPCError } from "@trpc/server";
import { getTaskForUser } from "@/server/trpc/access";
import {
  addPtyStreamer,
  reservePtyStart,
  getPtyStreamer,
  registerUiTaskSubscriber,
  removePtyStreamer,
  UI_HELD_DRAIN_MAX_ROUNDS,
  type PtyStreamerEntry,
} from "@/server/ui/hub";
import {
  uiEventWireFromRowOrNull,
  uiWireCapabilities,
  uiWireCapabilityNames,
  type UiWireCapabilities,
} from "@/server/ui/event-wire";
import { readUiCatchUpEvents, readUiCatchUpEventsByIds } from "@/server/ui/catch-up";
import type { Tx } from "@/server/task-state/tx";
import {
  UI_REPLAY_COMPLETE,
  uiWsMessageSchema,
  type FeedbackOutcome,
  type UiWsMessage,
} from "@/lib/ui-event-wire";
import type { ChatVerbosity } from "@/lib/transcript-verbosity";
import { feedbackDismissKey, type WireFeedbackRequest } from "@/lib/feedback";
import { withDbRetry } from "@/server/db/retry";
import { collectTaskEventPublication, insertTaskEventRowIfAbsent } from "@/server/engine/events";
import { authorityForRuntime } from "@/server/runtime/connection";
import {
  SessionSupersededError,
  type AppDbOrTx,
  type SessionAuthority,
} from "@/server/runtime/session-authority";
import { lockRuntimeReachabilityForProject } from "@/server/engine/runtime-pinning";
import {
  interruptAgentCommand,
  provideAnswersCommand,
  provideFeedbackCommand,
  ptyInputCommand,
  ptyResizeCommand,
  ptyStreamStartCommand,
  ptyStreamStopCommand,
  dropOrphanPtyViewers,
  sendRuntimeCommand,
} from "@/server/runtime/commands";
import { type RuntimeCommandBody } from "@/server/runtime/protocol";
import { withSpan, recordError, recordRejection, tracer, type Span } from "@/server/tracing";
import {
  extractAndAttachUploads,
  extractUploadIds,
  rewriteUploadsToFileUrls,
} from "@/server/engine/uploads";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import {
  admitAndArmTuiAnswerMentions,
  routeMentionsAfterCommit,
} from "@/server/engine/chat-mentions";
import { runInBackground } from "@/server/engine/background";
import { withTaskPublicationTurn } from "@/server/engine/task-telemetry-publication";
import {
  attachHumanTextReferencesInTransaction,
  prepareHumanTextReferencesInTransaction,
  publishHumanTextAttachments,
} from "@/server/engine/human-text-attachments";
import {
  runAuthorizedUiTaskFanoutInTransaction,
  type UiTaskSocketIdentity,
} from "@/server/ui/membership-authority";

// `permessage-deflate` is NOT on by default in `ws` (memory/fragmentation
// caution), and the initial catch-up is by far the biggest thing this endpoint
// ever sends — a chat transcript compresses ~4-5x. Every browser offers the
// extension, so leaving it off was pure wire waste.
//
//   * `threshold` — frames below it are sent uncompressed. `PtyOutput` is a
//     high-rate stream of small frames where per-frame deflate would cost more
//     CPU than it saves bytes; 1 KiB keeps those on the cheap path while every
//     catch-up batch and every chat event clears it.
//   * `zlibDeflateOptions` — a deflate context lives for the life of the
//     connection (context takeover is what makes cross-frame compression good),
//     so its memory is per-open-tab. `memLevel: 7` halves the window bookkeeping
//     versus zlib's default 8 at negligible ratio cost.
//   * `concurrencyLimit` — bounds how many zlib jobs run at once so a burst of
//     reconnects can't saturate the libuv threadpool that also serves fs/dns.
const uiWss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: {
    threshold: 1024,
    concurrencyLimit: 10,
    zlibDeflateOptions: { level: 6, memLevel: 7 },
  },
});
const stopUiHeartbeat = startWsHeartbeat(uiWss);

// Catch-up batching bounds. Events are grouped into `EventBatch` frames so a
// 1.8k-event backlog costs the browser ~10 `onmessage` + `JSON.parse` calls
// instead of 1.8k. Capped on BOTH axes: count keeps a batch of tiny gauge rows
// from growing unbounded, bytes keep a batch of fat `WorktreeChanged`-class
// rows from producing a multi-megabyte frame the client must parse atomically.
const BATCH_MAX_EVENTS = 250;
const BATCH_MAX_BYTES = 512 * 1024;

/** What a catch-up actually put on the wire, for the connection span. */
interface CatchUpStats {
  events: number;
  bytes: number;
  frames: number;
  /** Event type accounting for the most bytes — the thing to look at first. */
  topEventType: string | null;
  topEventTypeBytes: number;
}

function mergeCatchUpStats(a: CatchUpStats, b: CatchUpStats): CatchUpStats {
  const top = b.topEventTypeBytes > a.topEventTypeBytes ? b : a;
  return {
    events: a.events + b.events,
    bytes: a.bytes + b.bytes,
    frames: a.frames + b.frames,
    topEventType: top.topEventType,
    topEventTypeBytes: top.topEventTypeBytes,
  };
}

/**
 * Stream the catch-up rows to a freshly-connected client as `EventBatch`
 * frames and report what went out. Live (post-catch-up) pushes stay per-frame —
 * they arrive one at a time, so there is nothing to batch.
 *
 * Each event is serialized EXACTLY ONCE; the resulting string is what feeds the
 * byte tally, the batch size cap, and the frame body alike.
 */
function sendCatchUpRows(
  ws: WebSocket,
  rows: (typeof events.$inferSelect)[],
  capabilities: UiWireCapabilities,
): CatchUpStats {
  const bytesByType = new Map<string, number>();
  let eventCount = 0;
  let bytes = 0;
  let frames = 0;

  // --- flush timing -------------------------------------------------------
  // `ws.send()` only queues into the socket; its completion callback fires once
  // the frame has actually been written out. That callback is the ONLY place
  // the real drain is observable — the enclosing `ws.ui.connection` span ends
  // the moment this function returns, which is why it once reported ~100ms for
  // a transfer the browser waited ~10s on.
  //
  // Send callbacks fire in send order, so "the last frame landed" is
  // `completed === frames` once `totalFrames` is known. Tracked with a counter
  // rather than by decorating the final send, because the final frame is only
  // identifiable after the loop has ended — and by then the earlier callbacks
  // may already have run.
  let flushSpan: Span | null = null;
  let spanEnded = false;
  let completed = 0;
  let totalFrames: number | null = null;
  const endFlushSpan = () => {
    if (spanEnded || !flushSpan) return;
    spanEnded = true;
    ws.off("close", endFlushSpan);
    flushSpan.end();
  };
  const maybeEndFlushSpan = () => {
    if (totalFrames !== null && completed >= totalFrames) endFlushSpan();
  };
  const onFrameSent = (err?: Error) => {
    if (spanEnded) return;
    // Closing during a flush cancels outstanding writes, including frames
    // queued for compression before the socket closed.
    if (!isOpenUiSocket(ws)) {
      endFlushSpan();
      return;
    }
    completed++;
    if (err && flushSpan) recordError(flushSpan, err, "Catch-up flush failed");
    maybeEndFlushSpan();
  };
  const sendFrame = (data: string) => {
    if (!isOpenUiSocket(ws)) return;
    if (!flushSpan) {
      flushSpan = tracer.startSpan("ws.ui.catchup_flush");
      // A socket torn down mid-flush may never deliver its remaining send
      // callbacks, which would leak an unended span.
      ws.once("close", endFlushSpan);
    }
    frames++;
    ws.send(data, onFrameSent);
  };

  // Serialized events pending in the current batch.
  let chunk: string[] = [];
  let chunkBytes = 0;
  const flushChunk = () => {
    if (chunk.length === 0) return;
    // Assembled from the already-serialized members so the backlog is
    // serialized once rather than twice. This MUST stay byte-identical to
    // `JSON.stringify(... satisfies UiEventBatchMessage)` — the catch-up test
    // parses these frames back through `uiEventBatchMessageSchema`, which is
    // what holds the hand-written envelope to the schema.
    sendFrame(`{"type":"EventBatch","events":[${chunk.join(",")}]}`);
    chunk = [];
    chunkBytes = 0;
  };

  for (const row of rows) {
    if (!isOpenUiSocket(ws)) break;
    const wire = uiEventWireFromRowOrNull(row, capabilities);
    if (!wire) continue;
    const json = JSON.stringify(wire);
    eventCount++;
    bytes += json.length;
    bytesByType.set(row.eventType, (bytesByType.get(row.eventType) ?? 0) + json.length);

    // Cap on the serialized size, so it tracks what actually goes on the wire
    // rather than a row count that says nothing about size.
    if (
      chunk.length > 0 &&
      (chunk.length >= BATCH_MAX_EVENTS || chunkBytes + json.length > BATCH_MAX_BYTES)
    ) {
      flushChunk();
      if (!isOpenUiSocket(ws)) break;
    }
    chunk.push(json);
    chunkBytes += json.length;
  }
  flushChunk();

  totalFrames = frames;
  if (!isOpenUiSocket(ws)) endFlushSpan();
  else maybeEndFlushSpan();

  let topEventType: string | null = null;
  let topEventTypeBytes = 0;
  for (const [type, typeBytes] of bytesByType) {
    if (typeBytes > topEventTypeBytes) {
      topEventType = type;
      topEventTypeBytes = typeBytes;
    }
  }
  return { events: eventCount, bytes, frames, topEventType, topEventTypeBytes };
}

function incomingMessageToHeaders(req: IncomingMessage): Headers {
  const h = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const v of value) {
        h.append(key, v);
      }
    } else {
      h.set(key, value);
    }
  }
  return h;
}

/** The NOT_FOUND `TRPCError` `getTaskForUser` throws, by instance or stable name. */
function isTaskNotFoundRefusal(err: Error): boolean {
  if (err instanceof TRPCError) return err.code === "NOT_FOUND";
  return err.name === "TRPCError" && (err as Error & { code?: string }).code === "NOT_FOUND";
}

async function wireUiSocket(ws: WebSocket, req: IncomingMessage, url: URL): Promise<void> {
  return withSpan("ws.ui.connection", { "ws.endpoint": "/ws/ui" }, async (span) => {
    await ensureE2ePgliteBeforeDb();
    const db = getDb();
    const headers = incomingMessageToHeaders(req);
    const rawSession = await (await getAuth()).api.getSession({ headers });
    const decision = await gateSessionAccess(rawSession, db, {
      kind: "websocket",
      endpoint: "/ws/ui",
      phase: "handshake",
    });
    if (!rawSession || decision.kind !== "allow") {
      recordRejection(span, "unauthorized");
      ws.close(1008, "Unauthorized");
      return;
    }
    span.setAttribute("user.id", rawSession.user.id);

    const taskId = url.searchParams.get("taskId");
    if (!taskId || taskId.length < 1) {
      recordRejection(span, "task_id_required");
      ws.close(1008, "taskId required");
      return;
    }
    span.setAttribute("task.id", taskId);

    // The MODE COMES FROM THE CLIENT, not a DB re-read. The client's journal is
    // a prefix of the stream it believes it is receiving, so the two must agree
    // exactly; a server that re-read the preference would disagree for the
    // window between a toggle's write and the client's reconnect, and write
    // holes into the journal. No security angle — `verbose` reveals only more
    // of this user's own already-authorized task events.
    // Absent means verbose; only an explicit `verbose=0` filters.
    const verbosity: ChatVerbosity =
      url.searchParams.get("verbose") === "0" ? "concise" : "verbose";
    span.setAttribute("chat.verbosity", verbosity);

    let socketIdentity: UiTaskSocketIdentity;
    try {
      const { accountId, membershipId, task } = await getTaskForUser(
        db,
        rawSession.user.id,
        taskId,
      );
      span.setAttribute("org.id", accountId);
      socketIdentity = {
        membershipId,
        accountId,
        userId: rawSession.user.id,
        projectId: task.projectId,
      };
    } catch (err) {
      // `getTaskForUser` refuses an inaccessible task with NOT_FOUND. Anything
      // else it throws (connection loss, timeout) is a failure.
      if (err instanceof Error && isTaskNotFoundRefusal(err))
        recordRejection(span, "task_not_found");
      else
        recordError(
          span,
          err instanceof Error ? err : new Error("Task not found"),
          "Task not found",
        );
      ws.close(1008, "Task not found");
      return;
    }

    // `ws` does not buffer frames for a missing listener, so the upgrade paused
    // the socket until this handler exists; it resumes right after, before the
    // catch-up queries. Messages sent right after `onopen` (e.g. `ptyStreamStart`)
    // wait in the socket instead of being dropped during auth and task lookup.
    ws.on("message", (raw) => {
      try {
        const text = typeof raw === "string" ? raw : (raw as Buffer).toString("utf8");
        const parsed = uiWsMessageSchema.safeParse(JSON.parse(text));
        if (!parsed.success) return;
        const msg = parsed.data;
        switch (msg.type) {
          case "ptyInput":
            void withAuthorizedBrowserAgent(
              db,
              ws,
              socketIdentity,
              taskId,
              msg.agentId,
              async (witness) => {
                await forwardPtyCommand(db, ws, witness, {
                  type: "PtyInput",
                  data: msg.data,
                });
              },
            );
            break;
          case "ptyResize":
            void withAuthorizedBrowserAgent(
              db,
              ws,
              socketIdentity,
              taskId,
              msg.agentId,
              async (witness) => {
                await forwardPtyCommand(db, ws, witness, {
                  type: "PtyResize",
                  rows: msg.rows,
                  cols: msg.cols,
                });
              },
            );
            break;
          case "ptyStreamStart": {
            enqueueBrowserStreamLifecycle(ws, async () => {
              if (getPtyStreamer(taskId, ws) !== null || ws.readyState !== WebSocket.OPEN) return;
              await withAuthorizedBrowserAgent(
                db,
                ws,
                socketIdentity,
                taskId,
                msg.agentId,
                async (witness) => {
                  if (getPtyStreamer(taskId, ws) !== null || ws.readyState !== WebSocket.OPEN)
                    return;
                  const streamId = ulid();
                  const streamWitness = {
                    agentId: String(witness.agentId),
                    runtimeId: witness.runtimeId,
                    executionGeneration: witness.executionGeneration,
                    turnIncarnationId: witness.turnIncarnationId,
                  };
                  // Claim the agent before the command goes out. Between the
                  // dispatch and the registration below this viewer is
                  // attaching and otherwise invisible, and a geometry heal
                  // running in that gap would resize the terminal it is opening.
                  const releaseStart = reservePtyStart(ws, streamWitness);
                  let registered = false;
                  try {
                    await browserPublications().syncPtyViewers();
                    const admitted = await forwardPtyCommand(db, ws, witness, {
                      type: "PtyStreamStart",
                      streamId,
                    });
                    if (!admitted) return;
                    if (!isOpenUiSocket(ws)) {
                      await forwardPtyCommand(db, ws, witness, { type: "PtyStreamStop", streamId });
                      return;
                    }
                    addPtyStreamer(taskId, ws, streamWitness, streamId);
                    registered = true;
                    browserStreamWitnesses.set(ws, witness);
                  } finally {
                    releaseStart();
                    // A start that never registered leaves nothing behind to
                    // trigger the heal later: no second snapshot arrives on
                    // that runtime connection, so this is the last chance to
                    // notice the agent has no viewer.
                    if (!registered) {
                      void dropOrphanPtyViewers({
                        agentId: streamWitness.agentId,
                        runtimeId: streamWitness.runtimeId,
                        executionGeneration: streamWitness.executionGeneration,
                        spawnIncarnationId: streamWitness.turnIncarnationId,
                      });
                    }
                  }
                },
              );
            });
            break;
          }
          case "ptyStreamStop": {
            enqueueBrowserStreamLifecycle(ws, async () => {
              const existing = getPtyStreamer(taskId, ws);
              const witness = browserStreamWitnesses.get(ws);
              if (
                !existing ||
                !witness ||
                msg.agentId !== existing.agentId ||
                String(witness.agentId) !== existing.agentId
              )
                return;
              try {
                await forwardPtyCommand(db, ws, witness, {
                  type: "PtyStreamStop",
                  streamId: existing.streamId,
                });
              } finally {
                if (removeBrowserPtyRegistrationIfExact(taskId, ws, existing, witness)) {
                  healPtyStreamsAfterDetach(existing, witness);
                }
              }
            });
            break;
          }
          case "interruptAgent": {
            const agentIdNum = Number.parseInt(msg.agentId, 10);
            runInBackground("interruptAgent", async () => {
              await withAuthorizedBrowserAgent(
                db,
                ws,
                socketIdentity,
                taskId,
                msg.agentId,
                async (witness) => {
                  witness = { ...witness, executionMutation: true };
                  await assertBrowserRuntimeAuthorized(db, witness);
                  if (!Number.isNaN(agentIdNum)) {
                    await dispatchPendingInputsForAgent(db, agentIdNum, {
                      authority: witness.authority,
                      onClaimCommitted: async () => {
                        await beforeBrowserRuntimeDispatchForTests?.(witness);
                      },
                      dispatchFence: (
                        dispatch: () => void,
                        _deliveryAttemptId?: string,
                        writer?: AppDbOrTx,
                      ) =>
                        dispatchAuthorizedBrowserRuntimeCommand(
                          db,
                          // Input delivery owns its pause/runtime prefix before this nested fence.
                          { ...witness, executionMutation: false },
                          dispatch,
                          writer,
                        ),
                    });
                  }
                  await forwardPtyCommand(db, ws, witness, {
                    type: "InterruptAgent",
                  });
                },
              );
            });
            break;
          }
          case "provideAnswers":
            void withAuthorizedBrowserAgent(
              db,
              ws,
              socketIdentity,
              taskId,
              msg.agentId,
              (witness) =>
                forwardProvideAnswers(
                  db,
                  ws,
                  witness,
                  socketIdentity.userId,
                  msg.requestId,
                  msg.answers,
                ),
            ).catch((error) => {
              console.error("[ws-ui] answer authorization failed:", error);
              sendProvideAnswersAck(ws, {
                requestId: msg.requestId,
                ok: false,
                error: publicErrorMessage(error),
              });
            });
            break;
          case "provideFeedback":
            void forwardProvideFeedback(db, ws, socketIdentity, taskId, msg);
            break;
          case "dismissFeedback":
            void forwardDismissFeedback(db, ws, socketIdentity, taskId, msg);
            break;
        }
      } catch {
        /* ignore malformed messages */
      }
    });
    ws.resume();

    // `after` is a horizon the server certified (a replay marker's or warm-up
    // response's), never the client's newest received id: ids are not
    // commit-ordered, so a received id can sit above a row that committed later.
    const after = url.searchParams.get("after");

    // Registered before the replay read, held: every row committed after the
    // read began is published after this point, so its id is recorded here and
    // drained below. Cleanup is attached in the same tick, so a socket closing
    // mid-replay never leaves a subscriber behind.
    const capabilities = uiWireCapabilities(url.searchParams);
    const subscription = registerUiTaskSubscriber(taskId, ws, verbosity, socketIdentity, {
      held: true,
      capabilities,
    });
    const cleanup = () => {
      subscription.off();
      enqueueBrowserStreamLifecycle(ws, async () => {
        const witness = browserStreamWitnesses.get(ws);
        const existing = getPtyStreamer(taskId, ws);
        if (existing && witness && existing.agentId === String(witness.agentId)) {
          try {
            await forwardPtyCommand(db, ws, witness, {
              type: "PtyStreamStop",
              streamId: existing.streamId,
            });
          } finally {
            if (removeBrowserPtyRegistrationIfExact(taskId, ws, existing, witness)) {
              healPtyStreamsAfterDetach(existing, witness);
            }
          }
        }
      });
    };
    ws.on("close", cleanup);
    ws.on("error", cleanup);

    try {
      // Send the replay while handoff viewer/principal/link and membership fences remain held.
      let stats: CatchUpStats | undefined;
      let rejected = false;
      // Set from the deliver callback across awaits, so read through a call.
      const wasRejected = () => rejected;
      const sent = new Set<string>();
      const deliver = async (tx: Tx, rows: (typeof events.$inferSelect)[]) => {
        await runAuthorizedUiTaskFanoutInTransaction(tx, taskId, [
          {
            identity: socketIdentity,
            send: () => {
              const next = sendCatchUpRows(ws, rows, capabilities);
              stats = stats ? mergeCatchUpStats(stats, next) : next;
              for (const row of rows) sent.add(row.id);
              subscription.noteSentResets(
                rows.filter((row) => row.payload.type === "ConversationReset").map((row) => row.id),
              );
            },
            reject: () => {
              rejected = true;
              closeRevokedUiSocket(ws);
            },
          },
        ]);
      };
      const { collapsedDropped, horizon, head, version } = await readUiCatchUpEvents(
        db,
        { taskId, after, verbosity, viewerUserId: socketIdentity.userId },
        deliver,
      );
      if (wasRejected()) return;
      if (!stats) {
        subscription.off();
        return;
      }
      await afterUiReplayReadForTests?.(taskId, 0);
      const sendMarker = (resync: boolean) => {
        ws.send(
          JSON.stringify({
            ...UI_REPLAY_COMPLETE,
            horizon,
            head,
            version,
            capabilities: uiWireCapabilityNames(capabilities),
            ...(resync ? { resync: true } : {}),
          }),
        );
      };
      const drain = async (held: string[]) => {
        const ids = held.filter((id) => !sent.has(id));
        for (const id of ids) sent.add(id);
        await readUiCatchUpEventsByIds(
          db,
          { taskId, ids, verbosity, viewerUserId: socketIdentity.userId },
          deliver,
        );
      };
      // Drain the live rows recorded while the replay ran, re-read and
      // re-authorized at send. The marker and the switch to direct sends happen
      // in one tick once nothing is pending, so a client sees replay rows, held
      // rows, the marker, then live frames. A task publishing during every
      // round gets one final round after `UI_HELD_DRAIN_MAX_ROUNDS` that holds
      // the task's publication turn: no row can be recorded or fanned out
      // until the drain, marker and release are done, so later rows authorize
      // and send directly after them, under their own locks.
      const isOpen = () => ws.readyState === WebSocket.OPEN;
      for (let round = 1; ; round += 1) {
        if (!isOpen()) return;
        if (round > UI_HELD_DRAIN_MAX_ROUNDS) {
          await withTaskPublicationTurn(taskId, async () => {
            await afterUiReplayReadForTests?.(taskId, round);
            // Every fanout records under the turn, so one pass normally empties it.
            while (!wasRejected() && isOpen() && !subscription.releaseIfEmpty(sendMarker))
              await drain(subscription.takeHeld());
          });
          if (!isOpen()) return;
          break;
        }
        if (subscription.releaseIfEmpty(sendMarker)) break;
        await drain(subscription.takeHeld());
        if (wasRejected()) return;
        await afterUiReplayReadForTests?.(taskId, round);
      }
      if (wasRejected()) return;
      span.setAttributes({
        "ws.catchup.events": stats.events,
        "ws.catchup.bytes": stats.bytes,
        "ws.catchup.frames": stats.frames,
        "ws.catchup.collapsed_dropped": collapsedDropped,
        ...(stats.topEventType !== null && {
          "ws.catchup.top_event_type": stats.topEventType,
          "ws.catchup.top_event_type_bytes": stats.topEventTypeBytes,
        }),
      });
    } catch (err) {
      recordError(
        span,
        err instanceof Error ? err : new Error("Catch-up failed"),
        "Catch-up failed",
      );
      ws.close(1011, "Catch-up failed");
    }
  });
}

// ---------------------------------------------------------------------------
// PTY command forwarding (UI WebSocket → runtime)
// ---------------------------------------------------------------------------

type PtyCommand =
  | { type: "PtyInput"; data: string }
  | { type: "PtyResize"; rows: number; cols: number }
  | { type: "PtyStreamStart"; streamId: string }
  | { type: "PtyStreamStop"; streamId: string }
  | { type: "InterruptAgent" };

class BrowserRuntimeAuthorizationError extends Error {
  override readonly name = "BrowserRuntimeAuthorizationError";
}

class FeedbackCancelled extends Error {
  override readonly name = "FeedbackCancelled";
}
registerRuntimePolicyError("FeedbackCancelled", FeedbackCancelled.prototype);

interface BrowserRuntimeWitness {
  feedback?: boolean;
  userId: string;
  membershipId: string;
  accountId: string;
  projectId: string;
  taskId: string;
  agentId: number;
  runtimeId: string;
  executionGeneration: number;
  turnIncarnationId: string;
  authority: SessionAuthority;
  executionMutation?: boolean;
}

const browserRuntimeWitnessSchema = z.object({
  feedback: z.boolean().optional(),
  userId: z.string(),
  membershipId: z.string(),
  accountId: z.string(),
  projectId: z.string(),
  taskId: z.string(),
  agentId: z.number().int(),
  runtimeId: z.string(),
  executionGeneration: z.number().int(),
  turnIncarnationId: z.string(),
  executionMutation: z.boolean().optional(),
});
export const browserRuntimePolicy = defineDispatchPolicy(
  "browser",
  browserRuntimeWitnessSchema,
  async ({ db, authority, writer }, args, dispatch) => {
    const witness = { ...args, authority };
    if (dispatch) await dispatchAuthorizedBrowserRuntimeCommand(db, witness, dispatch, writer);
    else await assertBrowserRuntimeAuthorized(db, witness);
  },
);
registerRuntimePolicyError(
  "BrowserRuntimeAuthorizationError",
  BrowserRuntimeAuthorizationError.prototype,
);

const browserStreamWitnesses = new WeakMap<WebSocket, BrowserRuntimeWitness>();
const browserStreamLifecycle = new WeakMap<WebSocket, Promise<void>>();

/**
 * Every local detach ends here, whether or not its own stop was delivered.
 *
 * Keying this on THIS viewer's delivery would miss the case that matters. With
 * two viewers, the first one's failed stop leaves an orphan the heal cannot act
 * on, because the second viewer is still registered and the agent is still
 * being watched. When that second viewer later detaches cleanly, its own stop
 * succeeded — and the first one's orphan is still on the runtime, streaming,
 * with nothing left to notice it. So the last detach out of the agent says
 * "nobody is watching" regardless of how it got here.
 *
 * The guards make that safe and cheap: `dropOrphanPtyViewers` returns as soon
 * as any viewer or reservation remains, and a stop-all that finds an empty set
 * only re-asserts a geometry the runtime already has. The cost is one extra
 * command per agent per last-viewer-out.
 *
 * The local half has already run by the time this is called, so the registry no
 * longer claims this viewer. It covers a stop refused by a CONNECTED runtime —
 * revoked membership, lost session authority, a rejected or timed-out ACK —
 * where the browser's witness can no longer command anything but the control
 * plane's own authority still can. A stop lost to a dead socket takes the other
 * path: the heal returns early and the reconnect snapshot clears the orphan.
 */
function healPtyStreamsAfterDetach(
  registration: PtyStreamerEntry,
  witness: BrowserRuntimeWitness,
): void {
  void dropOrphanPtyViewers({
    agentId: registration.agentId,
    runtimeId: registration.runtimeId,
    executionGeneration: registration.executionGeneration,
    spawnIncarnationId: witness.turnIncarnationId,
  });
}

function removeBrowserPtyRegistrationIfExact(
  taskId: string,
  ws: WebSocket,
  registration: PtyStreamerEntry,
  witness: BrowserRuntimeWitness,
): boolean {
  // Keep these comparisons and deletes synchronous. A start that replaces
  // either half while the remote stop is in flight owns the socket now.
  if (browserStreamWitnesses.get(ws) !== witness) return false;
  if (removePtyStreamer(taskId, ws, registration) === null) return false;
  browserStreamWitnesses.delete(ws);
  return true;
}

function enqueueBrowserStreamLifecycle(ws: WebSocket, operation: () => Promise<void>): void {
  const previous = browserStreamLifecycle.get(ws) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(operation)
    .catch((error) => {
      console.error("[ws-ui] PTY stream lifecycle failed:", error);
    });
  browserStreamLifecycle.set(ws, next);
}

function isOpenUiSocket(ws: WebSocket): boolean {
  return ws.readyState === WebSocket.OPEN;
}
let afterUiReplayReadForTests: ((taskId: string, round: number) => Promise<void>) | null = null;

/**
 * Test seam: runs after a socket's replay was sent (round 0), before its held
 * rows drain, again after each drain round, and once more (round
 * `UI_HELD_DRAIN_MAX_ROUNDS + 1`) inside the task's publication turn, before
 * the final drain.
 */
export function setAfterUiReplayReadForTests(
  hook: ((taskId: string, round: number) => Promise<void>) | null,
): void {
  if (process.env.VITEST !== "true") throw new Error("test hook is unavailable");
  afterUiReplayReadForTests = hook;
}

let beforeBrowserRuntimeDispatchForTests:
  | ((witness: Readonly<BrowserRuntimeWitness>) => Promise<void>)
  | undefined;

export function setBeforeBrowserRuntimeDispatchForTests(
  hook: ((witness: Readonly<BrowserRuntimeWitness>) => Promise<void>) | undefined,
): void {
  if (process.env.VITEST !== "true") throw new Error("test hook is unavailable");
  beforeBrowserRuntimeDispatchForTests = hook;
}

function closeRevokedUiSocket(ws: WebSocket): void {
  if (ws.readyState === WebSocket.OPEN) ws.close(1008, "Authorization revoked");
}

async function sendAuthorizedBrowserRuntimeCommand(
  db: ReturnType<typeof getDb>,
  input: {
    ws: WebSocket;
    witness: BrowserRuntimeWitness;
    body: RuntimeCommandBody;
    timeoutMs?: number;
  },
): Promise<boolean> {
  const witness =
    input.body.type === "InterruptAgent"
      ? { ...input.witness, executionMutation: true }
      : input.witness;
  try {
    await sendRuntimeCommand(
      witness.runtimeId,
      input.body,
      input.timeoutMs,
      witness.authority,
      undefined,
      browserRuntimePolicy.before({ db, authority: witness.authority }, witness),
      browserRuntimePolicy.fence({ db, authority: witness.authority }, witness),
    );
  } catch (error) {
    if (
      error instanceof BrowserRuntimeAuthorizationError ||
      error instanceof SessionSupersededError ||
      (error instanceof Error && error.name === "SessionSupersededError")
    ) {
      closeRevokedUiSocket(input.ws);
      return false;
    }
    throw error;
  }
  return true;
}

async function dispatchAuthorizedBrowserRuntimeCommand(
  db: ReturnType<typeof getDb>,
  witness: BrowserRuntimeWitness,
  dispatch: () => void,
  writer?: AppDbOrTx,
): Promise<void> {
  // Pending-input callers run the interleaving hook after their claim commits,
  // before taking the final dispatch locks. The hook can use another DB writer.
  if (!writer) await beforeBrowserRuntimeDispatchForTests?.(witness);
  let admitted: true | undefined;
  try {
    const send = async (tx: AppDbOrTx) => {
      await assertBrowserRuntimeAuthorizedInTransaction(tx, witness);
      dispatch();
      return true as const;
    };
    admitted = writer
      ? await send(writer)
      : await withMcpPauseScopeRetry(() => witness.authority.runFenced(db, send));
  } catch (error) {
    if (!witness.feedback && error instanceof BrowserRuntimeAuthorizationError) {
      throw new SessionSupersededError(witness.runtimeId);
    }
    throw error;
  }
  if (admitted !== true) throw new SessionSupersededError(witness.runtimeId);
}

async function assertBrowserRuntimeAuthorized(
  db: ReturnType<typeof getDb>,
  input: BrowserRuntimeWitness,
): Promise<void> {
  const authorized = await withMcpPauseScopeRetry(() =>
    input.authority.runFenced(db, async (tx) => {
      await assertBrowserRuntimeAuthorizedInTransaction(tx, input);
      return true;
    }),
  );
  if (authorized !== true) {
    if (input.feedback) throw new SessionSupersededError(input.runtimeId);
    throw new BrowserRuntimeAuthorizationError();
  }
}

/** The socket's member still reaches the task's project. */
function selectBrowserTaskOwner(tx: AppDbOrTx, input: UiTaskSocketIdentity & { taskId: string }) {
  return tx
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      members,
      and(
        eq(members.id, input.membershipId),
        eq(members.organizationId, projects.accountId),
        eq(members.userId, input.userId),
      ),
    )
    .where(
      and(
        eq(tasks.id, input.taskId),
        eq(tasks.projectId, input.projectId),
        eq(projects.accountId, input.accountId),
        projectAccessSql(projects.id),
      ),
    )
    .limit(1);
}

async function assertBrowserRuntimeAuthorizedInTransaction(
  tx: AppDbOrTx,
  input: BrowserRuntimeWitness,
): Promise<void> {
  // Lock the membership row and nothing else. A locking clause with no `OF`
  // locks a row from every table in the FROM list, and this runs under
  // `runFenced` holding the runtime row FOR SHARE — share-locking the task row
  // here inverts against the MCP mutation fence, which holds the task row FOR
  // UPDATE and then takes the runtime row. See `membership-authority.ts`.
  const [owner] = await selectBrowserTaskOwner(tx, input).for("share", { of: members });
  if (owner === undefined) throw new BrowserRuntimeAuthorizationError();
  if (!(await lockRuntimeReachabilityForProject(tx, input.runtimeId, owner.projectId))) {
    throw new BrowserRuntimeAuthorizationError();
  }
  if (input.executionMutation) await assertBrowserAgentExecutionUnpaused(tx, input);
  const [agent] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.id, input.agentId),
        eq(agents.taskId, input.taskId),
        eq(agents.runtimeId, input.runtimeId),
        eq(agents.executionGeneration, input.executionGeneration),
        eq(agents.turnIncarnationId, input.turnIncarnationId),
      ),
    )
    .limit(1);
  if (agent === undefined) {
    // The socket still owns the task. An answer cannot follow a restarted agent.
    if (input.feedback) throw new FeedbackCancelled();
    throw new BrowserRuntimeAuthorizationError();
  }
}

async function withAuthorizedBrowserAgent(
  db: ReturnType<typeof getDb>,
  ws: WebSocket,
  socketIdentity: UiTaskSocketIdentity,
  taskId: string,
  wireAgentId: string,
  fn: (witness: BrowserRuntimeWitness) => Promise<void>,
  feedback?: FeedbackIdentity,
): Promise<void> {
  const agentId = Number.parseInt(wireAgentId, 10);
  if (Number.isNaN(agentId)) return;
  const [agent] = await db
    .select({
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      turnIncarnationId: agents.turnIncarnationId,
    })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.taskId, taskId)))
    .limit(1);
  if (
    feedback &&
    agent &&
    (agent.executionGeneration !== feedback.executionGeneration ||
      agent.turnIncarnationId !== feedback.spawnIncarnationId)
  )
    throw new FeedbackCancelled();
  if (!agent?.runtimeId || !agent.turnIncarnationId) {
    if (feedback && agent) throw new SessionSupersededError();
    closeRevokedUiSocket(ws);
    return;
  }
  const authority = authorityForRuntime(agent.runtimeId);
  if (authority === null) {
    if (feedback) throw new SessionSupersededError();
    closeRevokedUiSocket(ws);
    return;
  }
  try {
    const witness: BrowserRuntimeWitness = {
      userId: socketIdentity.userId,
      membershipId: socketIdentity.membershipId,
      accountId: socketIdentity.accountId,
      projectId: socketIdentity.projectId,
      taskId,
      agentId,
      runtimeId: agent.runtimeId,
      executionGeneration: agent.executionGeneration,
      turnIncarnationId: agent.turnIncarnationId,
      authority,
      ...(feedback && { feedback: true }),
    };
    await assertBrowserRuntimeAuthorized(db, witness);
    await fn(witness);
  } catch (error) {
    if (feedback && !(error instanceof BrowserRuntimeAuthorizationError)) throw error;
    if (
      error instanceof BrowserRuntimeAuthorizationError ||
      error instanceof SessionSupersededError ||
      (error instanceof Error && error.name === "SessionSupersededError")
    ) {
      closeRevokedUiSocket(ws);
      return;
    }
    throw error;
  }
}

async function forwardPtyCommand(
  db: ReturnType<typeof getDb>,
  ws: WebSocket,
  witness: BrowserRuntimeWitness,
  cmd: PtyCommand,
): Promise<boolean> {
  const agentId = String(witness.agentId);
  const exact = {
    expectedExecutionGeneration: witness.executionGeneration,
    expectedSpawnIncarnationId: witness.turnIncarnationId,
  };
  let body: RuntimeCommandBody;
  switch (cmd.type) {
    case "PtyInput":
      body = ptyInputCommand(agentId, cmd.data, exact);
      break;
    case "PtyResize":
      body = ptyResizeCommand(agentId, cmd.rows, cmd.cols, exact);
      break;
    case "PtyStreamStart":
      body = ptyStreamStartCommand(agentId, cmd.streamId, exact);
      break;
    case "PtyStreamStop":
      body = ptyStreamStopCommand(agentId, cmd.streamId, exact);
      break;
    case "InterruptAgent":
      body = interruptAgentCommand(agentId, witness.executionGeneration);
      break;
  }
  if (body.type !== "InterruptAgent") body = { ...body, ...exact };
  try {
    return await sendAuthorizedBrowserRuntimeCommand(db, {
      ws,
      witness,
      body,
    });
  } catch (err) {
    console.error(`[ws-ui] Failed to forward ${cmd.type} for task ${witness.taskId}:`, err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// ProvideAnswers forwarding (UI WebSocket → runtime, agent-specific)
// ---------------------------------------------------------------------------

async function forwardProvideAnswers(
  db: ReturnType<typeof getDb>,
  ws: WebSocket,
  witness: BrowserRuntimeWitness,
  userId: string,
  requestId: string,
  answers: ProvideAnswerInput[],
): Promise<void> {
  try {
    // The grant commits before the answer is sent, so the coordinator can read
    // a cited document by the time the agent acts on the answer.
    const attachmentInput = {
      userId,
      taskId: witness.taskId,
      markdown: answers
        .filter(
          (answer): answer is Extract<ProvideAnswerInput, { type: "freeText" }> =>
            answer.type === "freeText",
        )
        .map((answer) => answer.text)
        .join("\n"),
    };
    const attachments = await db.transaction(async (tx) => {
      await prepareHumanTextReferencesInTransaction(tx, attachmentInput);
      const attached = await attachHumanTextReferencesInTransaction(tx, attachmentInput);
      // Mention routing commits before dispatch; a failed send does not undo it.
      await admitAndArmTuiAnswerMentions(tx, {
        taskId: witness.taskId,
        agentId: witness.agentId,
        userId,
        text: attachmentInput.markdown,
      });
      return attached;
    });
    await publishHumanTextAttachments(db, attachments);
    routeMentionsAfterCommit(db, witness.taskId, attachmentInput.markdown);
    // Rewrite upload mentions in freeText answers to the absolute paths from
    // AttachUploads. Select-option answers pass through unchanged.
    const beforeDispatch = browserRuntimePolicy.before(
      { db, authority: witness.authority },
      witness,
    );
    const dispatchFence = browserRuntimePolicy.fence({ db, authority: witness.authority }, witness);
    const rewrittenAnswers = await rewriteFreeTextAnswersWithUploads(db, {
      taskId: witness.taskId,
      targetAgentId: witness.agentId,
      answers,
      authority: witness.authority,
      beforeDispatch,
      dispatchFence,
      expectedExecutionGeneration: witness.executionGeneration,
      expectedSpawnIncarnationId: witness.turnIncarnationId,
    });
    const sent = await sendAuthorizedBrowserRuntimeCommand(db, {
      ws,
      witness,
      body: provideAnswersCommand(String(witness.agentId), rewrittenAnswers, {
        expectedExecutionGeneration: witness.executionGeneration,
        expectedSpawnIncarnationId: witness.turnIncarnationId,
      }),
    });
    if (!sent) return;
    sendProvideAnswersAck(ws, { requestId, ok: true });
  } catch (err) {
    if (
      err instanceof BrowserRuntimeAuthorizationError ||
      err instanceof SessionSupersededError ||
      (err instanceof Error && err.name === "SessionSupersededError")
    ) {
      closeRevokedUiSocket(ws);
      return;
    }
    console.error(`[ws-ui] Failed to forward ProvideAnswers for task ${witness.taskId}:`, err);
    sendProvideAnswersAck(ws, {
      requestId,
      ok: false,
      error: publicErrorMessage(err),
    });
  }
}

export const forwardProvideAnswersForTests = forwardProvideAnswers;

function sendProvideAnswersAck(
  ws: WebSocket,
  ack: { requestId: string; ok: boolean; error?: string },
): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: "ProvideAnswersAck", ...ack }));
}

type ProvideAnswerInput =
  | { type: "selectOption"; option: number }
  | { type: "selectOptions"; options: number[] }
  | { type: "freeText"; text: string };

/**
 * Rewrite all freeText upload mentions to absolute runtime-acknowledged paths.
 * Select-option answers are returned unchanged. Exported for unit testing.
 */
export async function rewriteFreeTextAnswersWithUploads(
  db: ReturnType<typeof getDb>,
  opts: {
    taskId: string;
    targetAgentId: number;
    answers: ProvideAnswerInput[];
    authority?: SessionAuthority;
    beforeDispatch?: () => Promise<void>;
    dispatchFence?: (dispatch: () => void) => Promise<void>;
    expectedExecutionGeneration?: number;
    expectedSpawnIncarnationId?: string;
  },
): Promise<ProvideAnswerInput[]> {
  // Aggregate upload IDs across freeText answers for one grouped attach pass.
  const allIds = new Set<string>();
  for (const a of opts.answers) {
    if (a.type !== "freeText") continue;
    for (const id of extractUploadIds(a.text)) allIds.add(id);
  }
  if (allIds.size === 0) return opts.answers;

  const pathByUploadId = await extractAndAttachUploads(db, {
    taskId: opts.taskId,
    targetAgentId: opts.targetAgentId,
    uploadIds: [...allIds],
    authority: opts.authority,
    beforeDispatch: opts.beforeDispatch,
    dispatchFence: opts.dispatchFence,
    expectedExecutionGeneration: opts.expectedExecutionGeneration,
    expectedSpawnIncarnationId: opts.expectedSpawnIncarnationId,
  });

  if (pathByUploadId.size === 0) return opts.answers;

  return opts.answers.map((a) => {
    if (a.type !== "freeText") return a;
    return { type: "freeText", text: rewriteUploadsToFileUrls(a.text, pathByUploadId) };
  });
}

type FeedbackIdentity = Pick<
  Extract<UiWsMessage, { type: "provideFeedback" }>,
  "agentId" | "executionGeneration" | "spawnIncarnationId"
>;
type ResolvableFeedback = FeedbackIdentity & { eventId: string };

/**
 * The survey step a browser message names, when the socket still reaches the
 * task and the row is this agent's `FeedbackRequested` for the same session.
 */
async function loadFeedbackSurvey(
  db: ReturnType<typeof getDb>,
  identity: UiTaskSocketIdentity,
  taskId: string,
  msg: ResolvableFeedback,
): Promise<WireFeedbackRequest | null> {
  const [owner] = await selectBrowserTaskOwner(db, { ...identity, taskId });
  if (!owner) return null;
  const [row] = await db
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.id, msg.eventId),
        eq(events.taskId, taskId),
        eq(events.agentId, Number.parseInt(msg.agentId, 10)),
        eq(events.eventType, "FeedbackRequested"),
      ),
    )
    .limit(1);
  const survey = row?.payload;
  if (
    survey?.type !== "FeedbackRequested" ||
    survey.executionGeneration !== msg.executionGeneration ||
    survey.spawnIncarnationId !== msg.spawnIncarnationId
  )
    return null;
  return survey.request;
}

/**
 * Journal the step as closed, once. Only the write retries; no key is resent.
 * The fanout is commit-owned: a failure after commit follows the shared
 * publication recovery and never reaches the caller.
 */
async function recordFeedbackResolved(
  db: ReturnType<typeof getDb>,
  identity: UiTaskSocketIdentity,
  taskId: string,
  msg: ResolvableFeedback,
): Promise<void> {
  await withDbRetry(() =>
    db.transaction(async (tx) => {
      const [owner] = await selectBrowserTaskOwner(tx, { ...identity, taskId });
      if (!owner) return;
      const { row } = await insertTaskEventRowIfAbsent(tx, {
        taskId,
        agentId: Number.parseInt(msg.agentId, 10),
        eventType: "FeedbackResolved",
        source: "user",
        payload: { type: "FeedbackResolved", agentId: msg.agentId, requestEventId: msg.eventId },
        dedupeKey: `feedback-resolved:${msg.eventId}`,
        publication: "caller",
      });
      if (row) await collectTaskEventPublication(tx, row);
    }),
  );
}

/** Type `option` into the live survey through the guarded runtime command. */
async function dispatchFeedbackKey(
  db: ReturnType<typeof getDb>,
  ws: WebSocket,
  identity: UiTaskSocketIdentity,
  taskId: string,
  msg: FeedbackIdentity,
  option: string,
): Promise<FeedbackOutcome> {
  let outcome: FeedbackOutcome = "retry";
  try {
    await withAuthorizedBrowserAgent(
      db,
      ws,
      identity,
      taskId,
      msg.agentId,
      async (witness) => {
        const context = { db, authority: witness.authority };
        await sendRuntimeCommand(
          witness.runtimeId,
          provideFeedbackCommand(msg.agentId, option, {
            expectedExecutionGeneration: witness.executionGeneration,
            expectedSpawnIncarnationId: witness.turnIncarnationId,
          }),
          undefined,
          witness.authority,
          undefined,
          browserRuntimePolicy.before(context, witness),
          browserRuntimePolicy.fence(context, witness),
          "guarded_feedback_v1",
        );
        outcome = "submitted";
      },
      msg,
    );
  } catch (error) {
    if (error instanceof FeedbackCancelled) outcome = "cancelled";
    else console.warn("[ws-ui] Feedback dispatch failed", error);
  }
  return outcome;
}

function sendFeedbackAck(ws: WebSocket, requestId: string, outcome: FeedbackOutcome): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "ProvideFeedbackAck", requestId, outcome }));
  }
}

/**
 * An answer closes its survey step only once the runtime typed it: a rejected
 * key may mean the screen was momentarily unreadable, not that it was answered.
 */
async function forwardProvideFeedback(
  db: ReturnType<typeof getDb>,
  ws: WebSocket,
  identity: UiTaskSocketIdentity,
  taskId: string,
  msg: Extract<UiWsMessage, { type: "provideFeedback" }>,
): Promise<void> {
  const { eventId } = msg;
  if (eventId === undefined) {
    sendFeedbackAck(
      ws,
      msg.requestId,
      await dispatchFeedbackKey(db, ws, identity, taskId, msg, msg.option),
    );
    return;
  }
  let outcome: FeedbackOutcome = "retry";
  try {
    const survey = await loadFeedbackSurvey(db, identity, taskId, { ...msg, eventId });
    if (!survey?.options.some((option) => option.key === msg.option)) outcome = "cancelled";
    else {
      outcome = await dispatchFeedbackKey(db, ws, identity, taskId, msg, msg.option);
      if (outcome === "submitted")
        await recordFeedbackResolved(db, identity, taskId, { ...msg, eventId });
    }
  } catch (error) {
    console.warn("[ws-ui] Feedback resolution failed", error);
  }
  sendFeedbackAck(ws, msg.requestId, outcome);
}

/**
 * Dismissal is durable before any keystroke. The step's own Dismiss key is
 * then typed best-effort; a step without one gets no input at all.
 */
async function forwardDismissFeedback(
  db: ReturnType<typeof getDb>,
  ws: WebSocket,
  identity: UiTaskSocketIdentity,
  taskId: string,
  msg: Extract<UiWsMessage, { type: "dismissFeedback" }>,
): Promise<void> {
  let survey: WireFeedbackRequest | null;
  try {
    survey = await loadFeedbackSurvey(db, identity, taskId, msg);
    if (survey) await recordFeedbackResolved(db, identity, taskId, msg);
  } catch (error) {
    console.warn("[ws-ui] Feedback dismissal failed", error);
    sendFeedbackAck(ws, msg.requestId, "retry");
    return;
  }
  sendFeedbackAck(ws, msg.requestId, survey ? "submitted" : "cancelled");
  const key = survey && feedbackDismissKey(survey);
  if (key) await dispatchFeedbackKey(db, ws, identity, taskId, msg, key);
}

/**
 * Handle HTTP upgrade for `/ws/ui`. Returns true if the upgrade was consumed.
 */
/** Close the UI WebSocketServer, waiting for it to finish.
 *
 * With `noServer: true`, `uiWss.close()` does not terminate existing clients.
 * Terminate each client first so the `close` callback fires promptly.
 */
export function closeUiWss(): Promise<void> {
  stopUiHeartbeat();
  for (const client of uiWss.clients) {
    client.terminate();
  }
  return new Promise((resolve, reject) => {
    uiWss.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

/**
 * Test hook: attach `uiWss` to an HTTP server without auth or any application
 * routing. Sockets land directly in `uiWss.clients` and stay OPEN, giving
 * close tests a reliably-connected client to terminate.
 */
export function attachUiWssToServerForTests(server: Server): void {
  server.on("upgrade", (req, socket, head) => {
    uiWss.handleUpgrade(req, socket, head, (_ws) => {
      // No-op: socket is in uiWss.clients, no auth, no application wiring.
    });
  });
}

export function tryHandleUiUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  observeSocketWork?: (ws: WebSocket, drain: () => Promise<void>) => void,
): boolean {
  const host = req.headers.host ?? "localhost";
  const url = new URL(req.url ?? "/", `http://${host}`);
  if (url.pathname !== "/ws/ui") {
    return false;
  }
  if (!admitBrowserUpgrade(req, socket)) return true;
  uiWss.handleUpgrade(req, socket, head, (ws) => {
    // Hold inbound frames until `wireUiSocket` registers its message handler.
    // Every exit resumes, so a rejection's close handshake can read the reply.
    ws.pause();
    const wired = wireUiSocket(ws, req, url)
      .catch((err: Error) => {
        console.error("[ws-ui] Unhandled error in wireUiSocket:", err);
        try {
          ws.close(1011, "Internal error");
        } catch {
          /* socket already closed */
        }
      })
      .finally(() => {
        ws.resume();
      });
    observeSocketWork?.(ws, async () => {
      await wired;
      await browserStreamLifecycle.get(ws);
    });
  });
  return true;
}
