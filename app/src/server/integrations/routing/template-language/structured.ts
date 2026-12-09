import { normalizeBranchName } from "@/lib/git-ref";
import type { LoopCreateRevisionConfig } from "@/server/db/json-types";
import { RoutingRefusal } from "../settlement";
import { resolvePath, type TemplateEnvironment } from "./paths";
import { parsePlaceholders } from "./placeholders";
import { render } from "./render";

export { normalizeBranchTemplate } from "@/lib/template-branch";

/** An exact placeholder keeps its JSON type; composed text uses the plain renderer. */
function renderBranchTemplate(template: string, env: TemplateEnvironment) {
  const parts = parsePlaceholders(template);
  if (parts.length === 1 && parts[0]?.kind === "placeholder")
    return resolvePath(parts[0].path, env) ?? null;
  return render(template, env, { mode: "plain" }).text;
}

/** Shared by Test match preflight and live materialization so both refuse the same values. */
export function renderTaskBaseBranch(
  config: Pick<LoopCreateRevisionConfig, "baseBranch">,
  env: TemplateEnvironment,
): string | null {
  const branch = config.baseBranch === null ? null : renderBranchTemplate(config.baseBranch, env);
  if (branch !== null && typeof branch !== "string")
    throw new RoutingRefusal("invalid_base_branch");
  const normalized = normalizeBranchName(branch);
  if (!normalized.ok) throw new RoutingRefusal(normalized.reason);
  return normalized.value;
}
