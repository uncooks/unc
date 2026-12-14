import { TaskNavigationProvider } from "@/contexts/task-navigation";
import { readOnboarding } from "@/server/onboarding/progress";
import { getDb } from "@/server/db/client";
import { NotificationCardsProvider } from "@/contexts/notification-cards";
import { NotificationAckListener } from "@/components/notification-ack-listener";
import { TaskHistoryTraversalBridge } from "@/components/task-history-traversal-bridge";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { signInRedirectPath } from "@/server/auth/sign-in-redirect";
import { getNoticesCached, getSessionCached, getViewerCached } from "@/server/auth/session";

export const dynamic = "force-dynamic";
import { ConnectionEdge } from "@/components/connection-edge";
import { AppMainInset } from "@/components/app-main-inset";
import { AppSidebarLeft } from "@/components/app-sidebar-left";
import { AppSidebarRight } from "@/components/app-sidebar-right";
import { SidebarProvider, RightSidebarProvider } from "@/components/ui/sidebar";
import { DocumentViewProvider } from "@/contexts/document-view";
import { RouteEntityProvider } from "@/contexts/route-entities";
import { SidebarTaskTreeProvider } from "@/contexts/sidebar-task-tree";
import { TaskUiEventsProvider } from "@/contexts/task-ui-events";
import { UserUiEventsProvider } from "@/contexts/user-ui-events";
import { ViewerProvider } from "@/contexts/viewer";
import { UserPrefsProvider } from "@/contexts/user-prefs";
import { RealtimeShutdownProvider } from "@/contexts/realtime-shutdown";
import { CommandDraftProvider } from "@/components/command-draft-provider";
import { SignedInCommandOutbox } from "@/components/command-outbox-provider";
import { ClientCacheBootstrap } from "@/components/client-cache-bootstrap";
import { TaskWarmup } from "@/components/task-warmup";
import { AppProviders } from "@/components/app-providers";
import { MemoryLinkProvider } from "@/contexts/memory-link";
import { UncLinkProvider } from "@/contexts/unc-link";
import { UncLinkStack } from "@/components/unc-link-stack";
import {
  DiffDrawerStack,
  DocumentDiffDrawerStack,
  MemoryLinkStack,
  RoleLinkStack,
  WorkflowLinkStack,
} from "@/components/lazy-link-stacks";
import { DiffDrawerProvider } from "@/contexts/diff-drawer";
import { DocumentDiffDrawerProvider } from "@/contexts/document-diff-drawer";
import { RoleLinkProvider } from "@/contexts/role-link";
import { WorkflowLinkProvider } from "@/contexts/workflow-link";
import { SettingsModalProvider } from "@/contexts/settings-modal";
import { PageScopeProvider } from "@/contexts/page-scope";
import { SettingsModalHost } from "@/components/settings/settings-modal-host";
import { ProjectSlugProvider } from "@/contexts/project-slugs";
import { SidebarScopeProvider } from "@/contexts/sidebar-scope";
import { ArtifactDialogProvider } from "@/contexts/artifact-dialog";
import { ChatScrollProvider } from "@/contexts/chat-scroll";
import { DiagramDialogProvider } from "@/components/diagram-dialog";
import { PushNavigationListener } from "@/components/push-navigation-listener";
import { NoticesProvider } from "@/contexts/notices";
import { Toaster } from "@/components/ui/sonner";
import { NoticeShell } from "@/components/notice-shell";
// The stylesheets of the lazily loaded overlays (`preloadShellOverlays`) ship in
// this layout's head so their chunks carry no CSS. Next renders a lazy chunk's
// CSS as a `<link precedence>` at the router root, and React holds the whole
// root commit until it loads. Every update during that hold restarts the
// render.
import "react-diff-view/style/index.css";
import "prism-color-variables/variables.css";
import "@/components/unified-diff-view.css";
import "@/components/wireframe/wireframe.module.css";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await getSessionCached();
  if (!session) {
    redirect(await signInRedirectPath());
  }

  if (await readOnboarding(getDb(), session.user.id)) redirect("/onboarding");

  // Viewer and notices depend only on the session, so the three reads run
  // together.
  //
  // - Cookies: persisted sidebar widths, read server-side so SSR renders the
  //   same `--sidebar-width` the client hydrates with (no hydration mismatch).
  // - Viewer: the read that stamps `<html data-chat-verbose>`, memoized per
  //   request, so hydration here cannot disagree with the attribute. It also
  //   carries the profile, which comes from `users` rather than `session.user`
  //   so that `ViewerProvider` and the tRPC `ctx.session.user` agree on one
  //   source.
  // - Notices: server-computed so the bar, and the height it takes from the
  //   shell, is correct on first paint. Thereafter `/ws/user` owns it: the
  //   socket sends a frame on connect and on every change, and
  //   `NoticesProvider` ignores this prop after mount (see its comment).
  const [cookieStore, viewer, { accountId, notices }] = await Promise.all([
    cookies(),
    getViewerCached(session.user.id),
    getNoticesCached(session.user.id, session.session.id),
  ]);
  const parseWidth = (v: string | undefined): number | undefined => {
    if (!v) return undefined;
    const n = parseInt(v, 10);
    return Number.isNaN(n) ? undefined : n;
  };
  const leftWidth = parseWidth(cookieStore.get("sidebar_left_width")?.value);
  const rightWidth = parseWidth(cookieStore.get("sidebar_right_width")?.value);

  return (
    // Both outer providers depend on the redirect above having guaranteed a
    // session: `ViewerProvider` publishes it so no consumer has to refetch it
    // over the network, and `/ws/user` is only meaningful for a signed-in
    // viewer. `UserUiEventsProvider` wraps everything so `RealtimeStatusIndicator`
    // (inside `AppMainInset`) and the account modal's sign-out can both reach it.
    <ViewerProvider
      value={{
        id: session.user.id,
        name: viewer.name ?? session.user.name,
        email: viewer.email ?? session.user.email,
        image: viewer.image,
      }}
    >
      <UserPrefsProvider
        initial={{
          taskChatMode: viewer.prefs.taskChatMode,
          validationEffort: viewer.prefs.validationEffort,
          submitShortcut: viewer.prefs.submitShortcut,
          uncover: viewer.prefs.uncover,
        }}
      >
        <RealtimeShutdownProvider>
          <ConnectionEdge />
          {/* The shell providers above `ClientCacheBootstrap` run no queries,
              so they render on the server and through the bootstrap wait. The
              gate's skeleton then fills the real sidebar row at the cookie
              widths with the notice band above it, and the providers keep
              their state when the gate opens. Every provider that reads a
              query stays below the gate, which seeds the cache before any
              observer mounts.

              `NoticesProvider` sits above `UserUiEventsProvider` so its socket
              dispatch can reach the notice sink, and above `NoticeShell`,
              which reads the value. `SettingsModalProvider` is above
              `NoticeShell` because the bar's action opens account settings. It
              is pure `useState`/`useCallback`, and `SettingsModalHost` stays a
              descendant. `PageScopeProvider` is above every overlay provider,
              which close when the page changes. */}
          <NoticesProvider initialNotices={notices} accountId={accountId}>
            <PageScopeProvider>
              <SettingsModalProvider>
                <NoticeShell>
                  <SidebarProvider defaultWidth={leftWidth}>
                    <RightSidebarProvider defaultWidth={rightWidth}>
                      <ClientCacheBootstrap userId={session.user.id}>
                        <SignedInCommandOutbox key={session.user.id} userId={session.user.id}>
                          <AppProviders chatVerbose={viewer.prefs.chatVerbose}>
                            <NotificationCardsProvider>
                              <UserUiEventsProvider>
                                {/* The directory is above the route resolver,
                                  which answers the project from it. */}
                                <ProjectSlugProvider>
                                  <SidebarScopeProvider userId={session.user.id}>
                                    <RouteEntityProvider>
                                      <SidebarTaskTreeProvider>
                                        <TaskNavigationProvider>
                                          <TaskUiEventsProvider>
                                            <MemoryLinkProvider>
                                              <UncLinkProvider>
                                                <CommandDraftProvider key={session.user.id}>
                                                  <RoleLinkProvider>
                                                    <WorkflowLinkProvider>
                                                      <DiffDrawerProvider>
                                                        <DocumentDiffDrawerProvider>
                                                          <ArtifactDialogProvider>
                                                            <DiagramDialogProvider>
                                                              <ChatScrollProvider>
                                                                {/* Wraps the inset AND both
                                                  sidebars: a mounted document
                                                  editor publishes here so the
                                                  right sidebar — a SIBLING of
                                                  the page tree — can render its
                                                  metadata without a second,
                                                  canvas-pulling `document.get`. */}
                                                                <DocumentViewProvider>
                                                                  <PushNavigationListener />
                                                                  <TaskWarmup
                                                                    userId={session.user.id}
                                                                  />
                                                                  <NotificationAckListener />
                                                                  <TaskHistoryTraversalBridge />
                                                                  <AppSidebarLeft
                                                                    userName={
                                                                      viewer.name ??
                                                                      session.user.name
                                                                    }
                                                                    userId={session.user.id}
                                                                    userImage={viewer.image}
                                                                  />
                                                                  <AppMainInset>
                                                                    {children}
                                                                  </AppMainInset>
                                                                  <AppSidebarRight />
                                                                  <MemoryLinkStack />
                                                                  <UncLinkStack />
                                                                  <RoleLinkStack />
                                                                  <WorkflowLinkStack />
                                                                  <DiffDrawerStack />
                                                                  <DocumentDiffDrawerStack />
                                                                  <SettingsModalHost />
                                                                </DocumentViewProvider>
                                                              </ChatScrollProvider>
                                                            </DiagramDialogProvider>
                                                          </ArtifactDialogProvider>
                                                        </DocumentDiffDrawerProvider>
                                                      </DiffDrawerProvider>
                                                    </WorkflowLinkProvider>
                                                  </RoleLinkProvider>
                                                </CommandDraftProvider>
                                              </UncLinkProvider>
                                            </MemoryLinkProvider>
                                          </TaskUiEventsProvider>
                                        </TaskNavigationProvider>
                                      </SidebarTaskTreeProvider>
                                    </RouteEntityProvider>
                                  </SidebarScopeProvider>
                                </ProjectSlugProvider>
                              </UserUiEventsProvider>
                            </NotificationCardsProvider>
                          </AppProviders>
                        </SignedInCommandOutbox>
                      </ClientCacheBootstrap>
                    </RightSidebarProvider>
                  </SidebarProvider>
                </NoticeShell>
                {/* Outside the narrow shell's fixed stacking context so feedback
                    paints above body-portalled dialogs. The offsets use the
                    notice height mirrored onto html. */}
                <Toaster
                  richColors
                  position="top-center"
                  offset={{ top: "calc(var(--banner-h, 0px) + 24px)" }}
                  mobileOffset={{ top: "calc(var(--banner-h, 0px) + 16px)" }}
                />
              </SettingsModalProvider>
            </PageScopeProvider>
          </NoticesProvider>
        </RealtimeShutdownProvider>
      </UserPrefsProvider>
    </ViewerProvider>
  );
}
