/**
 * tRPC tests for `user.updateUiPrefs`. Checks the same partial JSON merge as
 * `pushSubscriptions.updatePrefs`:
 * stored `uiPrefs` jsonb is merged with `DEFAULT_UI_PREFS` and the provided
 * partial input, keys not present in the input are left untouched.
 */
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { users } from "@/server/db/schema";
import { DEFAULT_UI_PREFS, normalizeUiPrefs } from "@/lib/ui-theme";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

describe("user.updateUiPrefs", () => {
  it("persists defaults, theme and partial preference updates without touching other keys", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, userId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "amy@theme.test",
        password: "password12345",
        handle: "amy-theme",
        organizationHandle: "amy-theme-org",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      const storedPrefs = async () =>
        (await db.select({ uiPrefs: users.uiPrefs }).from(users).where(eq(users.id, userId)))[0]
          ?.uiPrefs;

      // Fresh defaults and a valid theme update, including both persisted readers.
      expect((await caller.user.getSelf())?.uiPrefs).toEqual(DEFAULT_UI_PREFS);
      expect(await caller.user.updateUiPrefs({ theme: "gradient" })).toEqual({
        ...DEFAULT_UI_PREFS,
        theme: "gradient",
      });
      expect(await storedPrefs()).toEqual({ ...DEFAULT_UI_PREFS, theme: "gradient" });
      expect((await caller.user.getSelf())?.uiPrefs).toEqual({
        ...DEFAULT_UI_PREFS,
        theme: "gradient",
      });

      // A darkMode-only partial update retains the theme.
      expect(await caller.user.updateUiPrefs({ darkMode: "dark" })).toEqual({
        ...DEFAULT_UI_PREFS,
        theme: "gradient",
        darkMode: "dark",
      });
      expect(await storedPrefs()).toEqual({
        ...DEFAULT_UI_PREFS,
        theme: "gradient",
        darkMode: "dark",
      });

      // Restore the baseline dark mode for the extended-preferences checkpoint.
      await caller.user.updateUiPrefs({ darkMode: DEFAULT_UI_PREFS.darkMode });
      await caller.user.updateUiPrefs({ taskChatMode: "team" });
      await caller.user.updateUiPrefs({ validationEffort: "medium" });
      const result = await caller.user.updateUiPrefs({ submitShortcut: "enter" });
      expect(result).toEqual({
        ...DEFAULT_UI_PREFS,
        theme: "gradient",
        taskChatMode: "team",
        validationEffort: "medium",
        submitShortcut: "enter",
      });
      expect(normalizeUiPrefs(await storedPrefs())).toMatchObject({
        theme: "gradient",
        taskChatMode: "team",
        validationEffort: "medium",
        submitShortcut: "enter",
      });

      expect(await caller.user.updateUiPrefs({ uncover: false })).toMatchObject({ uncover: false });
      expect(normalizeUiPrefs(await storedPrefs()).uncover).toBe(false);
      await caller.user.updateUiPrefs({ theme: "bw" });
      expect((await storedPrefs())?.uncover).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an invalid theme value via the uiPrefsInputSchema zod enum", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, userId } = await signUpAndCreateOrganization({
        auth,
        email: "carl@theme.test",
        password: "password12345",
        handle: "carl-theme",
        organizationHandle: "carl-theme-org",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(caller.user.updateUiPrefs({ theme: "neon" as never })).rejects.toThrow();

      // Stored prefs are untouched — still the default.
      const rows = await db
        .select({ uiPrefs: users.uiPrefs })
        .from(users)
        .where(eq(users.id, userId));
      expect(rows[0]?.uiPrefs).toEqual(DEFAULT_UI_PREFS);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an invalid darkMode value via the uiPrefsInputSchema zod enum", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, userId } = await signUpAndCreateOrganization({
        auth,
        email: "dana@theme.test",
        password: "password12345",
        handle: "dana-theme",
        organizationHandle: "dana-theme-org",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(caller.user.updateUiPrefs({ darkMode: "midnight" as never })).rejects.toThrow();
      const rows = await db
        .select({ uiPrefs: users.uiPrefs })
        .from(users)
        .where(eq(users.id, userId));
      expect(rows[0]?.uiPrefs).toEqual(DEFAULT_UI_PREFS);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("only mutates the caller's own row, leaving another user's uiPrefs untouched", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers: headersA } = await signUpAndCreateOrganization({
        auth,
        email: "finn@theme.test",
        password: "password12345",
        handle: "finn-theme",
        organizationHandle: "finn-theme-org",
      });
      const { userId: userIdB } = await signUpAndCreateOrganization({
        auth,
        email: "gwen@theme.test",
        password: "password12345",
        handle: "gwen-theme",
        organizationHandle: "gwen-theme-org",
      });

      const ctxA = await createTRPCContext(headersA);
      ctxA.db = db;
      const callerA = appRouter.createCaller(ctxA);
      await callerA.user.updateUiPrefs({ theme: "gradient", darkMode: "dark" });

      const rowsB = await db
        .select({ uiPrefs: users.uiPrefs })
        .from(users)
        .where(eq(users.id, userIdB));
      expect(rowsB[0]?.uiPrefs).toEqual(DEFAULT_UI_PREFS);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("defaults task chat mode to coordinator and validation effort to light", () => {
    expect(normalizeUiPrefs(DEFAULT_UI_PREFS)).toMatchObject({
      taskChatMode: "coordinator",
      validationEffort: "light",
    });
    expect(
      normalizeUiPrefs({ taskChatMode: "crowd" as never, validationEffort: "max" as never }),
    ).toMatchObject({ taskChatMode: "coordinator", validationEffort: "light" });
  });

  it("rejects an invalid task chat mode, validation effort or submit shortcut", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers } = await signUpAndCreateOrganization({
        auth,
        email: "ivy@theme.test",
        password: "password12345",
        handle: "ivy-theme",
        organizationHandle: "ivy-theme-org",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(caller.user.updateUiPrefs({ taskChatMode: "crowd" as never })).rejects.toThrow();
      await expect(
        caller.user.updateUiPrefs({ validationEffort: "max" as never }),
      ).rejects.toThrow();
      await expect(
        caller.user.updateUiPrefs({ submitShortcut: "shift-enter" as never }),
      ).rejects.toThrow();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
