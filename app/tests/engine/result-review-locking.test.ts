import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ingestProviderTerminalEvent } from "@/server/engine/results/provider-terminal";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { ResultValidationRoundRunningError } from "@/server/engine/result-validation-lifecycle";
import { McpToolError } from "@/server/engine/mcp-tool-error";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/server");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

function functionBody(source: string, declaration: string, nextDeclaration: string): string {
  const start = source.indexOf(declaration);
  const end = source.indexOf(nextDeclaration, start + declaration.length);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("Result acceptance lock order", () => {
  it("the shared prelock takes publication participants before provider and task owners", () => {
    const source = read("engine/results/review-locks.ts");
    const body = functionBody(
      source,
      "export async function prelockResultReviewTransaction",
      "export function resultReviewTransactionPrelocks",
    );
    const participants = body.indexOf("await prelockResultPublicationParticipants");
    const provider = body.indexOf("await prelockResultPublicationAuthority");
    const owners = body.indexOf("await prelockValidationCancellationOwners");
    expect(participants).toBeGreaterThanOrEqual(0);
    expect(provider).toBeGreaterThan(participants);
    expect(owners).toBeGreaterThan(provider);
    expect(source).not.toContain("pg_advisory_xact_lock");
  });

  it("every nested acceptance call enters through the shared prelock", () => {
    const review = read("engine/results/review.ts");
    const body = functionBody(
      review,
      "export async function acceptResultAttemptInTransaction",
      "export async function acceptResultAttempt(",
    );
    expect(body.indexOf("await prelockResultReviewTransaction(")).toBeGreaterThan(
      body.indexOf("validateAcceptResultAttemptInput(input, options)"),
    );
    expect(body.indexOf("await prelockResultReviewTransaction(")).toBeLessThan(
      body.indexOf('.for("update")'),
    );

    for (const file of ["engine/results/submission.ts", "trpc/routers/e2e.ts"]) {
      const source = read(file);
      expect(source).toContain("acceptResultAttemptInTransaction");
    }
    const submission = read("engine/results/submission.ts");
    const memberMerge = read("engine/results/member-merge.ts");
    expect(
      submission.indexOf("await prelockSubmissionValidators(rawTx, input.taskId)"),
    ).toBeLessThan(
      submission.indexOf(
        ".from(resultAttempts)",
        submission.indexOf("export async function commitResultSubmission"),
      ),
    );
    expect(submission).not.toContain("pg_advisory_xact_lock");
    expect(memberMerge).not.toContain("pg_advisory_xact_lock");
    expect(review).not.toContain("pg_advisory_xact_lock");
    expect(review).not.toContain("cancelResultAttemptValidationInTransaction");
  });

  it.each([
    [
      "async function acceptResultAttemptInTransactionBody(",
      "export async function acceptResultAttemptWithPostcommitInTransaction(",
      "await loadLockedAttempt(tx, input)",
      "input.attemptId",
    ],
    [
      "export async function finalizeServerOwnedMemberCompletionInTransaction(",
      "export function resultPolicyAutoAccepts(",
      '.for("update")',
      "attemptId",
    ],
  ] as const)(
    "closes through the locked Result owner in %s",
    (declaration, nextDeclaration, lockMarker, ownerId) => {
      const review = read("engine/results/review.ts");
      const body = functionBody(review, declaration, nextDeclaration);
      const lock = body.indexOf(lockMarker);
      const close = body.indexOf("await claimTaskCloseTransition(");
      expect(lock).toBeGreaterThanOrEqual(0);
      expect(close).toBeGreaterThan(lock);
      const closeEnd = body.indexOf("});", close);
      expect(closeEnd).toBeGreaterThan(close);
      const claim = body.slice(close, closeEnd);
      expect(claim).toContain(`actionOwner: { ownerKind: "result_attempt", ownerId: ${ownerId} }`);
      expect(claim).not.toContain("expectedRevision:");
      expect(claim).not.toContain("expectedCycle:");
    },
  );

  it("provider merge admission and replay lock the publication before member-command rows", () => {
    const source = read("engine/results/member-merge.ts");
    const body = functionBody(
      source,
      "export async function acceptAndMergeResultInTransaction",
      "async function claimCommand",
    );
    const hintStart = body.indexOf("const hintRows = await tx");
    const replayStart = body.indexOf("if (retainedHint?.resultPublicationId)");
    const freshStart = body.indexOf("const [owner] = await tx", replayStart);
    expect(hintStart).toBeGreaterThanOrEqual(0);
    expect(replayStart).toBeGreaterThan(hintStart);
    expect(freshStart).toBeGreaterThan(replayStart);
    expect(body.slice(hintStart, replayStart)).not.toMatch(/\.for\(/);
    for (const admission of [body.slice(replayStart, freshStart), body.slice(freshStart)]) {
      const ownerLock = admission.indexOf(".from(resultAttemptPublications)");
      const commandLock = admission.indexOf(".from(resultMemberMergeCommands)");
      expect(ownerLock).toBeGreaterThanOrEqual(0);
      expect(commandLock).toBeGreaterThan(ownerLock);
      // The fresh admission's owner lock names the task row in its `of` list,
      // so it takes TASK_ROW_LOCK. The replay locks the publication alone.
      expect(admission.slice(ownerLock, commandLock)).toMatch(
        /\.for\((?:"update"\)|TASK_ROW_LOCK, \{)/,
      );
      expect(admission.slice(commandLock)).toContain('.for("update")');
    }
    expect(body).not.toContain("pg_advisory_xact_lock");
  });
});

describe("Result production entry imports", () => {
  it("initializes provider terminal, submission, and validation errors without a database", () => {
    expect(ingestProviderTerminalEvent).toBeTypeOf("function");
    expect(commitResultSubmission).toBeTypeOf("function");
    expect(new ResultValidationRoundRunningError()).toBeInstanceOf(McpToolError);
  });
});
