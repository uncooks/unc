import type { NotificationCard } from "@/lib/notifications";

export const VIEWED_TASK_INPUT_WINDOW_MS = 120_000;

export interface ViewedTaskPresence {
  now: number;
  lastInputAt: number | null;
  visible: boolean;
  focused: boolean;
}

export function isViewedTaskPresent(presence: ViewedTaskPresence): boolean {
  return (
    presence.visible &&
    presence.focused &&
    presence.lastInputAt !== null &&
    presence.now >= presence.lastInputAt &&
    presence.now - presence.lastInputAt <= VIEWED_TASK_INPUT_WINDOW_MS
  );
}

export function viewedTaskCardFingerprint(
  cards: readonly NotificationCard[],
  taskId: string,
): string {
  const identities = cards
    .filter((card) => card.taskId === taskId)
    .map((card) => JSON.stringify([card.id, card.severity, card.title, card.body, card.url]))
    .sort();
  return identities.length ? JSON.stringify(identities) : "";
}

export interface ViewedTaskAckLedger {
  inFlight: boolean;
  ackedFingerprint: string;
}

export function shouldAckViewedTask(
  ledger: ViewedTaskAckLedger,
  fingerprint: string,
  present: boolean,
): boolean {
  return (
    present && !ledger.inFlight && fingerprint !== "" && fingerprint !== ledger.ackedFingerprint
  );
}

export interface ViewedTaskRegistration {
  taskId: string;
  token: symbol;
}

/** The provider owns registrations and requests across task-page remounts. */
export class ViewedTaskAckController {
  readonly #ledger = new Map<string, ViewedTaskAckLedger>();
  readonly #listeners = new Set<() => void>();
  readonly #readCards: () => readonly NotificationCard[];
  readonly #isPresent: (lastInputAt: number | null) => boolean;
  readonly #ack: (taskId: string) => Promise<void>;
  #registration: ViewedTaskRegistration | null = null;
  #lastInputAt: number | null = null;

  constructor(options: {
    readCards: () => readonly NotificationCard[];
    isPresent: (lastInputAt: number | null) => boolean;
    ack: (taskId: string) => Promise<void>;
  }) {
    this.#readCards = options.readCards;
    this.#isPresent = options.isPresent;
    this.#ack = options.ack;
  }

  getSnapshot = (): string | null => this.#registration?.taskId ?? null;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  register(taskId: string): () => void {
    const token = Symbol(taskId);
    this.#registration = { taskId, token };
    for (const listener of this.#listeners) listener();
    this.evaluate();
    return () => {
      if (this.#registration?.token !== token) return;
      this.#registration = null;
      for (const listener of this.#listeners) listener();
    };
  }

  recordInput(now: number): void {
    this.#lastInputAt = now;
    this.evaluate();
  }

  /** Called for admitted snapshots and input/focus/visibility changes. */
  evaluate = (): void => {
    const taskId = this.#registration?.taskId;
    if (!taskId) return;
    const fingerprint = viewedTaskCardFingerprint(this.#readCards(), taskId);
    let ledger = this.#ledger.get(taskId);
    if (!ledger) {
      ledger = { inFlight: false, ackedFingerprint: "" };
      this.#ledger.set(taskId, ledger);
    }
    if (!shouldAckViewedTask(ledger, fingerprint, this.#isPresent(this.#lastInputAt))) return;
    ledger.inFlight = true;
    const owner = ledger;
    void this.#ack(taskId).then(
      () => {
        owner.ackedFingerprint = fingerprint;
        owner.inFlight = false;
        // Only a changed pending set can require another request. Read the
        // current registration and presence again before dispatching it.
        this.evaluate();
      },
      () => {
        owner.inFlight = false;
        // A failure waits for the next external event; settlement never retries it.
      },
    );
  };
}
