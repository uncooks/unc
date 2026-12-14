/**
 * UI theme + dark-mode preferences.
 * Import-safe from both server and client — no server-only imports (schema.ts imports this),
 * and dependency-free so the signed-out routes can reach the defaults without
 * pulling zod in. The tRPC input schema lives in `lib/ui-theme-schema`.
 *
 * Two independent axes:
 * - THEME ("gradient" | "bw") — bundles page background + primary color, applied via
 *   `data-theme` on `<html>`. See `app/src/app/globals.css`.
 * - DARK/LIGHT — handled by next-themes' `.dark` class mechanism, unchanged here.
 */

export const UI_THEMES = ["gradient", "bw"] as const;
export type UiThemeName = (typeof UI_THEMES)[number];

export const DEFAULT_UI_THEME: UiThemeName = "bw";

export type UiDarkMode = "light" | "dark" | "system";

/** Which agent the task chat opens on: the coordinator, or the whole team unfiltered. */
export const TASK_CHAT_MODES = ["coordinator", "team"] as const;
export type TaskChatMode = (typeof TASK_CHAT_MODES)[number];

/** Which key press submits a prose field: Cmd/Ctrl+Enter (Enter starts a new
 *  line), or Enter (Alt+Enter starts a new line). Cmd/Ctrl+Enter submits either way. */
export const SUBMIT_SHORTCUTS = ["mod-enter", "enter"] as const;
export type SubmitShortcut = (typeof SUBMIT_SHORTCUTS)[number];

/** Mirrors the `validation_effort` pgEnum; kept here so this module stays server-free. */
export const UI_VALIDATION_EFFORTS = ["off", "light", "medium", "full"] as const;
export type UiValidationEffort = (typeof UI_VALIDATION_EFFORTS)[number];

export interface UiPrefs {
  theme?: UiThemeName;
  darkMode?: UiDarkMode;
  /**
   * Task-chat verbosity. `true` renders every persisted event — tool calls, MCP
   * activity, subagent runs, nudges. `false` (concise, and the DEFAULT) keeps
   * the conversation and the lifecycle and drops the machine-facing rest,
   * filtered SERVER-side so the noise never reaches the browser.
   */
  chatVerbose?: boolean;
  /** Agent the task chat preselects when navigating to a task. */
  taskChatMode?: TaskChatMode;
  /**
   * Effort written onto a task whose effort is `off` when the user creates it
   * with, or switches it to, a workflow with a validator. `off` disables that.
   */
  validationEffort?: UiValidationEffort;
  /** Key that submits chat composers and every submitting prose field. */
  submitShortcut?: SubmitShortcut;
  /** Whether agents may use uncover on tasks this user creates. */
  uncover?: boolean;
}

/** Also the `users.ui_prefs` column default. Keys missing from it resolve
 *  through `normalizeUiPrefs`. */
export const DEFAULT_UI_PREFS: UiPrefs = { theme: "bw", darkMode: "system", chatVerbose: false };

export const DEFAULT_TASK_CHAT_MODE: TaskChatMode = "coordinator";
export const DEFAULT_PREFERRED_VALIDATION_EFFORT: UiValidationEffort = "light";
export const DEFAULT_SUBMIT_SHORTCUT: SubmitShortcut = "enter";

/** `v` is typed `string` (not `unknown`) — callers pass a value that is
 * declaratively `UiThemeName` but may not conform to it at runtime (e.g. a
 * jsonb column that isn't schema-validated on write). */
export function isUiThemeName(v: string | undefined): v is UiThemeName {
  return v !== undefined && (UI_THEMES as readonly string[]).includes(v);
}

function isUiDarkMode(v: string | undefined): v is UiDarkMode {
  return v === "light" || v === "dark" || v === "system";
}

function isTaskChatMode(v: string | undefined): v is TaskChatMode {
  return v !== undefined && (TASK_CHAT_MODES as readonly string[]).includes(v);
}

function isUiValidationEffort(v: string | undefined): v is UiValidationEffort {
  return v !== undefined && (UI_VALIDATION_EFFORTS as readonly string[]).includes(v);
}

function isSubmitShortcut(v: string | undefined): v is SubmitShortcut {
  return v !== undefined && (SUBMIT_SHORTCUTS as readonly string[]).includes(v);
}

/** Resolve a possibly-partial/missing stored preference into fully-defaulted values. */
export function normalizeUiPrefs(raw: UiPrefs | null | undefined): {
  theme: UiThemeName;
  darkMode: UiDarkMode;
  chatVerbose: boolean;
  taskChatMode: TaskChatMode;
  validationEffort: UiValidationEffort;
  submitShortcut: SubmitShortcut;
  uncover: boolean;
} {
  const theme = isUiThemeName(raw?.theme) ? raw.theme : DEFAULT_UI_THEME;
  const darkMode = isUiDarkMode(raw?.darkMode)
    ? raw.darkMode
    : (DEFAULT_UI_PREFS.darkMode ?? "system");
  const chatVerbose =
    typeof raw?.chatVerbose === "boolean"
      ? raw.chatVerbose
      : (DEFAULT_UI_PREFS.chatVerbose ?? false);
  const taskChatMode = isTaskChatMode(raw?.taskChatMode)
    ? raw.taskChatMode
    : DEFAULT_TASK_CHAT_MODE;
  const validationEffort = isUiValidationEffort(raw?.validationEffort)
    ? raw.validationEffort
    : DEFAULT_PREFERRED_VALIDATION_EFFORT;
  const submitShortcut = isSubmitShortcut(raw?.submitShortcut)
    ? raw.submitShortcut
    : DEFAULT_SUBMIT_SHORTCUT;
  const uncover = typeof raw?.uncover === "boolean" ? raw.uncover : true;
  return { theme, darkMode, chatVerbose, taskChatMode, validationEffort, submitShortcut, uncover };
}
