import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import type { NotificationCard, NotificationList, NotificationSnapshot } from "@/lib/notifications";

export interface NotificationAccountCards {
  issuedAt: Date;
  cards: readonly NotificationCard[];
  loaded: true;
}
export type NotificationCardsState = ReadonlyMap<string, NotificationAccountCards>;

/** Both socket frames and HTTP seeds pass through the same account watermark. */
export function applyNotificationSnapshot(
  state: NotificationCardsState,
  snapshot: NotificationSnapshot,
): NotificationCardsState {
  const previous = state.get(snapshot.accountId);
  if (previous && snapshot.issuedAt.getTime() <= previous.issuedAt.getTime()) return state;
  const next = new Map(state);
  next.set(snapshot.accountId, {
    issuedAt: snapshot.issuedAt,
    cards: snapshot.cards,
    loaded: true,
  });
  return next;
}
export function mergeNotificationCards(state: NotificationCardsState): NotificationCard[] {
  return [...state.values()]
    .flatMap((account) => account.cards)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
}
export function pruneNotificationAccounts(
  state: NotificationCardsState,
  accountIds: readonly string[],
): NotificationCardsState {
  const allowed = new Set(accountIds);
  if ([...state.keys()].every((id) => allowed.has(id))) return state;
  return new Map([...state].filter(([id]) => allowed.has(id)));
}

export interface ManagedOsNotification {
  tag: string;
  data: JsonValue;
  close(): void;
}
export interface NotificationRegistration {
  getNotifications(): Promise<ManagedOsNotification[]>;
}
const identitySchema = z.object({ notificationId: z.string(), accountId: z.string() });

/** Missing account snapshots carry no evidence that a delivered push has ended. */
export async function closeEndedOsNotifications(
  registration: NotificationRegistration,
  readState: () => NotificationCardsState,
): Promise<void> {
  const notifications = await registration.getNotifications();
  const state = readState();
  for (const notification of notifications) {
    if (!notification.tag.startsWith("unc:")) continue;
    const identity = identitySchema.safeParse(notification.data);
    if (!identity.success) continue;
    const account = state.get(identity.data.accountId);
    if (!account?.loaded) continue;
    if (!account.cards.some((card) => card.id === identity.data.notificationId))
      notification.close();
  }
}

/** Keep all other query parameters and the fragment when a push URL is consumed. */
export function consumeNotificationAckUrl(
  href: string,
): { notificationId: string; href: string } | null {
  const url = new URL(href);
  const notificationId = url.searchParams.get("unc_ack");
  if (!notificationId) return null;
  url.searchParams.delete("unc_ack");
  return { notificationId, href: `${url.pathname}${url.search}${url.hash}` };
}

export class NotificationCardsStore {
  #state: NotificationCardsState = new Map();
  readonly #listeners = new Set<() => void>();
  readonly #retired = new Map<string, NotificationAccountCards>();
  #membershipStamp = Number.NEGATIVE_INFINITY;
  #membershipAccounts: Set<string> | null = null;
  getSnapshot = (): NotificationCardsState => this.#state;
  getRetractionSnapshot = (): NotificationCardsState => new Map([...this.#retired, ...this.#state]);
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
  apply = (snapshot: NotificationSnapshot): void => {
    if (this.#retired.has(snapshot.accountId) && !this.#membershipAccounts?.has(snapshot.accountId))
      return;
    if (
      this.#membershipAccounts &&
      !this.#membershipAccounts.has(snapshot.accountId) &&
      snapshot.issuedAt.getTime() <= this.#membershipStamp
    )
      return;
    const next = applyNotificationSnapshot(this.#state, snapshot);
    if (next === this.#state) return;
    this.#retired.delete(snapshot.accountId);
    this.#state = next;
    for (const listener of this.#listeners) listener();
  };
  applyList(list: NotificationList): void {
    const stamp = list.issuedAt.getTime();
    const newerMembership = stamp > this.#membershipStamp;
    if (newerMembership) {
      this.#membershipStamp = stamp;
      this.#membershipAccounts = new Set(list.accountIds);
    }
    for (const snapshot of list.accounts) this.apply(snapshot);
    if (!newerMembership) return;
    // A later, admitted WS frame can introduce a membership after this list read.
    const retained = [...this.#state]
      .filter(([, account]) => account.issuedAt.getTime() >= stamp)
      .map(([id]) => id);
    const next = pruneNotificationAccounts(this.#state, [...list.accountIds, ...retained]);
    if (next === this.#state) return;
    for (const [id, account] of this.#state) {
      if (!next.has(id))
        this.#retired.set(id, { ...account, cards: [], issuedAt: new Date(stamp) });
    }
    this.#state = next;
    for (const listener of this.#listeners) listener();
  }
}
