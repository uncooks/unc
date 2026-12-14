/**
 * `normalizeUiPrefs` —
 * resolves a possibly-partial/missing/invalid stored `UiPrefs` blob (jsonb,
 * not schema-validated on write) into fully-defaulted values.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PREFERRED_VALIDATION_EFFORT,
  DEFAULT_SUBMIT_SHORTCUT,
  DEFAULT_TASK_CHAT_MODE,
  DEFAULT_UI_PREFS,
  DEFAULT_UI_THEME,
  isUiThemeName,
  normalizeUiPrefs,
  UI_THEMES,
} from "@/lib/ui-theme";
import { uiPrefsInputSchema } from "@/lib/ui-theme-schema";

describe("normalizeUiPrefs", () => {
  it("null raw input falls back to the full default prefs", () => {
    expect(normalizeUiPrefs(null)).toEqual({
      theme: DEFAULT_UI_THEME,
      darkMode: "system",
      chatVerbose: DEFAULT_UI_PREFS.chatVerbose,
      taskChatMode: DEFAULT_TASK_CHAT_MODE,
      validationEffort: DEFAULT_PREFERRED_VALIDATION_EFFORT,
      submitShortcut: DEFAULT_SUBMIT_SHORTCUT,
      uncover: true,
    });
  });

  it("undefined raw input falls back to the full default prefs", () => {
    expect(normalizeUiPrefs(undefined)).toEqual({
      theme: DEFAULT_UI_THEME,
      darkMode: "system",
      chatVerbose: DEFAULT_UI_PREFS.chatVerbose,
      taskChatMode: DEFAULT_TASK_CHAT_MODE,
      validationEffort: DEFAULT_PREFERRED_VALIDATION_EFFORT,
      submitShortcut: DEFAULT_SUBMIT_SHORTCUT,
      uncover: true,
    });
  });

  it("an unknown/invalid theme string falls back to the default theme (bw)", () => {
    // @ts-expect-error — exercising a runtime value that bypassed schema validation
    // (e.g. a hand-edited jsonb column), which the type system wouldn't allow directly.
    const result = normalizeUiPrefs({ theme: "neon", darkMode: "dark" });
    expect(result.theme).toBe("bw");
    expect(result.darkMode).toBe("dark");
  });

  it("missing darkMode falls back to system", () => {
    const result = normalizeUiPrefs({ theme: "gradient" });
    expect(result.darkMode).toBe("system");
    expect(result.theme).toBe("gradient");
  });

  it("an invalid darkMode value falls back to system", () => {
    // @ts-expect-error — same rationale as the invalid-theme case above.
    const result = normalizeUiPrefs({ theme: "bw", darkMode: "midnight" });
    expect(result.darkMode).toBe("system");
  });

  it("valid theme + darkMode pass through unchanged", () => {
    expect(normalizeUiPrefs({ theme: "gradient", darkMode: "light" })).toMatchObject({
      theme: "gradient",
      darkMode: "light",
    });
  });

  // A stored `false` must survive. `?? DEFAULT` on a boolean would turn the
  // whole preference into a no-op — the switch would appear to work and every
  // reload would put it back.
  it("a stored chatVerbose of false is preserved, not defaulted away", () => {
    expect(normalizeUiPrefs({ chatVerbose: false }).chatVerbose).toBe(false);
    expect(normalizeUiPrefs({ chatVerbose: true }).chatVerbose).toBe(true);
  });

  it("a missing or non-boolean chatVerbose falls back to the default", () => {
    expect(normalizeUiPrefs({ theme: "bw" }).chatVerbose).toBe(DEFAULT_UI_PREFS.chatVerbose);
    // @ts-expect-error — a hand-edited jsonb column that bypassed validation.
    expect(normalizeUiPrefs({ chatVerbose: "yes" }).chatVerbose).toBe(DEFAULT_UI_PREFS.chatVerbose);
  });

  // The task keys are not in DEFAULT_UI_PREFS, which is also the column
  // default; their defaults come from normalizeUiPrefs.
  it("submitShortcut defaults to enter and keeps a valid stored value", () => {
    expect(DEFAULT_SUBMIT_SHORTCUT).toBe("enter");
    expect(normalizeUiPrefs({}).submitShortcut).toBe("enter");
    expect(normalizeUiPrefs({ submitShortcut: "bogus" as never }).submitShortcut).toBe("enter");
    expect(normalizeUiPrefs({ submitShortcut: "mod-enter" }).submitShortcut).toBe("mod-enter");
  });

  it("defaults uncover on and preserves an explicit opt-out", () => {
    expect(normalizeUiPrefs({}).uncover).toBe(true);
    expect(normalizeUiPrefs({ uncover: false }).uncover).toBe(false);
    expect(uiPrefsInputSchema.safeParse({ uncover: "false" }).success).toBe(false);
  });

  it("an empty object yields DEFAULT_UI_PREFS plus the task pref defaults", () => {
    expect(normalizeUiPrefs({})).toEqual({
      ...DEFAULT_UI_PREFS,
      taskChatMode: DEFAULT_TASK_CHAT_MODE,
      validationEffort: DEFAULT_PREFERRED_VALIDATION_EFFORT,
      submitShortcut: DEFAULT_SUBMIT_SHORTCUT,
      uncover: true,
    });
  });
});

describe("isUiThemeName", () => {
  it("returns true for every declared UI_THEMES entry", () => {
    for (const theme of UI_THEMES) {
      expect(isUiThemeName(theme)).toBe(true);
    }
  });

  it("returns false for undefined", () => {
    expect(isUiThemeName(undefined)).toBe(false);
  });

  it("returns false for an unrelated string", () => {
    expect(isUiThemeName("dark")).toBe(false);
  });
});

describe("uiPrefsInputSchema", () => {
  it("accepts an empty object (both fields optional)", () => {
    expect(uiPrefsInputSchema.safeParse({}).success).toBe(true);
  });

  it("accepts a valid theme and darkMode", () => {
    const result = uiPrefsInputSchema.safeParse({ theme: "gradient", darkMode: "dark" });
    expect(result.success).toBe(true);
  });

  it("accepts chatVerbose", () => {
    expect(uiPrefsInputSchema.safeParse({ chatVerbose: false }).success).toBe(true);
    expect(uiPrefsInputSchema.safeParse({ chatVerbose: true }).success).toBe(true);
  });

  it("rejects a non-boolean chatVerbose", () => {
    expect(uiPrefsInputSchema.safeParse({ chatVerbose: "true" }).success).toBe(false);
  });

  it("rejects an invalid theme value", () => {
    const result = uiPrefsInputSchema.safeParse({ theme: "neon" });
    expect(result.success).toBe(false);
  });

  it("rejects an invalid darkMode value", () => {
    const result = uiPrefsInputSchema.safeParse({ darkMode: "midnight" });
    expect(result.success).toBe(false);
  });
});
