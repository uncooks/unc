import { describe, expect, it, vi } from "vitest";
import {
  EMPTY_FOLDS,
  createFoldStore,
  foldStorageKey,
  parseFolds,
  readFold,
} from "@/lib/sidebar-folds";
import { planRowMark, resultRowMark } from "@/lib/sidebar-target-mark";
import { type ResultTaskAttemptView } from "@/server/engine/results/task-view";
import {
  ROLE_AVATAR_BACKGROUNDS,
  ROLE_AVATAR_VARIANT_COUNT,
  buildAgentAvatarMap,
  transcriptAgentRoster,
  roleAvatarBackground,
  roleAvatarInk,
  roleAvatarSeed,
  stepAvatarVariant,
} from "@/lib/role-avatar";
import { middleEllipsis } from "@/lib/middle-ellipsis";

describe("sidebar-folds", () => {
  function memoryStorage(initial: Record<string, string> = {}) {
    const data = new Map(Object.entries(initial));
    return {
      data,
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
    };
  }

  describe("parseFolds", () => {
    it("reads a saved object", () => {
      expect(parseFolds('{"project:a":false,"done:tasks:a":true}')).toEqual({
        "project:a": false,
        "done:tasks:a": true,
      });
    });

    it("treats missing, malformed and non-object entries as no saved folds", () => {
      expect(parseFolds(null)).toBe(EMPTY_FOLDS);
      expect(parseFolds("{oops")).toBe(EMPTY_FOLDS);
      expect(parseFolds("[true]")).toBe(EMPTY_FOLDS);
      expect(parseFolds("null")).toBe(EMPTY_FOLDS);
      expect(parseFolds('{"project:a":1}')).toBe(EMPTY_FOLDS);
    });
  });

  describe("readFold", () => {
    it("falls back to the fold's default for an absent key", () => {
      expect(readFold({ "project:a": false }, "project:a", true)).toBe(false);
      expect(readFold({}, "project:a", true)).toBe(true);
      expect(readFold({}, "done:tasks:a", false)).toBe(false);
    });
  });

  describe("createFoldStore", () => {
    const key = foldStorageKey("u1");

    it("restores what an earlier store wrote under the same viewer key", () => {
      const storage = memoryStorage();
      createFoldStore(storage, key).set("project:a", false);
      expect(createFoldStore(storage, key).getSnapshot()).toEqual({ "project:a": false });
      expect(createFoldStore(storage, foldStorageKey("u2")).getSnapshot()).toBe(EMPTY_FOLDS);
    });

    it("notifies subscribers on a change and skips a write that changes nothing", () => {
      const storage = memoryStorage();
      const setItem = vi.spyOn(storage, "setItem");
      const store = createFoldStore(storage, key);
      const listener = vi.fn();
      const unsubscribe = store.subscribe(listener);
      store.set("project:a", false);
      store.set("project:a", false);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(setItem).toHaveBeenCalledTimes(1);
      unsubscribe();
      store.set("project:a", true);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("picks up another tab's write on reload", () => {
      const storage = memoryStorage();
      const store = createFoldStore(storage, key);
      const listener = vi.fn();
      store.subscribe(listener);
      storage.setItem(key, '{"goal-done:g":true}');
      store.reload();
      expect(store.getSnapshot()).toEqual({ "goal-done:g": true });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("keeps working in memory when storage throws", () => {
      const store = createFoldStore(
        {
          getItem: () => {
            throw new Error("SecurityError");
          },
          setItem: () => {
            throw new Error("QuotaExceededError");
          },
        },
        key,
      );
      expect(store.getSnapshot()).toBe(EMPTY_FOLDS);
      store.set("project:a", false);
      expect(store.getSnapshot()).toEqual({ "project:a": false });
    });
  });
});

describe("sidebar-target-mark", () => {
  function attempt(
    state: ResultTaskAttemptView["state"],
    validation: ResultTaskAttemptView["validation"]["status"] = "not_required",
  ): ResultTaskAttemptView {
    return {
      id: "attempt-id",
      ref: "unc://proj/result/1-1",
      number: 1,
      state,
      documentApplicationPending: false,
      summary: "Result summary",
      submittedAt: new Date(),
      slackCardWarnings: [],
      items: [],
      validation: {
        id: null,
        roundId: null,
        ref: null,
        required: true,
        status: validation,
        reason: null,
        cancelledByMember: false,
      },
      publication: {
        attemptId: "attempt-id",
        state: "not_applicable",
        retryable: false,
        failure: null,
        designation: null,
      },
      reviews: [],
    };
  }

  describe("Result row mark", () => {
    const mark = (value: ResultTaskAttemptView | null, decisions = 0, reviewExpected = true) =>
      resultRowMark({ attempt: value, decisions, reviewExpected });

    it("stands before submission only when a review is coming", () => {
      expect(mark(null)).toEqual({ mark: "gray", label: "Not submitted yet" });
      expect(mark(null, 0, false)).toBeNull();
    });

    it("draws each standing in the task dot's vocabulary", () => {
      expect(mark(attempt("submitted", "pending"))?.mark).toBe("gray-pulse");
      expect(mark(attempt("submitted", "running"))?.mark).toBe("green-pulse");
      expect(mark(attempt("submitted", "failed"))?.mark).toBe("red");
      expect(mark(attempt("submitted", "unavailable"))?.mark).toBe("red");
      const memberCancelled = attempt("submitted", "unavailable");
      memberCancelled.validation.cancelledByMember = true;
      expect(mark(memberCancelled)).toEqual({ mark: "amber", label: "Ready for review" });
      expect(mark(attempt("submitted", "passed"))).toEqual({
        mark: "amber",
        label: "Ready for review",
      });
      expect(mark(attempt("accepted", "passed"))).toEqual({
        mark: "green-pale",
        label: "Accepted",
      });
      expect(mark(attempt("changes_requested"))?.mark).toBe("gray");
      expect(mark(attempt("invalidated"))).toEqual({ mark: "none", label: "Retired" });
    });

    it("pings while findings wait on a decision, and a settled attempt does not", () => {
      expect(mark(attempt("submitted", "passed"), 2)).toEqual({
        mark: "amber-ping",
        label: "2 findings to decide",
      });
      expect(mark(attempt("accepted", "passed"), 2)?.mark).toBe("green-pale");
    });

    it("pulses gray while an accepted admission applies its changes", () => {
      const applying = { ...attempt("submitted", "passed"), documentApplicationPending: true };
      expect(mark(applying, 2)).toEqual({ mark: "gray-pulse", label: "Applying changes" });
      expect(mark({ ...applying, state: "accepted" })).toEqual({
        mark: "gray-pulse",
        label: "Applying changes",
      });
    });
  });

  describe("Plan row mark", () => {
    const mark = (over: Partial<Parameters<typeof planRowMark>[0]> = {}) =>
      planRowMark({
        approvalStatus: "pending",
        decisions: 0,
        running: false,
        queued: false,
        awaitingApproval: false,
        ...over,
      });

    it("follows the task dot's plan marks", () => {
      expect(mark({ approvalStatus: "approved" }).mark).toBe("green-pale");
      expect(mark({ approvalStatus: "rejected" }).mark).toBe("gray");
      expect(mark({ decisions: 1 })).toEqual({ mark: "amber-ping", label: "1 finding to decide" });
      expect(mark({ running: true }).mark).toBe("amber-pulse");
      expect(mark({ queued: true }).mark).toBe("gray-pulse");
      expect(mark({ awaitingApproval: true }).mark).toBe("amber-ping");
      expect(mark()).toEqual({ mark: "gray", label: "Draft" });
    });
  });
});

describe("role-avatar", () => {
  describe("roleAvatarSeed", () => {
    it("joins the immutable role id to the variant", () => {
      expect(roleAvatarSeed("a1b2", 0)).toBe("a1b2:0");
      expect(roleAvatarSeed("a1b2", 7)).toBe("a1b2:7");
    });

    it("distinguishes variants of the same role", () => {
      expect(roleAvatarSeed("a1b2", 0)).not.toBe(roleAvatarSeed("a1b2", 1));
    });
  });

  describe("stepAvatarVariant", () => {
    it("wraps at both ends of the ring", () => {
      expect(stepAvatarVariant(0, -1)).toBe(ROLE_AVATAR_VARIANT_COUNT - 1);
      expect(stepAvatarVariant(ROLE_AVATAR_VARIANT_COUNT - 1, 1)).toBe(0);
    });

    it("is reversible from every position", () => {
      for (const start of [0, 1, 42, 500, ROLE_AVATAR_VARIANT_COUNT - 1]) {
        expect(stepAvatarVariant(stepAvatarVariant(start, 1), -1)).toBe(start);
        expect(stepAvatarVariant(stepAvatarVariant(start, -1), 1)).toBe(start);
      }
    });
  });

  describe("roleAvatarBackground", () => {
    it("is stable for a given seed", () => {
      expect(roleAvatarBackground("a1b2:0")).toBe(roleAvatarBackground("a1b2:0"));
    });

    it("always returns a palette entry in #rrggbb form", () => {
      for (const seed of ["a:0", "b:1", "c:2", "d:3", "e:999"]) {
        const color = roleAvatarBackground(seed);
        expect(color).toMatch(/^#[0-9a-f]{6}$/);
        expect(ROLE_AVATAR_BACKGROUNDS).toContain(color);
      }
    });

    it("spreads variants of one role across the palette", () => {
      // 20 consecutive variants currently land on 16 distinct colors. Pinning a
      // floor near that catches a hash that degenerates to a few buckets, which
      // `> 1` would happily pass.
      const seen = new Set(
        Array.from({ length: 20 }, (_, i) => roleAvatarBackground(roleAvatarSeed("role", i))),
      );
      expect(seen.size).toBeGreaterThanOrEqual(12);
    });

    it("does not walk the palette in step with the variant", () => {
      // The distinct-count test above cannot see this: a hash that advances one
      // palette slot per variant visits plenty of distinct colours while making
      // every step look almost unchanged. Un-finalized FNV-1a did exactly that —
      // its prime is congruent to 1 mod the palette length, and the variant is
      // the seed's last byte — so consecutive variants landed within one slot of
      // each other 64% of the time. On a hue-ordered palette that reads as "the
      // picker barely changes the colour".
      const N = ROLE_AVATAR_BACKGROUNDS.length;
      const slot = (role: string, v: number): number =>
        ROLE_AVATAR_BACKGROUNDS.indexOf(
          roleAvatarBackground(roleAvatarSeed(role, v)) as (typeof ROLE_AVATAR_BACKGROUNDS)[number],
        );

      let adjacent = 0;
      let total = 0;
      for (let r = 0; r < 400; r++) {
        for (let v = 0; v < 20; v++) {
          const gap = Math.abs(slot(`role-${String(r)}`, v) - slot(`role-${String(r)}`, v + 1));
          // Ring distance — slot 0 and slot N-1 are neighbours on the wheel.
          if (Math.min(gap, N - gap) <= 1) adjacent++;
          total++;
        }
      }
      // Chance is 3/22 ≈ 13.6% (same slot, one either side). Allow generous
      // headroom for sampling noise while still failing the ~64% degenerate case.
      expect(adjacent / total).toBeLessThan(0.3);
    });
  });

  describe("roleAvatarInk", () => {
    it("returns white for every current palette background", () => {
      for (const background of ROLE_AVATAR_BACKGROUNDS) {
        expect(roleAvatarInk(background)).toBe("#ffffff");
      }
    });

    it("switches to dark ink if a pale background is ever introduced", () => {
      expect(roleAvatarInk("#f4f4f4")).toBe("#0b0f14");
    });
  });

  describe("buildAgentAvatarMap", () => {
    const roles = [
      { id: "role-a", avatarVariant: 3, avatarImage: null },
      { id: "role-b", avatarVariant: 0, avatarImage: "/api/images/b.png" },
    ];

    it("hides the ordinal for a lone instance", () => {
      const map = buildAgentAvatarMap([{ id: 1, roleId: "role-a", instanceIndex: 1 }], roles);
      expect(map.get(1)).toEqual({
        roleId: "role-a",
        avatarVariant: 3,
        avatarImage: null,
        instanceIndex: 1,
        showOrdinal: false,
      });
    });

    it("shows the ordinal on siblings only, never on the first instance", () => {
      const map = buildAgentAvatarMap(
        [
          { id: 1, roleId: "role-a", instanceIndex: 1 },
          { id: 2, roleId: "role-a", instanceIndex: 2 },
          { id: 3, roleId: "role-a", instanceIndex: 3 },
          { id: 4, roleId: "role-b", instanceIndex: 1 },
        ],
        roles,
      );

      // The first instance is number-less even with siblings: "1" would mark the
      // agent you'd call "the role-a" anyway, so it carries no information.
      expect(map.get(1)?.showOrdinal).toBe(false);
      expect(map.get(1)?.instanceIndex).toBe(1);
      expect(map.get(2)?.showOrdinal).toBe(true);
      expect(map.get(2)?.instanceIndex).toBe(2);
      expect(map.get(3)?.showOrdinal).toBe(true);
      // A single-instance role in the same task is unaffected.
      expect(map.get(4)?.showOrdinal).toBe(false);
      // The uploaded image rides along with the identity.
      expect(map.get(4)?.avatarImage).toBe("/api/images/b.png");
    });

    it("falls back to variant 0 when the role row is missing", () => {
      const map = buildAgentAvatarMap([{ id: 9, roleId: "gone", instanceIndex: 1 }], roles);
      expect(map.get(9)?.avatarVariant).toBe(0);
      expect(map.get(9)?.avatarImage).toBeNull();
    });
  });

  describe("transcriptAgentRoster", () => {
    const own = { id: 1, wireName: "coordinator", roleId: "role-c", instanceIndex: 1 };

    it("adds a validator owned by another task and skips passes without one", () => {
      const roster = transcriptAgentRoster(
        [own],
        [
          {
            validatorAgentId: 7,
            validator: {
              wireName: "validator",
              roleId: "role-v",
              instanceIndex: 2,
            },
          },
          // A second pass by the same reviewer adds nothing.
          {
            validatorAgentId: 7,
            validator: {
              wireName: "validator",
              roleId: "role-v",
              instanceIndex: 2,
            },
          },
          { validatorAgentId: null, validator: null },
        ],
      );
      expect(roster).toEqual([
        own,
        { id: 7, wireName: "validator", roleId: "role-v", instanceIndex: 2 },
      ]);
    });

    it("keeps the task's own agent row on a shared id", () => {
      const roster = transcriptAgentRoster(
        [own],
        [
          {
            validatorAgentId: 1,
            validator: { wireName: "stale", roleId: "role-x", instanceIndex: 1 },
          },
        ],
      );
      expect(roster).toEqual([own]);
    });
  });
});

describe("middle-ellipsis", () => {
  describe("middleEllipsis", () => {
    const measure = (value: string) => Array.from(value).length;

    it("keeps text that fits", () => {
      expect(middleEllipsis("Bugs", 10, measure)).toBe("Bugs");
    });

    it("cuts the middle, keeping more of the start", () => {
      expect(middleEllipsis("Infrastructure migrations", 12, measure)).toBe("Infras…tions");
      expect(measure(middleEllipsis("Platform reliability engineering", 15, measure))).toBe(15);
    });

    it("falls back to the bare ellipsis when nothing fits", () => {
      expect(middleEllipsis("Infrastructure", 2, measure)).toBe("…");
      expect(middleEllipsis("Infrastructure", 0, measure)).toBe("…");
    });
  });
});
