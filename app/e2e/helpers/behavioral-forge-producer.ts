import { expect, type APIRequestContext } from "@playwright/test";
import {
  awaitsRelease,
  bagRef,
  callsTool,
  commits,
  editsFiles,
  responds,
  runsCommands,
  script,
  submitsPlan,
  submitsResult,
} from "./agent-script";
import { connectForgeInbox, configureForgeChecks } from "./behavioral-forge-inbox";
import { inboxSlackChannel, webhookLoop } from "./behavioral-inbox";
import { idleReplies, PLAN_APPROVED } from "./behavioral-programs";
import { observeAgentCommit } from "./behavioral-result-evidence";
import type { BehavioralRuntime } from "./behavioral-runtime";
import { behavioralState } from "./behavioral-state";

export const PRODUCER_PLAN =
  "# Plan\n\nImplement the repository evidence and publish the actual commit.";
export const PRODUCER_PUBLISH = "Publish the producer Result now";
export const PRODUCER_SUMMARY = "Real producer Result with immutable repository evidence.";
/** The attached log of the failed `tests` job 201 (`configureForgeChecks`) that the CI notice links. */
export const PRODUCER_CI_LOG = "ci-tests-201.log";

/** No task/push/publication presets: signed ingress and the runtime produce every outcome. */
export async function startForgeProducer(
  fixture: BehavioralRuntime,
  unique: string,
  origin: string,
  request: APIRequestContext,
  options: { breakout?: boolean } = {},
) {
  const connected = await connectForgeInbox(fixture, unique, origin);
  const { inbox, forge } = connected;
  configureForgeChecks(forge, "success", 1);
  const loop = await webhookLoop(inbox, {
    name: "Forge producer",
    sample: { request: "repository evidence" },
    config: {
      // The physical branch fence spans accounts sharing the same provider repository ID.
      title: `Verify ${unique} producer repository evidence`,
      brief: "Real producer repository evidence",
      content: "Implement repository evidence using the authenticated runtime.",
      product: "code",
      channels: [inboxSlackChannel(inbox.slack)],
    },
  });
  expect(
    (await loop.post(request, "producer-create", { request: "repository evidence" })).status(),
  ).toBe(202);
  const task = await inbox.task(loop.id);
  const state = behavioralState({ seeded: fixture.seeded, task });
  expect((await inbox.flow(loop.id)).tasks[0]?.codeTarget).toBeNull();
  const commit = fixture.gate("producer-commit");
  await fixture.program(
    "coordinator",
    idleReplies(
      script()
        .turn(
          callsTool("read", { ref: inbox.taskRef(task) }),
          runsCommands(
            `grep -Fq 'Real producer repository evidence' "$UNC_AGENT_DIR/behavioral-${unique}/task/${String(task.number)}/brief.md"`,
          ),
          ...(options.breakout
            ? [
                callsTool("list_channels", {}, { saveAs: "channels" }),
                callsTool("post_to_channel", {
                  channel: bagRef("channels.channels.0.id"),
                  text: "Review privately before sharing the Result.",
                  offer: "breakout",
                }),
              ]
            : []),
          submitsPlan(PRODUCER_PLAN),
        )
        .on(
          PLAN_APPROVED,
          editsFiles({ "src/producer-evidence.ts": "export const producerEvidence = true;\n" }),
          commits("feat: real producer evidence", ["src/producer-evidence.ts"]),
          awaitsRelease(commit, { timeoutMs: 120000 }),
          responds("The actual producer commit is ready."),
        )
        .on(
          PRODUCER_PUBLISH,
          submitsResult({ command_id: "forge-real-producer-result", summary: PRODUCER_SUMMARY }),
          responds("Published the actual producer Result."),
        )
        .on(
          "Replace the producer Result",
          submitsResult({
            command_id: "forge-replacement",
            summary: "Replacement producer summary",
          }),
          responds("Replaced."),
        )
        .on(PRODUCER_PLAN, responds("Observed the actual published PR plan body."))
        .onEach(/Channel attached/, responds("Observed the genuine private attachment."))
        .on(/^$/, responds("Observed a PR lifecycle update without authored prose."))
        .on("ci: passed", responds("Observed successful provider checks."))
        .on(/CI check .* failed\./, responds("Observed the provider check failure notice."))
        .on(PRODUCER_CI_LOG, responds("Consumed the attached provider-fetched log."))
        .on("push result ignored", responds("Observed frozen push ownership displacement.")),
    ).build(),
    task,
  );
  await inbox.unpause();
  await fixture.waitForGate(commit);
  const observed = await observeAgentCommit(fixture, "coordinator", task);
  await fixture.release(commit);
  return {
    ...connected,
    task,
    state,
    loop,
    observed,
    branch: fixture.branch("coordinator", task),
    publish: async () => {
      const response = await forge.deliver("issue_comment", forge.prComment(PRODUCER_PUBLISH));
      expect(response.status).toBe(200);
      await state.waitForAttempts(1, 90000);
      await expect
        .poll(
          async () => (await state.results()).currentResult?.attempts.at(-1)?.publication.state,
          { timeout: 120000 },
        )
        .toBe("designated");
      expect(
        (await state.results()).currentResult?.attempts.at(-1)?.publication.designation
          ?.submittedHeadSha,
      ).toBe(observed.sha);
      return (await state.results()).currentResult;
    },
    push: async () => {
      await inbox.client.task.gitPush.mutate(state.owner);
      await expect
        .poll(() => connected.provider.branchHead(fixture.branch("coordinator", task)), {
          timeout: 90000,
        })
        .toBe(observed.sha);
      await expect.poll(() => forge.rest.getPullRequests().length, { timeout: 90000 }).toBe(1);
    },
  };
}
