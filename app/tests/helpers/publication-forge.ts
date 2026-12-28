import {
  RUNTIME_PROTOCOL_VERSION,
  type CommandAckMessage,
  type ControlPlaneToRuntimeMessage,
} from "@/server/runtime/protocol";
import type { sendRuntimeCommand } from "@/server/runtime/commands";

type SendArgs = Parameters<typeof sendRuntimeCommand>;

/** The command type, or the forge operation it carries. */
export function publicationCommandKind([, command]: SendArgs): string {
  return command.type === "ProviderOp" ? command.op.type : command.type;
}

export function fixturePublicationStatus(headSha: string, branch: string, baseBranch = "main") {
  return {
    id: "provider-91",
    number: 91,
    state: "open" as const,
    webUrl: "https://github.com/o/r/pull/91",
    sourceRepositoryId: "123",
    targetRepositoryId: "123",
    mergeable: null,
    headBranch: branch,
    targetBranch: baseBranch,
    headSha,
    mergeCommitSha: null,
    mergedAt: null,
  };
}

/**
 * Answers of a runtime and a forge that accept a publication of `source`. The forge keeps the
 * pull request it opened, so a later attempt can look it up. Sending and its fences stay with
 * the caller.
 */
export function publicationForge(source: { branch: string; headSha: string; baseBranch?: string }) {
  let body: string | undefined;
  const status = () => fixturePublicationStatus(source.headSha, source.branch, source.baseBranch);
  const item = () => ({
    targetKind: "pr" as const,
    number: status().number,
    title: "Published",
    state: "open" as const,
    url: status().webUrl,
    author: { login: "fixture", bot: false },
    labels: [],
    updatedAt: "2026-01-01T00:00:00Z",
  });
  type Op = Extract<ControlPlaneToRuntimeMessage, { kind: "command" }>["command"];
  function answer(op: Extract<Op, { type: "ProviderOp" }>["op"]) {
    switch (op.type) {
      case "branch_rules":
        return { requiresSignedCommits: false };
      case "findPullRequests":
        return body === undefined ? [] : [status()];
      case "createPullRequest": {
        body = op.body ?? "";
        const { id, number, webUrl, headSha, sourceRepositoryId, targetRepositoryId } = status();
        return { id, number, webUrl, headSha, sourceRepositoryId, targetRepositoryId };
      }
      case "getPullRequest":
        return status();
      case "listForgeItems":
        return { items: body === undefined ? [] : [item()], recoveryComplete: true };
      case "readForgeItem":
        return {
          item: { ...item(), body, confidential: false, createdAt: "2026-01-01T00:00:00Z" },
          truncated: false,
        };
      case "request_reviewers":
        return null;
      default:
        throw new Error(`Unexpected provider command: ${op.type}`);
    }
  }
  return ([, command, , , commandId]: SendArgs): CommandAckMessage => {
    const reply = (result: CommandAckMessage["result"]) => ({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck" as const,
      commandId: commandId ?? "publication",
      accepted: true,
      result,
    });
    if (command.type === "ProviderOp") return reply({ ok: true, value: answer(command.op) });
    const { branch, headSha } = source;
    if (command.type === "WorktreeStatus")
      return reply({
        gitBacked: true,
        head: headSha,
        branch,
        dirty: false,
        assignedBranch: branch,
        assignedBranchHead: headSha,
      });
    return reply(
      command.type === "GitPush" ? { pushId: commandId, started: true } : { branch, headSha },
    );
  };
}
