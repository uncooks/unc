import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { FakeProviderOpResults } from "./fake-runtime";

/**
 * The GitHub branch-policy outputs the Rust adapter proves against a
 * permission-enforcing fake GitHub. A fake runtime replays them by case name,
 * so the control plane receives exactly what the real adapter returns.
 */
interface PolicyRun {
  token: string;
  evidence: "installation" | "account" | null;
  value?: {
    requiresSignedCommits: boolean | null;
    branchPolicy?: { requiresSignedCommits: boolean };
  };
  error?: "unauthorized" | "repository_identity_mismatch";
}
interface PolicyCase {
  name: string;
  branch: string;
  checkBranch: { exists: boolean };
  runs: PolicyRun[];
}

const corpus = JSON.parse(
  readFileSync(
    resolve(process.cwd(), "../runtime/tests/fixtures/github_branch_policy.json"),
    "utf8",
  ),
) as { cases: PolicyCase[] };

/** Corpus case names the branch-policy specs replay. */
export type PolicyCaseName =
  | "no_rules"
  | "unrelated_literal_signing"
  | "applicable_literal_signing"
  | "ambiguous_signing_wildcard"
  | "ruleset_signing"
  | "incomplete_pages"
  | "held_inventory"
  | "credential_rejected"
  | "inventory_other_repository";

function policyCase(name: PolicyCaseName): PolicyCase {
  const found = corpus.cases.find((entry) => entry.name === name);
  if (!found) throw new Error(`Missing branch-policy corpus case ${name}`);
  return found;
}

/** The installation-token run the App remote's command gets, flagged or not. */
function corpusRun(name: PolicyCaseName, evidence: "installation" | "account" | null) {
  const token = evidence === "account" ? "ghp_admin" : "ghs_branch_rules";
  const run = policyCase(name).runs.find(
    (entry) => entry.evidence === evidence && entry.token === token,
  );
  if (!run) throw new Error(`Corpus case ${name} has no ${String(evidence)} run`);
  return run;
}

/** One provider command the fake runtime answered, in arrival order. */
export interface PolicyOp {
  type: "branch_rules" | "checkBranch" | "listRepoFiles";
  repositoryId: string | undefined;
  branch: string;
  evidence: "installation" | "account" | undefined;
}

/**
 * Provider answers for App-covered GitHub remotes, keyed by the repository id
 * each command is bound to. A branch given a corpus case answers from it; a
 * refused branch fails as the provider refusing the credential; any other
 * branch answers `exists` (default: it exists) with no rule.
 */
export function branchPolicyProvider(
  options: {
    exists?: (repositoryId: string | undefined, branch: string) => boolean;
  } = {},
) {
  const ops: PolicyOp[] = [];
  const cases = new Map<string, PolicyCaseName>();
  const refused = new Set<string>();
  const key = (repositoryId: string | undefined, branch: string) =>
    `${repositoryId ?? ""}#${branch}`;
  const record = (op: PolicyOp) => {
    ops.push(op);
    return {
      name: cases.get(key(op.repositoryId, op.branch)),
      refused: refused.has(key(op.repositoryId, op.branch)),
    };
  };
  const refusal = {
    ok: false as const,
    error: { class: "unauthorized" as const, message: "Bad credentials", httpStatus: 401 },
  };
  const results: FakeProviderOpResults = {
    branch_rules: ({ op }) => {
      const found = record({
        type: "branch_rules",
        repositoryId: op.expectedRepositoryId,
        branch: op.branch,
        evidence: op.branchPolicyEvidence,
      });
      if (found.refused) return refusal;
      if (!found.name) return { ok: true, value: { requiresSignedCommits: false } };
      const run = corpusRun(found.name, op.branchPolicyEvidence ?? null);
      if (run.error)
        return { ok: false, error: { class: run.error, message: "Provider operation failed" } };
      if (!run.value) throw new Error(`Corpus run for ${found.name} has no value`);
      return { ok: true, value: run.value };
    },
    checkBranch: ({ op }) => {
      const found = record({
        type: "checkBranch",
        repositoryId: op.expectedRepositoryId,
        branch: op.branch,
        evidence: undefined,
      });
      if (found.refused) return refusal;
      if (found.name) return { ok: true, value: policyCase(found.name).checkBranch };
      return {
        ok: true,
        value: { exists: options.exists?.(op.expectedRepositoryId, op.branch) ?? true },
      };
    },
    listRepoFiles: ({ op }) => {
      record({
        type: "listRepoFiles",
        repositoryId: op.expectedRepositoryId,
        branch: op.ref,
        evidence: undefined,
      });
      return {
        ok: true,
        value: { files: [{ path: "README.md", type: "blob" }], truncated: false },
      };
    },
  };
  return {
    results,
    ops,
    /** Answer this branch of this repository from a corpus case from now on. */
    answer(repositoryId: string, branch: string, name: PolicyCaseName) {
      const described = policyCase(name).branch;
      if (described !== branch)
        throw new Error(`Corpus case ${name} describes ${described}, not ${branch}`);
      cases.set(key(repositoryId, branch), name);
    },
    /** Fail this branch's reads as a refused credential, or stop. */
    refuse(repositoryId: string, branch: string, on = true) {
      if (on) refused.add(key(repositoryId, branch));
      else refused.delete(key(repositoryId, branch));
    },
    /** Commands for one branch since `from`, as `type` or `type:evidence`. */
    sent(repositoryId: string, branch: string, from = 0) {
      return ops
        .slice(from)
        .filter((op) => op.repositoryId === repositoryId && op.branch === branch)
        .map((op) => (op.evidence ? `${op.type}:${op.evidence}` : op.type));
    },
  };
}
