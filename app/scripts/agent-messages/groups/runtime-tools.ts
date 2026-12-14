import {
  devServerStartFailureMessage,
  devServerStartTimeoutMessage,
  runtimeCommandAckLostMessage,
  runtimeSessionSupersededMessage,
} from "@/server/engine/messages/runtime-tools";
import { sample, sourceEntry } from "../render-fixtures";
import type { Entry } from "../types";

const SENDERS = ["server/mcp/tool-errors.ts"];

export const RUNTIME_TOOL_ENTRIES: Entry[] = [
  sourceEntry(
    "runtimeCommandAckLostMessage",
    "runtime-tools.ts",
    "A command ACK was lost; execution is uncertain.",
    [sample("Lost ACK", runtimeCommandAckLostMessage())],
    SENDERS,
  ),
  sourceEntry(
    "runtimeSessionSupersededMessage",
    "runtime-tools.ts",
    "The runtime session changed during a command.",
    [sample("Session changed", runtimeSessionSupersededMessage())],
    SENDERS,
  ),
  sourceEntry(
    "devServerStartFailureMessage",
    "runtime-tools.ts",
    "A dev server reports a definite startup failure.",
    [
      sample(
        "Startup failure",
        devServerStartFailureMessage("Process exited with code 1 before becoming ready"),
      ),
    ],
    SENDERS,
  ),
  sourceEntry(
    "devServerStartTimeoutMessage",
    "runtime-tools.ts",
    "A dev-server startup wait expires; startup remains uncertain.",
    [sample("Startup timeout", devServerStartTimeoutMessage())],
    SENDERS,
  ),
];
