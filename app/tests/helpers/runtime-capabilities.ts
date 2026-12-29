import {
  MCP_STDIO_CAPABILITY,
  TOOLCHAINS_CAPABILITY,
  OPENCODE_AUTH_CAPABILITY,
} from "@/server/runtime/protocol";

/** Feature availability varies by runtime host. */
export const HOST_RUNTIME_CAPABILITIES: readonly string[] = [
  MCP_STDIO_CAPABILITY,
  TOOLCHAINS_CAPABILITY,
  OPENCODE_AUTH_CAPABILITY,
];
