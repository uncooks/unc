/**
 * Every decision the control plane makes about the state of a task, an agent or
 * a runtime is recorded here, with a stable reason code and the full identity
 * tuple needed to reconstruct it afterwards.
 *
 * The rule this module exists to enforce: a state fact is never discarded
 * without evidence. A lost CAS can leave an agent in `working` after the
 * runtime reports idle. Record the decision with the agent identity even
 * when no state event is written.
 *
 * Records go to the OTel LoggerProvider (so they land in ClickHouse
 * `hyperdx.otel_logs` as queryable `LogAttributes`) and are mirrored to the
 * console for `kubectl logs`. Attribute names use the dotted convention already
 * carried by the `ws.runtime.signal` span, so a log filter and a trace filter
 * accept the same key.
 */
import { SeverityNumber } from "@opentelemetry/api-logs";
import { emitOtelInfoLog, writeStdout } from "@/server/logging/otel-errors";

/** Which durable thing the decision was about. */
export type StateDecisionSubject = "task" | "agent" | "runtime";

/**
 * - `applied`     the transition committed
 * - `obsolete`    the fact can never apply, or is already reflected — safe to drop
 * - `not_applied` we lost a race; the fact is still true and still unrecorded
 * - `conflict`    a compare-and-swap found the owner row changed underneath
 * - `rejected`    an admission rule refused the command outright
 * - `observed`    an expected fact was recorded as evidence; nothing changed
 */
export type StateDecision =
  | "applied"
  | "obsolete"
  | "not_applied"
  | "conflict"
  | "rejected"
  | "observed";

/**
 * Flat scalars only. The OTel attribute bag rejects nested objects, and `null`
 * is not in its accepted union — {@link flattenDetail} coerces both.
 */
export type StateDecisionDetail = Record<string, string | number | boolean | null | undefined>;

export interface StateDecisionInput {
  subject: StateDecisionSubject;
  subjectId: string | number;
  decision: StateDecision;
  /** Stable snake_case code. Grep-able and safe to alert on; never free text. */
  reason: string;
  /** Where the decision was taken, e.g. `signals.agent-state.idle`. */
  site: string;
  taskId?: string | null;
  runtimeId?: string | null;
  agentId?: number | string | null;
  signalId?: string | null;
  signalType?: string | null;
  streamEpoch?: string | null;
  stateSequence?: number | null;
  executionGeneration?: number | null;
  spawnIncarnationId?: string | null;
  turnEpoch?: number | null;
  /** Prior and next value of whatever axis the decision concerns. */
  from?: string | null;
  to?: string | null;
  detail?: StateDecisionDetail;
  /**
   * Single-line suffix of the human-readable line (the stdout mirror and the
   * exported log body), for decisions whose cause lives in `detail` and must
   * stay readable without a log exporter. Not a structured attribute.
   */
  summary?: string;
}

function severityFor(decision: StateDecision): SeverityNumber {
  switch (decision) {
    case "applied":
    case "obsolete":
      return SeverityNumber.DEBUG;
    case "observed":
      return SeverityNumber.INFO;
    case "conflict":
    case "rejected":
      return SeverityNumber.WARN;
    case "not_applied":
      return SeverityNumber.ERROR;
  }
}

/**
 * `emitOtelInfoLog` accepts `Record<string, string | number | boolean>`. Drop
 * absent keys rather than emitting empty strings, so a filter on a key means
 * "this decision carried that field" instead of matching every record.
 */
function flattenDetail(
  target: Record<string, string | number | boolean>,
  prefix: string,
  detail: StateDecisionDetail,
): void {
  for (const [key, value] of Object.entries(detail)) {
    if (value === null || value === undefined) continue;
    target[`${prefix}${key}`] = value;
  }
}

function attributesFor(input: StateDecisionInput): Record<string, string | number | boolean> {
  const attributes: Record<string, string | number | boolean> = {
    decision: input.decision,
    reason: input.reason,
    site: input.site,
    "state.subject": input.subject,
    "state.subject_id": input.subjectId,
  };
  flattenDetail(attributes, "", {
    "task.id": input.taskId,
    "runtime.id": input.runtimeId,
    "agent.id": input.agentId,
    "signal.id": input.signalId,
    "signal.type": input.signalType,
    "stream.epoch": input.streamEpoch,
    "stream.sequence": input.stateSequence,
    "execution.generation": input.executionGeneration,
    "execution.incarnation": input.spawnIncarnationId,
    "turn.epoch": input.turnEpoch,
    "state.from": input.from,
    "state.to": input.to,
  });
  if (input.detail) flattenDetail(attributes, "detail.", input.detail);
  return attributes;
}

/** Human-readable mirror. The structured attributes are the queryable copy. */
function consoleLine(input: StateDecisionInput): string {
  const identity = [
    input.agentId != null ? `agent=${String(input.agentId)}` : undefined,
    input.taskId ? `task=${input.taskId}` : undefined,
    input.runtimeId ? `runtime=${input.runtimeId}` : undefined,
    input.signalType ? `signal=${input.signalType}` : undefined,
    input.stateSequence != null ? `seq=${String(input.stateSequence)}` : undefined,
    input.from || input.to ? `${input.from ?? "?"}→${input.to ?? "?"}` : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(" ");
  const summary = input.summary ? ` ${input.summary}` : "";
  return `[state] ${input.site} ${input.decision}:${input.reason}${identity ? ` ${identity}` : ""}${summary}`;
}

/**
 * Record one state decision. Never throws — a broken telemetry pipeline must not
 * be able to change control flow in the paths this instruments.
 */
export function logStateDecision(input: StateDecisionInput): void {
  const line = consoleLine(input);
  emitOtelInfoLog(severityFor(input.decision), line, attributesFor(input), "state.decision");
  // The OTel record above is the exported row; the stdout copy goes below the
  // console capture so it is not exported a second time.
  switch (input.decision) {
    case "not_applied":
      writeStdout("error", line);
      break;
    case "conflict":
    case "rejected":
      writeStdout("warn", line);
      break;
    case "applied":
    case "obsolete":
      writeStdout("debug", line);
      break;
    case "observed":
      writeStdout("info", line);
      break;
  }
}
