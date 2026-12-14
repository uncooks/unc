import { describe, expect, it, vi } from "vitest";
import {
  type NotificationCard,
  type NotificationList,
  type NotificationSnapshot,
} from "@/lib/notifications";
import {
  applyNotificationSnapshot,
  closeEndedOsNotifications,
  consumeNotificationAckUrl,
  mergeNotificationCards,
  NotificationCardsStore,
} from "@/lib/notification-card-store";
import { type JsonValue } from "@/lib/json-value";
import { notificationBadge, notificationCardText } from "@/lib/notification-display";
import { parseUserSignalFrameJson, userSignalSchema, type UserSignal } from "@/lib/user-event-wire";

describe("notification-card-store", () => {
  function card(id: string, at = 1): NotificationCard {
    return {
      id,
      taskId: `task-${id}`,
      accountSlug: "acme",
      taskNumber: 1,
      taskTitle: "Fix auth",
      title: "Question",
      body: "Choose",
      url: "/task",
      category: "question",
      severity: "amber",
      createdAt: new Date(at),
    };
  }
  function os(id: string, accountId: string, tag = "unc:task:amber") {
    return { tag, data: { notificationId: id, accountId }, close: vi.fn() };
  }

  describe("notification snapshot reducer", () => {
    it("drops older/equal snapshots and replaces only their own account", () => {
      const initial = applyNotificationSnapshot(new Map(), {
        accountId: "a",
        issuedAt: new Date(2),
        cards: [card("a")],
      });
      expect(
        applyNotificationSnapshot(initial, { accountId: "a", issuedAt: new Date(1), cards: [] }),
      ).toBe(initial);
      expect(
        applyNotificationSnapshot(initial, { accountId: "a", issuedAt: new Date(2), cards: [] }),
      ).toBe(initial);
      const other = applyNotificationSnapshot(initial, {
        accountId: "b",
        issuedAt: new Date(3),
        cards: [card("b", 0)],
      });
      expect(mergeNotificationCards(other).map((c) => c.id)).toEqual(["b", "a"]);
      expect(other.get("a")?.loaded).toBe(true);
    });
    it("cannot restore a card from a list response delayed past a newer empty WS frame", () => {
      const store = new NotificationCardsStore();
      store.apply({ accountId: "a", issuedAt: new Date(2), cards: [] });
      store.applyList({
        issuedAt: new Date(1),
        accounts: [{ accountId: "a", issuedAt: new Date(1), cards: [card("old")] }],
        accountIds: ["a"],
      });
      expect(mergeNotificationCards(store.getSnapshot())).toEqual([]);
    });
    it("prunes lost memberships and rejects an old account frame after removal", () => {
      const store = new NotificationCardsStore();
      store.apply({ accountId: "a", issuedAt: new Date(1), cards: [card("a")] });
      store.applyList({
        issuedAt: new Date(3),
        accounts: [{ accountId: "b", issuedAt: new Date(3), cards: [] }],
        accountIds: ["b"],
      });
      expect(store.getSnapshot().has("a")).toBe(false);
      store.apply({ accountId: "a", issuedAt: new Date(2), cards: [card("a")] });
      expect(store.getSnapshot().has("a")).toBe(false);
      expect(store.getRetractionSnapshot().get("a")?.cards).toEqual([]);
    });
  });

  describe("managed OS-notification retraction", () => {
    it("closes nothing before any authoritative snapshot", async () => {
      const notice = os("card", "a");
      await closeEndedOsNotifications(
        { getNotifications: () => Promise.resolve([notice]) },
        () => new Map(),
      );
      expect(notice.close).not.toHaveBeenCalled();
    });
    it("closes absent cards only in loaded accounts, leaving present, unmanaged and legacy pushes", async () => {
      const ended = os("ended", "a");
      const pending = os("pending", "a");
      const other = os("b", "b");
      const unmanaged = os("ended", "a", "other:tag");
      const legacy = { tag: "unc:task:amber", data: { notificationId: "ended" }, close: vi.fn() };
      const state = applyNotificationSnapshot(new Map(), {
        accountId: "a",
        issuedAt: new Date(1),
        cards: [card("pending")],
      });
      await closeEndedOsNotifications(
        { getNotifications: () => Promise.resolve([ended, pending, other, unmanaged, legacy]) },
        () => state,
      );
      expect(ended.close).toHaveBeenCalledOnce();
      for (const notice of [pending, other, unmanaged, legacy])
        expect(notice.close).not.toHaveBeenCalled();
    });
    it("reads the current snapshot after async browser enumeration", async () => {
      const store = new NotificationCardsStore();
      const notice = os("card", "a");
      const registration = {
        getNotifications: () => {
          store.apply({ accountId: "a", issuedAt: new Date(2), cards: [card("card")] });
          return Promise.resolve([notice]);
        },
      };
      store.apply({ accountId: "a", issuedAt: new Date(1), cards: [] });
      await closeEndedOsNotifications(registration, store.getSnapshot);
      expect(notice.close).not.toHaveBeenCalled();
    });
  });

  it("consumes only unc_ack from an absolute URL", () => {
    expect(
      consumeNotificationAckUrl(
        "https://unc.example/task?view=result&unc_ack=card&filter=a&filter=b#findings",
      ),
    ).toEqual({ notificationId: "card", href: "/task?view=result&filter=a&filter=b#findings" });
    expect(consumeNotificationAckUrl("https://unc.example/task?view=result")).toBeNull();
  });
});

