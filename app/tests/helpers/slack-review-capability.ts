import { createFakeSlackClient } from "./fake-slack";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { eq } from "drizzle-orm";
import { slackResultCardProjections, taskChannels, tasks } from "@/server/db/schema";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
} from "@/server/engine/document-proposals";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { mintSlackReviewCapability } from "@/server/integrations/slack/review-capability";
import type { AppDb } from "@/server/db/client";
import { buildMcpSession, type ScaffoldResult } from "./fixtures";
import { seedProviderProposal } from "./provider-proposal-fixtures";
import { revisionResultFixture } from "./revision-result-fixtures";
import { seedExternalIdentity, seedSlackIntegration, type SlackIntegrationFixture } from "./slack";

export const REVIEWER_SLACK_USER = "UREVIEWER";
export const REVIEW_PUBLIC_ORIGIN = "https://unc.example";

/**
 * A Slack task with a submitted Result and its armed card. The attempt holds a
 * document revision and a native create proposal, or, with `provider`, a
 * Canvas-bound update proposal whose acceptance hands off to provider
 * document application. With `proposal: false` the attempt holds only the
 * document revision. Its Result destination is the core task channel. The Slack user `UREVIEWER`
 * maps to the task's member.
 */
export async function seedSlackReviewFixture(
  db: AppDb,
  options: {
    provider?: boolean;
    proposal?: boolean;
    privateOrigin?: boolean;
    publicChannelId?: string;
    prepareProposalRefs?: (
      task: ScaffoldResult,
      slack: SlackIntegrationFixture,
    ) => Promise<string[]>;
  } = {},
) {
  process.env.UNC_PUBLIC_URL = REVIEW_PUBLIC_ORIGIN;
  const base = await revisionResultFixture(db);
  const { task } = base;
  const publicChannelId = options.publicChannelId ?? "C_REVIEW";
  const reviewChannelId = options.privateOrigin ? "D_REVIEW" : publicChannelId;
  const slack = await seedSlackIntegration(db, task);
  const coreFake = createFakeSlackClient({
    trackPostedMessages: true,
    members: { [publicChannelId]: [REVIEWER_SLACK_USER] },
    authTest: {
      team_id: slack.integration.externalWorkspaceId,
      user_id: slack.integration.botUserId,
    },
    users: {
      [REVIEWER_SLACK_USER]: {
        id: REVIEWER_SLACK_USER,
        team_id: slack.integration.externalWorkspaceId,
        name: "reviewer",
        deleted: false,
        is_bot: false,
      },
    },
  });
  setSlackRoutingClientFactory(() => coreFake);
  await db.insert(taskChannels).values({
    taskId: task.taskId,
    provider: "slack",
    kind: options.privateOrigin ? "dm" : "thread",
    logicalKey: "slack:review",
    ...(options.privateOrigin ? { privacy: "private" as const, ownerUserId: task.userId } : {}),
    coordinates: {
      installationId: slack.integration.id,
      channel: reviewChannelId,
      ...(options.privateOrigin ? { ownerProviderUserId: REVIEWER_SLACK_USER } : {}),
      thread_ts: "1700000000.000001",
    },
    accessRevision: slack.integration.accessRevision,
    bindingRevision: slack.binding.bindingRevision,
  });
  await db
    .update(tasks)
    .set({
      integrationOriginChannelKey: "slack:review",
      automaticResultChannelKey: "slack:review",
    })
    .where(eq(tasks.id, task.taskId));
  const include = [base.current.resultRef];
  if (options.provider === true) {
    const provider = await seedProviderProposal(db, task, task, slack, 1, {
      body: "## Proposed 1\n\nChanged 1.",
    });
    include.push(provider.resultRef);
  } else if (options.proposal !== false) {
    const session = buildMcpSession(task, "coordinator");
    const proposal = await createDocumentProposal(
      db,
      session,
      {
        title: "Launch notes",
        kind: "general",
        body: "# Launch notes\n\nReviewed content.",
        rationale: "Record the launch notes.",
      },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    include.push(proposal.result_ref);
  }
  if (options.prepareProposalRefs)
    include.push(...(await options.prepareProposalRefs(task, slack)));
  const submitted = await commitResultSubmission(db, {
    taskId: task.taskId,
    projectId: task.projectId,
    coordinatorAgentId: task.coordinator.id,
    executionGeneration: 0,
    expectedCycle: 1,
    request: { commandId: "slack-review-submit", summary: "Review the documents", include },
    repository: null,
  });
  const [projection] = await db
    .select()
    .from(slackResultCardProjections)
    .where(eq(slackResultCardProjections.attemptId, submitted.attemptId));
  if (!projection) throw new Error("Result card was not armed");
  await seedExternalIdentity(db, task, { externalUserId: REVIEWER_SLACK_USER });
  return {
    ...base,
    privateOrigin: options.privateOrigin === true,
    publicChannelId,
    reviewChannelId,
    slack,
    coreFake,
    submitted,
    card: { ...projection, frozenTaskRefId: projection.channelId },
  };
}

export type SlackReviewFixture = Awaited<ReturnType<typeof seedSlackReviewFixture>>;

/** Mint a handle for the fixture's reviewer and return the raw token. */
export async function mintReviewToken(db: AppDb, fixture: SlackReviewFixture): Promise<string> {
  const minted = await mintSlackReviewCapability(db, {
    integration: fixture.slack.integration,
    slackUserId: REVIEWER_SLACK_USER,
    cardId: fixture.card.id,
  });
  if (minted.kind !== "minted") throw new Error(`capability not minted: ${minted.kind}`);
  const token = new URL(minted.url).pathname.split("/").pop();
  if (!token) throw new Error("capability URL has no token");
  return token;
}

/** Exercise production claim/authority/dispatch/settlement rather than the retired card lane. */
export async function runCoreResultCardPass(db: AppDb): Promise<void> {
  const { createIntegrationOutboxDispatchJob } =
    await import("@/server/integrations/outbound/processor");
  const job = createIntegrationOutboxDispatchJob(db);
  for (const item of await job.claim(db, { limit: 32 })) await job.run(item);
}
