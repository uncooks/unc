import { COORDINATOR_WIRE_NAME } from "@/lib/task-status-agent";

export const BRANCH_PREFIX = "unc/";
export const DEFAULT_BRANCH_NAME_TEMPLATE = "unc/{slug}-{number}/coordinator";
export const UNLABELED_BRANCH_LABEL = "unc";
export const BRANCH_NAME_TEMPLATE_MAX_LENGTH = 100;

interface BranchNameInputs {
  label: string | null;
  channel: string | null;
  number: number;
  slug: string;
}

const SAMPLE_INPUTS: BranchNameInputs = {
  label: "feature",
  channel: "45",
  number: 123,
  slug: "add-login",
};

export function branchLabelValue(name: string | null): string {
  const value = (name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  return value.length === 0 ? UNLABELED_BRANCH_LABEL : value;
}

export function isValidBranchName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 200 &&
    !/[^A-Za-z0-9._/-]/.test(name) &&
    !name.startsWith("/") &&
    !name.endsWith("/") &&
    !name.includes("//") &&
    !name.includes("..") &&
    !name.startsWith("-") &&
    !name.endsWith(".") &&
    name.split("/").every((segment) => !segment.startsWith(".") && !segment.endsWith(".lock"))
  );
}

/** Keep the namespace for the default scheme available even when a custom allocation falls back. */
export function isInDefaultNamespace(name: string): boolean {
  const [prefix, directory] = name.split("/");
  return prefix === "unc" && /^[a-z][a-z0-9]*(-[a-z0-9]+)*-[0-9]+$/.test(directory ?? "");
}

export function defaultAgentBranchName(
  task: { slug: string; number: number },
  wireName: string,
  suffix = "",
): string {
  return `${BRANCH_PREFIX}${task.slug}-${String(task.number)}/${wireName}${suffix}`;
}

export function customAgentBranchName(name: string, wireName: string, suffix = ""): string {
  return wireName === COORDINATOR_WIRE_NAME ? name + suffix : `${name}-${wireName}${suffix}`;
}

function substituteTemplate(template: string, inputs: BranchNameInputs): string {
  let name = template.trim();
  if (!inputs.channel) {
    // Remove one adjacent separator per empty channel token, preferring the
    // following separator, without ever crossing a path segment boundary.
    let start = name.indexOf("{channel}");
    while (start !== -1) {
      let end = start + "{channel}".length;
      if (/[-_.]/.test(name.charAt(end))) end += 1;
      else if (/[-_.]/.test(name.charAt(start - 1))) start -= 1;
      name = name.slice(0, start) + name.slice(end);
      start = name.indexOf("{channel}");
    }
  }
  return name
    .replaceAll("{label}", branchLabelValue(inputs.label))
    .replaceAll("{channel}", inputs.channel ?? "")
    .replaceAll("{number}", String(inputs.number))
    .replaceAll("{slug}", inputs.slug);
}

/** Render a custom base name, or null when it cannot be allocated safely. */
export function renderBranchName(template: string, inputs: BranchNameInputs): string | null {
  const name = substituteTemplate(template, inputs);
  return isValidBranchName(name) && !isInDefaultNamespace(name) ? name : null;
}

/** Null means the template is valid, including inputs that reset to the default. */
export function validateBranchNameTemplate(template: string): string | null {
  const trimmed = template.trim();
  if (!trimmed || trimmed === DEFAULT_BRANCH_NAME_TEMPLATE) return null;
  if (trimmed.length > BRANCH_NAME_TEMPLATE_MAX_LENGTH)
    return `Branch name templates must be at most ${String(BRANCH_NAME_TEMPLATE_MAX_LENGTH)} characters.`;
  const literals = trimmed.replace(/\{(?:label|channel|number|slug)\}/g, "");
  if (/[{}]/.test(literals)) return "Use only the tokens {label}, {channel}, {number} and {slug}.";
  if (/[^A-Za-z0-9._/-]/.test(literals))
    return "Use only letters, digits, dots, underscores, hyphens and slashes outside tokens.";
  if (!trimmed.includes("{number}")) return "Include {number} in the branch name template.";
  for (const label of [SAMPLE_INPUTS.label, null]) {
    for (const channel of [SAMPLE_INPUTS.channel, null]) {
      const name = substituteTemplate(trimmed, { ...SAMPLE_INPUTS, label, channel });
      if (!isValidBranchName(name))
        return "The template must produce valid branch names with or without a label or issue.";
      if (isInDefaultNamespace(name))
        return "The template must not use the reserved unc/<slug>-<number> namespace.";
    }
  }
  return null;
}

export function previewBranchName(template: string | null): string | null {
  const trimmed = template?.trim();
  return !trimmed || trimmed === DEFAULT_BRANCH_NAME_TEMPLATE
    ? defaultAgentBranchName(SAMPLE_INPUTS, COORDINATOR_WIRE_NAME)
    : renderBranchName(trimmed, SAMPLE_INPUTS);
}
