import { readFileSync } from "node:fs";
import path from "node:path";
import { sample } from "../render-fixtures";
import type { Entry, Group } from "../types";

/** Rust module owning every runtime-originated agent string. */
export const RUNTIME_MESSAGES_MODULE = "runtime/src/engine/messages.rs";

/** Repository root, resolved from this file. */
const REPO_ROOT = path.join(import.meta.dirname, "..", "..", "..", "..");

/**
 * Golden rendering of every `pub` item of {@link RUNTIME_MESSAGES_MODULE},
 * written by its `catalogue_file_matches_formatters` test from the production
 * Rust code. `cargo test` fails when it is stale, so the text here is the
 * runtime's output without needing a Rust toolchain in the app lane.
 */
export const RUNTIME_MESSAGES_FILE = path.join(
  REPO_ROOT,
  "runtime",
  "src",
  "engine",
  "messages.catalogue.json",
);

export function readRuntimeMessagesSource(): string {
  return readFileSync(path.join(REPO_ROOT, RUNTIME_MESSAGES_MODULE), "utf8");
}

export type RuntimeMessages = Record<string, Record<string, string>>;

export function readRuntimeMessages(): RuntimeMessages {
  return JSON.parse(readFileSync(RUNTIME_MESSAGES_FILE, "utf8")) as RuntimeMessages;
}

function text(messages: RuntimeMessages, symbol: string, key: string): string {
  const value = messages[symbol]?.[key];
  if (value === undefined) {
    throw new Error(`${RUNTIME_MESSAGES_FILE} has no ${symbol}.${key}; regenerate it`);
  }
  return value;
}

const SUPERVISOR = "runtime/src/engine/agent_supervisor.rs";

function runtimeEntries(messages: RuntimeMessages): Entry[] {
  return [
    {
      symbol: "background_tasks_nudge",
      module: RUNTIME_MESSAGES_MODULE,
      onBarrel: false,
      what: "Asks an agent to stop background work it is not waiting on, naming the CLI's background shells by PID.",
      senders: [SUPERVISOR],
      recipient: "the PTY agent with background shells",
      trigger:
        "the PTY has been silent for 5 minutes while Claude's `to manage` footer shows or a marked shell keeps the agent out of Idle; within one episode the next nudge waits 10 minutes, then 15 minutes each, and the episode ends once no marked shell or footer remains",
      branches: [
        {
          id: "B1",
          when: "no marked direct-child shell is alive (admitted by the footer alone)",
          source: "#background_tasks_nudge",
        },
      ],
      variants: [
        sample(
          "Shell PIDs",
          text(messages, "background_tasks_nudge", "pids"),
          "the CLI has marked direct-child shells",
        ),
        {
          ...sample(
            "No visible shells",
            text(messages, "background_tasks_nudge", "no_pids"),
            "no marked shell is visible to the runtime",
          ),
          covers: ["B1"],
        },
      ],
    },
    {
      symbol: "RECOVERY_CONTINUE_NUDGE",
      module: RUNTIME_MESSAGES_MODULE,
      onBarrel: false,
      what: "Resumes a turn abandoned by a mid-response connection drop.",
      senders: [SUPERVISOR],
      recipient: "the PTY agent whose turn was dropped",
      trigger: "an API connection error has settled Idle on an idle screen",
      branches: [],
      variants: [sample("Continue", text(messages, "RECOVERY_CONTINUE_NUDGE", "value"))],
    },
    {
      symbol: "NATIVE_WAIT_CORRECTION",
      module: RUNTIME_MESSAGES_MODULE,
      onBarrel: false,
      what: "Corrects an agent that repeats a native wait after terminal evidence.",
      senders: [SUPERVISOR, "runtime/src/adapter/codex.rs"],
      recipient: "the agent repeating a native wait",
      trigger:
        "the session's wait decision steers or interrupts a repeated native wait after terminal evidence (PTY supervisor or Codex HTTP steering)",
      branches: [],
      variants: [sample("Correction", text(messages, "NATIVE_WAIT_CORRECTION", "value"))],
    },
  ];
}

export function runtimeMessagesGroup(messages = readRuntimeMessages()): Group {
  return {
    slug: "runtime-messages",
    title: "Runtime-originated messages",
    blurb:
      "Strings the Rust runtime supervisor types into agent PTYs (and the Codex steering path) without a control-plane delivery. Text comes from the runtime's golden catalogue file, which `cargo test` keeps equal to the Rust formatters.",
    entries: runtimeEntries(messages),
  };
}

/**
 * `pub fn` / `pub const` items of the Rust message module. Every one carries
 * agent text, so each must appear in the golden file and in the group.
 */
export function runtimeMessageExports(source: string): string[] {
  return [...source.matchAll(/^pub\s+(?:fn|const)\s+(\w+)/gm)]
    .map((match) => match[1])
    .filter((name): name is string => name !== undefined)
    .sort();
}
