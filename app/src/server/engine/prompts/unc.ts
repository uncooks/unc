import fs from "node:fs";
import path from "node:path";
import {
  MEMORY_VISIBILITY_COORDINATOR,
  MEMORY_VISIBILITY_MANAGER,
  MEMORY_VISIBILITY_WORKER,
  MEMORY_VISIBILITY_VALIDATOR,
} from "@/server/db/schema";

// Manager bit is always OR'd in — every memory must be visible to the manager
// (DB invariant). The audience constants below are the *additional* audience
// for each seed. The validator is an execution agent (spawned as a worker), so
// worker-facing guidance also carries the validator bit.
const VIS_MANAGER_ONLY = MEMORY_VISIBILITY_MANAGER;
const VIS_COORDINATOR = MEMORY_VISIBILITY_MANAGER | MEMORY_VISIBILITY_COORDINATOR;
const VIS_WORKER =
  MEMORY_VISIBILITY_MANAGER | MEMORY_VISIBILITY_WORKER | MEMORY_VISIBILITY_VALIDATOR;
const VIS_COORDINATOR_WORKER =
  MEMORY_VISIBILITY_MANAGER |
  MEMORY_VISIBILITY_COORDINATOR |
  MEMORY_VISIBILITY_WORKER |
  MEMORY_VISIBILITY_VALIDATOR;

const uncDir = path.join(process.cwd(), "src/server/engine/prompts/unc");

const MEMORY_MANAGER = fs.readFileSync(path.join(uncDir, "memory.manager.md"), "utf-8");
const MEMORY_COORDINATOR = fs.readFileSync(path.join(uncDir, "memory.coordinator.md"), "utf-8");
const MEMORY_WORKER = fs.readFileSync(path.join(uncDir, "memory.worker.md"), "utf-8");
const ROLES_WORKFLOWS = fs.readFileSync(path.join(uncDir, "roles-workflows.md"), "utf-8");
const DEV_SERVER_PLAYWRIGHT = fs.readFileSync(
  path.join(uncDir, "dev-server-playwright.md"),
  "utf-8",
);
const WIREFRAMES = fs.readFileSync(path.join(uncDir, "../wireframes.md"), "utf-8");

export const UNC_KIND_NAME = "unc" as const;

export const UNC_KIND_DESCRIPTION =
  "System guidance memories for how to use unc. Hidden from regular memory_search — request kind='unc' explicitly. Manager-only mutation.";

/** Description of the per-audience memory guides; prompts point agents at theirs by id. */
export const UNC_MEMORY_GUIDE_DESCRIPTION = "Memory";

export const UNC_SEED_MEMORIES = [
  {
    description: UNC_MEMORY_GUIDE_DESCRIPTION,
    visibility: VIS_MANAGER_ONLY,
    content: MEMORY_MANAGER,
  },
  {
    description: UNC_MEMORY_GUIDE_DESCRIPTION,
    visibility: VIS_COORDINATOR,
    content: MEMORY_COORDINATOR,
  },
  { description: UNC_MEMORY_GUIDE_DESCRIPTION, visibility: VIS_WORKER, content: MEMORY_WORKER },
  { description: "Roles & Workflows", visibility: VIS_MANAGER_ONLY, content: ROLES_WORKFLOWS },
  {
    description:
      "HTTP dev server & Playwright — run_dev_server MCP + playwright-cli for UI/e2e debugging",
    visibility: VIS_COORDINATOR_WORKER,
    content: DEV_SERVER_PLAYWRIGHT,
  },
  {
    description:
      "Wireframes — editable UI proposals, exact revision refs, styling, reads, and linked-project scope",
    visibility: VIS_COORDINATOR_WORKER,
    content: WIREFRAMES,
  },
] as const;