describe("notification-card-store-races", () => {
  function card(id: string, at = 1): NotificationCard {
    return {
      id,
      taskId: `task-${id}`,
      accountSlug: "acme",
      taskNumber: 1,
      taskTitle: "Task",
      title: "Question",
      body: "Choose",
      url: "/task",
      category: "question",
      severity: "amber",
      createdAt: new Date(at),
    };
  }
  function snapshot(
    accountId: string,
    issuedAt: number,
    cards: NotificationCard[],
  ): NotificationSnapshot {
    return { accountId, issuedAt: new Date(issuedAt), cards };
  }
  function os(id: string, accountId: string) {
    return { tag: `unc:task-${id}:amber`, data: { notificationId: id, accountId }, close: vi.fn() };
  }

  describe("notification-store ordering and membership races", () => {
    it("a delayed multi-account list preserves a newer ack and a membership first seen on WS", async () => {
      const store = new NotificationCardsStore();
      let deliver!: (list: NotificationList) => void;
      const list = new Promise<NotificationList>((resolve) => {
        deliver = resolve;
      });
      const apply = list.then((response) => {
        store.applyList(response);
      });
      store.apply(snapshot("a", 4, []));
      store.apply(snapshot("new-membership", 3, [card("new")]));
      deliver({
        issuedAt: new Date(1),
        accounts: [snapshot("a", 1, [card("acked")]), snapshot("b", 2, [card("b")])],
        accountIds: ["a", "b"],
      });
      await apply;
      expect(mergeNotificationCards(store.getSnapshot()).map((row) => row.id)).toEqual([
        "b",
        "new",
      ]);
      expect(store.getSnapshot().get("a")?.cards).toEqual([]);
      expect(store.getSnapshot().has("new-membership")).toBe(true);
    });

    it("a delayed empty-membership list preserves a membership first seen on WS", async () => {
      const store = new NotificationCardsStore();
      let deliver!: (list: NotificationList) => void;
      const list = new Promise<NotificationList>((resolve) => {
        deliver = resolve;
      });
      const apply = list.then((response) => {
        store.applyList(response);
      });
      store.apply(snapshot("new-membership", 3, [card("new")]));
      deliver({ issuedAt: new Date(1), accounts: [], accountIds: [] });
      await apply;
      expect(mergeNotificationCards(store.getSnapshot()).map((row) => row.id)).toEqual(["new"]);
      const pending = os("new", "new-membership");
      await closeEndedOsNotifications(
        { getNotifications: () => Promise.resolve([pending]) },
        store.getRetractionSnapshot,
      );
      expect(pending.close).not.toHaveBeenCalled();
    });

    it.each([
      { listIssuedAt: 1, retires: false },
      { listIssuedAt: 2, retires: false },
      { listIssuedAt: 3, retires: true },
    ])(
      "empty list at $listIssuedAt retires a WS membership at 2 only when newer",
      async ({ listIssuedAt, retires }) => {
        const store = new NotificationCardsStore();
        store.apply(snapshot("a", 2, [card("a")]));
        store.applyList({ issuedAt: new Date(listIssuedAt), accounts: [], accountIds: [] });
        expect(mergeNotificationCards(store.getSnapshot()).map((row) => row.id)).toEqual(
          retires ? [] : ["a"],
        );
        expect(store.getSnapshot().has("a")).toBe(!retires);
        if (retires) {
          const retired = store.getRetractionSnapshot().get("a");
          expect(retired?.cards).toEqual([]);
          expect(retired?.issuedAt.getTime()).toBe(listIssuedAt);
          store.apply(snapshot("a", 2, [card("stale")]));
          expect(store.getSnapshot().has("a")).toBe(false);
        }
        const notice = os("a", "a");
        await closeEndedOsNotifications(
          { getNotifications: () => Promise.resolve([notice]) },
          store.getRetractionSnapshot,
        );
        expect(notice.close).toHaveBeenCalledTimes(retires ? 1 : 0);
      },
    );

    it("listeners run only for accepted changes and can unsubscribe without stopping state updates", () => {
      const store = new NotificationCardsStore();
      const listener = vi.fn();
      const unsubscribe = store.subscribe(listener);
      store.apply(snapshot("a", 5, [card("a")]));
      const current = store.getSnapshot();
      store.apply(snapshot("a", 5, []));
      store.apply(snapshot("a", 4, []));
      expect(store.getSnapshot()).toBe(current);
      expect(listener).toHaveBeenCalledOnce();
      unsubscribe();
      store.apply(snapshot("a", 6, []));
      expect(listener).toHaveBeenCalledOnce();
      expect(store.getSnapshot().get("a")?.cards).toEqual([]);
    });

    it("ties are ordered by card id without changing the account's array", () => {
      const source = [card("z", 2), card("b", 1), card("a", 1)];
      const state = applyNotificationSnapshot(new Map(), snapshot("a", 1, source));
      expect(mergeNotificationCards(state).map((row) => row.id)).toEqual(["a", "b", "z"]);
      expect(source.map((row) => row.id)).toEqual(["z", "b", "a"]);
    });

    it("retired membership retracts its pushes and a newer list can re-admit the account", async () => {
      const store = new NotificationCardsStore();
      store.applyList({
        issuedAt: new Date(1),
        accounts: [snapshot("a", 1, [card("a")]), snapshot("b", 1, [card("b")])],
        accountIds: ["a", "b"],
      });
      store.applyList({
        issuedAt: new Date(3),
        accounts: [snapshot("b", 3, [card("b")])],
        accountIds: ["b"],
      });
      const removed = os("a", "a");
      const retained = os("b", "b");
      await closeEndedOsNotifications(
        { getNotifications: () => Promise.resolve([removed, retained]) },
        store.getRetractionSnapshot,
      );
      expect(removed.close).toHaveBeenCalledOnce();
      expect(retained.close).not.toHaveBeenCalled();
      store.applyList({
        issuedAt: new Date(4),
        accounts: [snapshot("a", 4, [card("rejoined")]), snapshot("b", 4, [card("b")])],
        accountIds: ["a", "b"],
      });
      store.apply(snapshot("a", 2, [card("old-membership")]));
      expect(
        store
          .getSnapshot()
          .get("a")
          ?.cards.map((row) => row.id),
      ).toEqual(["rejoined"]);
      expect(
        store
          .getRetractionSnapshot()
          .get("a")
          ?.cards.map((row) => row.id),
      ).toEqual(["rejoined"]);
    });
  });

  describe("OS retraction gaps", () => {
    it("an empty A frame leaves B's pending push alone when both accounts are loaded", async () => {
      const store = new NotificationCardsStore();
      store.apply(snapshot("a", 1, [card("a")]));
      store.apply(snapshot("b", 1, [card("b")]));
      store.apply(snapshot("a", 2, []));
      const ended = os("a", "a");
      const pending = os("b", "b");
      await closeEndedOsNotifications(
        { getNotifications: () => Promise.resolve([ended, pending]) },
        store.getSnapshot,
      );
      expect(ended.close).toHaveBeenCalledOnce();
      expect(pending.close).not.toHaveBeenCalled();
    });

    it("an ack received while OS enumeration waits closes the ended push", async () => {
      const store = new NotificationCardsStore();
      store.apply(snapshot("a", 1, [card("a")]));
      const notice = os("a", "a");
      let enumerate!: (notices: [typeof notice]) => void;
      const enumeration = new Promise<[typeof notice]>((resolve) => {
        enumerate = resolve;
      });
      const closing = closeEndedOsNotifications(
        { getNotifications: () => enumeration },
        store.getSnapshot,
      );
      store.apply(snapshot("a", 2, []));
      enumerate([notice]);
      await closing;
      expect(notice.close).toHaveBeenCalledOnce();
    });

    const malformedIdentities: JsonValue[] = [
      null,
      [],
      {},
      { notificationId: 7, accountId: "a" },
      { notificationId: "ended", accountId: 7 },
      { accountId: "a" },
    ];
    it.each(malformedIdentities.map((data) => ({ data })))(
      "ignores malformed managed push identity $data",
      async ({ data }) => {
        const store = new NotificationCardsStore();
        store.apply(snapshot("a", 1, []));
        const notice = { tag: "unc:task:amber", data, close: vi.fn() };
        await closeEndedOsNotifications(
          { getNotifications: () => Promise.resolve([notice]) },
          store.getSnapshot,
        );
        expect(notice.close).not.toHaveBeenCalled();
      },
    );
  });

  describe("notification ack URL edge cases", () => {
    it("empty unc_ack produces no acknowledgement", () => {
      expect(
        consumeNotificationAckUrl("https://unc.example/task?view=result&unc_ack=#findings"),
      ).toBeNull();
    });
    it("decodes the opaque id and removes repeated ack params, preserving the task path, other repeated params and fragment", () => {
      expect(
        consumeNotificationAckUrl(
          "https://unc.example/acme/proj/task%20name?unc_ack=old%2Bid&view=result&unc_ack=duplicate&filter=a%2Fb&filter=b#finding%20one",
        ),
      ).toEqual({
        notificationId: "old+id",
        href: "/acme/proj/task%20name?view=result&filter=a%2Fb&filter=b#finding%20one",
      });
    });
  });
});

