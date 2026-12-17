import { uncCloudRouter } from "@/server/trpc/routers/unc-cloud";
import { uncoverRouter } from "@/server/trpc/routers/uncover";
import { externalFailureRouter } from "./routers/external-failure";
import { integrationOutboxRouter } from "@/server/trpc/routers/integration-outbox";
import { outgoingWebhooksRouter } from "@/server/trpc/routers/outgoing-webhooks";
import { linkedAccountsRouter } from "@/server/trpc/routers/linked-accounts";
import { authRouter } from "@/server/trpc/routers/auth";
import { accountGithubAppRouter } from "@/server/trpc/routers/account-github-app";
import { accountGitPatRouter } from "@/server/trpc/routers/account-git-pat";
import { accountGitlabBotRouter } from "@/server/trpc/routers/account-gitlab-bot";
import { accountGitlabInstanceRouter } from "@/server/trpc/routers/account-gitlab-instance";
import { loopRouter } from "@/server/trpc/routers/loop";
import { TRPCError } from "@trpc/server";
import { observerAction, runObserverAction } from "@/server/git/observer-scan";
import { protectedProcedure, router } from "@/server/trpc/init";
import { accountRouter } from "@/server/trpc/routers/account";
import { notificationsRouter } from "@/server/trpc/routers/notifications";
import { pushSubscriptionsRouter } from "@/server/trpc/routers/push-subscriptions";
import { previewRouter } from "@/server/trpc/routers/preview";
import { analyticsRouter } from "@/server/trpc/routers/analytics";
import { bootstrapRouter } from "@/server/trpc/routers/bootstrap";
import { diffRouter } from "@/server/trpc/routers/diff";
import { directoryRouter } from "@/server/trpc/routers/directory";
import { documentRouter } from "@/server/trpc/routers/document";
import { e2eRouter } from "@/server/trpc/routers/e2e";
import { instanceAdminRouter } from "@/server/trpc/routers/instance-admin";
import { invitationRouter } from "@/server/trpc/routers/invitation";
import { memberRouter } from "@/server/trpc/routers/member";
import { memoryRouter } from "@/server/trpc/routers/memory";
import { mentionRouter } from "@/server/trpc/routers/mention";
import { projectRouter } from "@/server/trpc/routers/project";
import { accountMcpRouter } from "@/server/trpc/routers/account-mcp";
import { projectTransferRouter } from "@/server/trpc/routers/project-transfer";
import { roleRouter } from "@/server/trpc/routers/role";
import { rulesRouter } from "@/server/trpc/routers/rules";
import { runtimeRouter } from "@/server/trpc/routers/runtime";
import { runtimePrefRouter } from "@/server/trpc/routers/runtime-pref";
import { searchRouter } from "@/server/trpc/routers/search";
import { sidebarFoldRouter } from "@/server/trpc/routers/sidebar-fold";
import { taskRouter } from "@/server/trpc/routers/task";
import { taskLabelRouter } from "@/server/trpc/routers/task-label";
import { playbookRouter } from "@/server/trpc/routers/playbook";
import { taskSeenRouter } from "@/server/trpc/routers/task-seen";
import { tokensRouter } from "@/server/trpc/routers/tokens";
import { upNextRouter } from "@/server/trpc/routers/up-next";
import { imageRouter } from "@/server/trpc/routers/image";
import { uploadRouter } from "@/server/trpc/routers/upload";
import { userRouter } from "@/server/trpc/routers/user";
import { workflowRouter } from "@/server/trpc/routers/workflow";
import { wireframeRouter } from "@/server/trpc/routers/wireframe";
import { remoteCutoverRouter } from "@/server/trpc/routers/remote-cutover";
import type { projectRemotesRouter } from "@/server/trpc/routers/project-remotes";

/** Procedures served over `/api/trpc`. */
const served = {
  externalFailure: externalFailureRouter,
  outgoingWebhooks: outgoingWebhooksRouter,
  loop: loopRouter,
  integrationOutbox: integrationOutboxRouter,
  auth: authRouter,
  linkedAccounts: linkedAccountsRouter,
  uncCloud: uncCloudRouter,
  uncover: uncoverRouter,
  account: accountRouter,
  pushSubscriptions: pushSubscriptionsRouter,
  notifications: notificationsRouter,
  preview: previewRouter,
  analytics: analyticsRouter,
  bootstrap: bootstrapRouter,
  diff: diffRouter,
  directory: directoryRouter,
  document: documentRouter,
  e2e: e2eRouter,
  instanceAdmin: instanceAdminRouter,
  invitation: invitationRouter,
  member: memberRouter,
  mention: mentionRouter,
  user: userRouter,
  project: projectRouter,
  accountMcp: accountMcpRouter,
  accountGithubApp: accountGithubAppRouter,
  accountGitlabBot: accountGitlabBotRouter,
  accountGitPat: accountGitPatRouter,
  reconcileObserver: protectedProcedure.input(observerAction).mutation(async ({ ctx, input }) => {
    try {
      return await runObserverAction(ctx.db, ctx.session.user.id, input);
    } catch {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Observer blocked: check activation, account admin, run, receipt and frozen inventory.",
      });
    }
  }),
  accountGitlabInstance: accountGitlabInstanceRouter,
  projectTransfer: projectTransferRouter,
  role: roleRouter,
  rules: rulesRouter,
  workflow: workflowRouter,
  wireframe: wireframeRouter,
  task: taskRouter,
  taskLabel: taskLabelRouter,
  playbook: playbookRouter,
  taskSeen: taskSeenRouter,
  memory: memoryRouter,
  runtime: runtimeRouter,
  runtimePref: runtimePrefRouter,
  search: searchRouter,
  sidebarFold: sidebarFoldRouter,
  tokens: tokensRouter,
  image: imageRouter,
  upload: uploadRouter,
  upNext: upNextRouter,
  remoteCutover: remoteCutoverRouter,
};

export const appRouter = router(served);

/**
 * Client contract. `projectRemotes` is typed for the client but deliberately
 * not served: it is mounted only at the coordinated offline cutover described
 * in `server/git/remote-coverage.md`. `remoteCutover.surfaces` reports which of
 * its procedures the served router actually exposes.
 */
export type AppRouter = ReturnType<
  typeof router<typeof served & { projectRemotes: typeof projectRemotesRouter }>
>;
