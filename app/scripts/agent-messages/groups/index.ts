import { MEMORY_CONFLICTS_GROUP } from "./memory-conflicts";
import type { Group } from "../types";
import { ASSIGNMENT_GROUP } from "./assignment";
import { GIT_GROUP } from "./git";
import { GOAL_REFUSALS_GROUP } from "./goal-refusals";
import { GOALS_GROUP } from "./goals";
import { HUMAN_INPUT_GROUP } from "./human-input";
import { MEMORY_GROUP } from "./memory";
import { NUDGES_GROUP } from "./nudges";
import { PLANNING_GROUP } from "./planning";
import { RESULTS_GROUP } from "./results";
import { runtimeMessagesGroup } from "./runtime-messages";
import { TODOS_GROUP } from "./todos";
import { VALIDATION_GROUP } from "./validation";
import { WORKERS_GROUP } from "./workers";

/**
 * Order is the document's order: roughly the order an agent meets these
 * through a task's life, ending with what it reads on the way out.
 */
export const GROUPS: readonly Group[] = [
  ASSIGNMENT_GROUP,
  PLANNING_GROUP,
  TODOS_GROUP,
  HUMAN_INPUT_GROUP,
  VALIDATION_GROUP,
  RESULTS_GROUP,
  GOALS_GROUP,
  GOAL_REFUSALS_GROUP,
  NUDGES_GROUP,
  WORKERS_GROUP,
  GIT_GROUP,
  MEMORY_GROUP,
  MEMORY_CONFLICTS_GROUP,
  runtimeMessagesGroup(),
];