describe("notification-display", () => {
  function card(changes: Partial<NotificationCard> = {}): NotificationCard {
    return {
      id: "card-a",
      taskId: "task-a",
      accountSlug: "acme",
      taskNumber: 42,
      taskTitle: "Choose pricing",
      title: "Plan ready for approval",
      body: "Choose pricing",
      url: "/acme/proj/42",
      category: "planApproval",
      severity: "amber",
      createdAt: new Date(1),
      ...changes,
    };
  }

  describe("notificationCardText", () => {
    it("drops a body that only repeats the task title", () => {
      expect(notificationCardText(card())).toEqual({
        eyebrow: "Plan ready for approval",
        taskTitle: "Choose pricing",
        body: null,
      });
    });

    it("keeps the reason after a task-title prefix", () => {
      const text = notificationCardText(
        card({ title: "Plan needs a decision", body: "Choose pricing: validator flagged scope" }),
      );
      expect(text.eyebrow).toBe("Plan needs a decision");
      expect(text.body).toBe("validator flagged scope");
    });

    it("keeps a body that only shares leading words with the title", () => {
      expect(notificationCardText(card({ body: "Choose pricingly" })).body).toBe(
        "Choose pricingly",
      );
    });

    it("compares a markdown task title as raw source and as rendered text", () => {
      const raw = card({ taskTitle: "**Deploy cache**", body: "**Deploy cache**: missing key" });
      expect(notificationCardText(raw)).toMatchObject({
        taskTitle: "Deploy cache",
        body: "missing key",
      });
      const rendered = card({ taskTitle: "**Deploy cache**", body: "Deploy cache" });
      expect(notificationCardText(rendered).body).toBeNull();
    });

    it("keeps the reason after a task title longer than the default strip cap", () => {
      const long = "a".repeat(150);
      const text = notificationCardText(
        card({ taskTitle: long, body: `${long}: validator unavailable` }),
      );
      expect(text.taskTitle).toBe(long);
      expect(text.body).toBe("validator unavailable");
    });

    it("falls back to the category label when the card title is the task title", () => {
      const text = notificationCardText(
        card({ category: "goalMilestone", title: "Choose pricing", body: "40% - tiers drafted" }),
      );
      expect(text.eyebrow).toBe("Goal progress");
      expect(text.body).toBe("40% - tiers drafted");
    });

    it("judges an empty-line placeholder on the whole body, before the title is removed", () => {
      const mixed = card({ taskTitle: "Update docs", body: "Update docs: <br />" });
      expect(notificationCardText(mixed).body).toBe("<br />");
      const placeholder = card({ body: "* <br />\n\nWhich tier first?" });
      expect(notificationCardText(placeholder).body).toBe("Which tier first?");
    });

    it("strips markdown from a question body", () => {
      const text = notificationCardText(
        card({ category: "question", title: "Question", body: "Which **tier** `first`?" }),
      );
      expect(text).toMatchObject({ eyebrow: "Question", body: "Which tier first?" });
    });
  });

  describe("notificationBadge", () => {
    it("is null without cards", () => {
      expect(notificationBadge([])).toBeNull();
    });

    it("counts cards and takes the highest severity, red over amber over green", () => {
      expect(notificationBadge([{ severity: "green" }])).toEqual({ count: 1, severity: "green" });
      expect(notificationBadge([{ severity: "green" }, { severity: "amber" }])).toEqual({
        count: 2,
        severity: "amber",
      });
      expect(
        notificationBadge([{ severity: "amber" }, { severity: "red" }, { severity: "green" }]),
      ).toEqual({ count: 3, severity: "red" });
    });
  });
});

