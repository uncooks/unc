/**
 * The unc agent skill, hosted from the repo's `lib/` under `unc.sh/lib`.
 *
 * Claude Code, Codex and OpenCode each have their own skill format and folder,
 * so unc never installs the file itself: the user's own agent fetches it and
 * installs it in whatever shape its harness expects.
 */
export const UNC_SKILL_URL = "https://unc.sh/lib/skills/unc/SKILL.md";

/** The instruction a user pastes into their agent to install the skill. */
export const UNC_SKILL_INSTALL_PROMPT = `Install the unc skill from ${UNC_SKILL_URL} as a user-level skill named \`unc\`. It is written for Claude Code; if this harness uses a different skill format, location or tool naming, adapt it.`;
