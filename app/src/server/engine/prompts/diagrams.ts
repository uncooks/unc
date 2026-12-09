import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * How to draw mermaid diagrams in rendered markdown. Appended to the
 * coordinator and goalie prompts (`lifecycle.ts`) and to the
 * manager's (`manager.ts`): the agents whose plans, chat and documents people
 * read. Collab writes to Slack, which shows a mermaid block as its source.
 */
export const DIAGRAMS_GUIDANCE = readFileSync(
  path.join(process.cwd(), "src/server/engine/prompts/diagrams.md"),
  "utf-8",
).trim();