describe("user-event-wire-notifications", () => {
  const frame = {
    type: "notificationsChanged",
    accountId: "account-a",
    issuedAt: new Date("2026-10-06T11:00:00Z"),
    cards: [
      {
        id: "notice-a",
        taskId: "task-a",
        accountSlug: "acme",
        taskNumber: 12,
        taskTitle: "Repair deploy",
        category: "taskErrored",
        severity: "red",
        title: "Task errored",
        body: "Repair deploy",
        url: "/account/project/12",
        createdAt: new Date("2026-10-06T10:55:00Z"),
      },
    ],
  } satisfies UserSignal;

  describe("notificationsChanged JSON wire", () => {
    it("restores both timestamps and the full card DTO after plain JSON transport", () => {
      const parsed = parseUserSignalFrameJson(JSON.stringify(frame));
      expect(parsed.kind).toBe("signal");
      if (parsed.kind !== "signal" || parsed.signal.type !== "notificationsChanged")
        throw new Error("notification signal missing");
      expect(parsed.signal).toEqual(frame);
      expect(parsed.signal.issuedAt).toBeInstanceOf(Date);
      expect(parsed.signal.cards[0]?.createdAt).toBeInstanceOf(Date);
    });
    it("accepts an empty account snapshot to clear cards", () => {
      expect(userSignalSchema.parse(JSON.parse(JSON.stringify({ ...frame, cards: [] })))).toEqual({
        ...frame,
        cards: [],
      });
    });
    it.each([
      { ...frame, issuedAt: "invalid" },
      { ...frame, unexpected: true },
      { ...frame, cards: [{ ...frame.cards[0], createdAt: "invalid" }] },
      { ...frame, cards: [{ ...frame.cards[0], severity: "blue" }] },
      { ...frame, cards: [{ ...frame.cards[0], category: "unknown" }] },
      { ...frame, cards: [{ ...frame.cards[0], taskNumber: 1.5 }] },
      { ...frame, cards: [{ ...frame.cards[0], pushClaimToken: "secret" }] },
    ])("drops malformed or queue-internal data %#", (bad) => {
      expect(userSignalSchema.safeParse(JSON.parse(JSON.stringify(bad))).success).toBe(false);
    });
  });
});
