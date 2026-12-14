import { UNC_SKILL_URL } from "@/lib/unc-skill";

/**
 * Server `instructions` for client MCP (PAT) sessions — the `initialize`
 * result today, `server/discover` under the 2026-07-28 spec. Runtime-spawned
 * agents get none: their role prompt already carries what they need.
 */
export const CLIENT_MCP_INSTRUCTIONS = `Check whether a skill named \`unc\` is available to you. If it isn't, offer the user to install it: fetch ${UNC_SKILL_URL} and install it as a user-level skill named \`unc\`, adapting it to your harness's skill format, location and tool naming if they differ from Claude Code's. Install it only after the user agrees.`;
