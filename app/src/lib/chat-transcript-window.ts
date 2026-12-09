import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { TASK_EVENT_ID_RE } from "@/lib/entity-urls";
import { firstEventOfDisplayItem, type DisplayItem } from "@/lib/chat-transcript-groups";
import { questionRowKey } from "@/lib/question-submission";

export interface TranscriptWindowItem {
  item: DisplayItem;
  key: string;
  eventId: string;
  effectiveAgentId: number | null;
  prevEffectiveAgentId: number | null;
  previousAt: string | null;
}

/** Absolute presentation metadata keeps sender runs stable across viewport boundaries. */
export function transcriptWindowItems(
  sorted: readonly ChatTranscriptEvent[],
  items: readonly DisplayItem[],
): TranscriptWindowItem[] {
  const priorAgent: (number | null)[] = [];
  let agent: number | null = null;
  for (const event of sorted) {
    if (event.kind === "reset") agent = null;
    priorAgent.push(agent);
    if (event.agentId != null) agent = event.agentId;
  }
  let previousAgent: number | null = null;
  let previousAt: string | null = null;
  return items.map((item) => {
    const event = firstEventOfDisplayItem(item);
    if (!event) throw new Error("Transcript display item must contain an event");
    const ownSender = [
      "user",
      "reset",
      "directed",
      "goal-findings",
      "child-transition",
      "user-act",
    ].includes(event.kind);
    const effectiveAgentId = event.agentId ?? (ownSender ? null : (priorAgent[item.idx] ?? null));
    const metadata = {
      item,
      key: questionRowKey(event),
      eventId: event.id,
      effectiveAgentId,
      prevEffectiveAgentId: previousAgent,
      previousAt,
    };
    const breaksRun = ["user", "reset", "goal-findings", "child-transition", "user-act"].includes(
      event.kind,
    );
    previousAgent = breaksRun ? null : effectiveAgentId;
    previousAt = event.createdAt;
    return metadata;
  });
}

/** Disclosure values and explicit active-row leases live for one transcript scope. */
export class TranscriptRowState {
  private values = new Map<string, Map<string, boolean>>();
  private leases = new Map<string, Set<object>>();
  private listeners = new Set<() => void>();
  private version = 0;

  get(row: string, control: string) {
    return this.values.get(row)?.get(control) ?? false;
  }
  set(row: string, control: string, value: boolean) {
    let controls = this.values.get(row);
    if (!controls) {
      controls = new Map();
      this.values.set(row, controls);
    }
    controls.set(control, value);
  }
  retain(row: string, owner: object) {
    let owners = this.leases.get(row);
    if (!owners) {
      owners = new Set();
      this.leases.set(row, owners);
    }
    owners.add(owner);
    this.emit();
    return () => {
      owners.delete(owner);
      if (owners.size === 0) this.leases.delete(row);
      this.emit();
    };
  }
  retained() {
    return this.leases.keys();
  }
  prune(keys: ReadonlySet<string>) {
    for (const key of this.values.keys()) if (!keys.has(key)) this.values.delete(key);
    for (const key of this.leases.keys()) if (!keys.has(key)) this.leases.delete(key);
  }
  private emit() {
    this.version++;
    for (const listener of this.listeners) listener();
  }
  snapshot = () => this.version;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
}

/**
 * Writes each mounted row's real height into the virtualizer. Row sizes normally come from
 * the per-row ResizeObserver, but a row mounted mid-scroll skips mount-time measurement, and
 * an observer that never reports (a backgrounded or sleeping tab) leaves it at the estimate
 * for good. `resizeItem` diffs against the cached size itself, so an unchanged row is a
 * no-op. `measureElement` would not do: without an observer entry it returns the cached size.
 */
export interface RowSizeRepairTarget<K, E extends RowSizeElement> {
  elementsCache: ReadonlyMap<K, E>;
  indexFromElement: (node: E) => number;
  resizeItem: (index: number, size: number) => void;
  options: { count: number; getItemKey: (index: number) => K };
}

interface RowSizeElement {
  readonly isConnected: boolean;
  getBoundingClientRect: () => { height: number };
}

export function repairRowSizes<K, E extends RowSizeElement>(
  virtual: RowSizeRepairTarget<K, E>,
): void {
  for (const [key, element] of virtual.elementsCache) {
    if (!element.isConnected) continue;
    const index = virtual.indexFromElement(element);
    if (index < 0 || index >= virtual.options.count) continue;
    if (virtual.options.getItemKey(index) !== key) continue;
    const height = Math.round(element.getBoundingClientRect().height);
    if (height > 0) virtual.resizeItem(index, height);
  }
}

/** One activation of a `?message=` focus request on a task page. */
export interface MessageFocusRequest {
  taskId: string;
  eventId: string;
  activation: number;
}

/** The server's answer to `search.messageTarget`, tagged with the request it answers. */
export interface MessageTargetResolution extends MessageFocusRequest {
  attempt: number;
  outcome: "visible" | "absent" | "error";
}

export type MessageFocusStep = "wait" | "missing" | "error" | "unfilter" | "focus";

/** Whether `resolution` answers `request`. A late answer for an earlier hit never does. */
export function resolvesRequest(
  resolution: MessageTargetResolution | null,
  request: MessageFocusRequest,
): resolution is MessageTargetResolution {
  return (
    resolution !== null &&
    resolution.taskId === request.taskId &&
    resolution.eventId === request.eventId &&
    resolution.activation === request.activation
  );
}

/**
 * What a task page does next with a message focus request, re-evaluated every
 * render. The local transcript alone cannot tell "gone" from "not replayed
 * yet", so absence is only ever concluded from the server's answer or from the
 * conversation reset floor; local presence is proof enough of visibility.
 *
 * `filterDecided`: the default agent filter will not change any more, so a
 * target hidden by it can be revealed without the default reapplying on top.
 */
export function messageFocusStep(input: {
  request: MessageFocusRequest;
  resolution: MessageTargetResolution | null;
  floor: string | null;
  filterDecided: boolean;
  inEvents: boolean;
  inFiltered: boolean;
}): MessageFocusStep {
  const { request } = input;
  if (!TASK_EVENT_ID_RE.test(request.eventId)) return "missing";
  if (input.floor != null && request.eventId <= input.floor) return "missing";
  const outcome = resolvesRequest(input.resolution, request) ? input.resolution.outcome : null;
  if (outcome === "absent") return "missing";
  if (outcome === "error" && !input.inEvents) return "error";
  if (outcome === null) return "wait";
  if (!input.filterDecided) return "wait";
  if (!input.inEvents) return "wait";
  if (!input.inFiltered) return "unfilter";
  return "focus";
}
