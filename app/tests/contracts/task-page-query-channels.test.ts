import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
// The `typescript` 7 package has no compiler API. `@typescript/typescript6` is
// the TS 6 compiler API, published to run side by side with TS 7.
import ts from "@typescript/typescript6";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../../");
const QUERY_METHODS = new Set(["useQuery", "useSuspenseQuery", "useInfiniteQuery"]);
const UTILITY_METHODS = new Set(["fetch", "prefetch"]);
const REQUIRED_WRAPPERS = [
  "useNormalizedTaskSnapshot",
  "useTaskEntity",
  "useTaskHeavySlices",
  "useTaskResultView",
] as const;
const QUERY_CALL_OWNERS: Readonly<Record<string, string>> = {};

type QueryChannel =
  | { category: "task-channel"; mechanism: "actions" | "entity" | `lazy-slice:${string}` }
  | { category: "exact-immutable"; reason: string }
  | { category: "resource-live"; refresh: readonly string[] }
  | { category: "non-task-resource"; reason: string };

const entity = { category: "task-channel", mechanism: "entity" } as const;
const actions = { category: "task-channel", mechanism: "actions" } as const;
const lazySlice = (name: string): QueryChannel => ({
  category: "task-channel",
  mechanism: `lazy-slice:${name}`,
});
const immutable = (reason: string): QueryChannel => ({ category: "exact-immutable", reason });
const live = (...refresh: string[]): QueryChannel => ({ category: "resource-live", refresh });
const resource = (reason: string): QueryChannel => ({ category: "non-task-resource", reason });

/**
 * Every query issued by client source has an explicit consistency contract.
 * Keep the refresh labels concrete: they identify the frame slice, user signal,
 * timer, or local owner responsible for changing an already-open view.
 */
const QUERY_CHANNELS = {
  "accountGitPat.get": live(
    "repositoryCoverageChanged for this PAT and projectDeletionChanged for affected grants and remotes.",
    "Token detail refetches on open, confirms after local writes and retries, and refetches on /ws/user reconnect.",
  ),
  "accountGitPat.list": live(
    "repositoryCoverageChanged for PAT writes in this account.",
    "Integrations updates or invalidates the account list after local token changes; /ws/user reconnect refetches it.",
  ),
  "accountGitPat.previewImpact": resource(
    "Access and repository editors fetch fresh impact for each proposed selection before confirmation.",
  ),
  "accountGithubApp.installStatus": resource(
    "Onboarding and installation settings refetch on remount after create, link and install redirects.",
  ),
  "accountGithubApp.listAvailableInstallations": resource(
    "Connect settings and onboarding refetch on mount and Retry, then invalidate after connecting an installation.",
  ),
  "auth.resolveSelfHostedGitlab": resource(
    "The login form fetches the provider for each submitted organization and host.",
  ),
  "instanceAdmin.githubApp.get": resource(
    "Onboarding and instance GitHub App settings fetch configuration on mount; removing the App invalidates it.",
  ),
  "instanceAdmin.privateForgeHosts.get": resource(
    "Private GitLab hosts settings fetches on mount and updates the exact query cache from the instanceAdmin.privateForgeHosts.set response.",
  ),
  "instanceAdmin.status": resource("The account settings modal enables this query on open."),
  "instanceAdmin.telemetry.get": resource(
    "Read-only telemetry status is fetched when the unc cloud tab opens.",
  ),
  "linkedAccounts.forgeLinkAvailability": resource(
    "Onboarding enables this query when the PAT source is active and changes its key with the account or typed repository URL.",
  ),
  "linkedAccounts.list": resource(
    "Linked account settings invalidate after unlink and password changes; cloud Re-register and billing reauth also invalidate the list, and OAuth returns remount the settings.",
  ),
  "projectRemotes.coverage": live(
    "Repository forms re-key by URL and refetch on mount, focus, Retry and verification denial.",
    "Without a user socket, onboarding refreshes on GitLab bot setup, GitHub App return, successful Connect in the existing-installation chooser and browser connectivity recovery.",
    "projectListChanged and /ws/user reconnect cover both scopes; repositoryCoverageChanged refreshes New Project for the account.",
    "Remote write settlement and ordinary projectChanged refresh only project-scoped URLs, not New Project.",
  ),
  "projectRemotes.get": live(
    "Remote settings settle writes by invalidation or a confirmed readback for the project.",
    "projectChanged, projectListChanged and /ws/user reconnect",
  ),
  "projectRemotes.list": live(
    "Project creation and remote write settlement invalidate the account list.",
    "projectChanged, projectListChanged and /ws/user reconnect",
  ),
  "projectRemotes.hookStatus": live(
    "Webhook actions and Check again publish the confirmed remote status.",
    "Ordinary projectChanged, projectListChanged, runtimeChanged, workflowChanged, roleChanged and /ws/user reconnect",
  ),
  "projectRemotes.forgeAutomation": live(
    "Forge actions invalidate account peers and confirm the selected remote's status.",
    "Ordinary projectChanged, projectListChanged, runtimeChanged, workflowChanged, roleChanged and /ws/user reconnect",
  ),
  "projectRemotes.removalPreflight": live(
    "The dialog checks on open, recovery and Check again; only retiring rows watch ordinary projectChanged and projectListChanged.",
    "/ws/user reconnect rechecks open retiring rows through the dialog session.",
  ),
  // Remove with the last procedure-selection caller at activation.
  "account.listDeletionOutcomes": resource("Account settings fetch deletion outcomes on mount."),
  "project.listDeletionOutcomes": resource(
    "Organization project settings fetch deletion outcomes on mount.",
  ),
  "outgoingWebhooks.list": resource(
    "Webhook settings invalidate the list after endpoint mutations.",
  ),
  "loop.list": live(
    "loopChanged",
    "Loop settings and editor mutations invalidate the list; Retry refetches it.",
  ),
  "loop.get": live("loopChanged", "Loop editor mutation outcomes invalidate the exact loop."),
  "loop.triggerCatalog": resource("Loop settings and editor fetch the provider catalog on mount."),
  "loop.listDestinations": resource(
    "Loop editor/settings query destinations; webhook mutations invalidate them.",
  ),
  "loop.listConnections": resource("Loop editor fetches connections for the selected provider."),
  "loop.previewSchedule": resource("Schedule inputs change the preview query key."),
  "loop.listProjectForgeEvents": live(
    "Project Forge Events polls every 10 seconds; Retry refetches.",
  ),
  "loop.listEvents": live("Loop Events polls every 10 seconds."),
  "integrationOutbox.listForLoop": live("Loop Events polls every 10 seconds; Retry refetches."),
  "account.hostedKbs": resource(
    "CreateOrgForm fetches immutable deployment custody availability when its settings subview mounts.",
  ),
  "account.kbsStatus": resource(
    "KbsSettingsPanel invalidates the account status after registerKbsKey/retryHostedKey; useKbsKeyPending changes its query key with the selected account and refetches on mount/focus.",
  ),
  "account.getBySlug": resource("Account selection and settings own their refetches."),
  "account.listMine": resource("Account selection and settings own their refetches."),
  "account.publicKey": resource(
    "Repository create, attach and replacement, SSH push, and MCP settings fetch the key before sealing each credential submission.",
  ),
  "account.previewSlackTeardown": resource("A settings confirmation fetches this on demand."),
  "analytics.firstEventAt": resource("The analytics panel owns this report query."),
  "analytics.memoryOverview": resource("The analytics panel owns this report query."),
  "analytics.memoryPerMemory": resource("The analytics panel owns this report query."),
  "analytics.tokenUsage": resource("The analytics panel owns this report query."),
  "analytics.tokenUsageSeries": resource("The analytics panel owns this report query."),
  "analytics.userFirstEventAt": resource("The analytics panel owns this report query."),
  "analytics.userTokenUsage": resource("The analytics panel owns this report query."),
  "analytics.userTokenUsageSeries": resource("The analytics panel owns this report query."),
  "bootstrap.status": resource("Onboarding owns this query."),
  "diff.getSnapshotContent": immutable("The input names an immutable snapshot, file and side."),
  "diff.getFileDiff": immutable("The input names exact before and after repository objects."),
  "diff.getScopeDiff": immutable("The input names an exact diff scope and commit."),
  "directory.checkBindingPair": resource(
    "Slack binding rows fetch this advisory pair check on demand at routing dispatch.",
  ),
  "directory.getAccountIntegration": live(
    "runtimeChanged (binding runtime names)",
    "Integration settings mutations invalidate it.",
  ),
  "directory.integrationCapabilities": resource("Project roster settings own this query."),
  "directory.listAccountIntegrations": resource("Integration settings own this query."),
  "directory.listIdentities": resource("Slack identity settings own this query."),
  "directory.listProjectIntegrations": live(
    "runtimeChanged (binding runtime names)",
    "Project Slack and integration settings mutations invalidate it.",
  ),
  "directory.listProjectMembers": resource("Project roster settings own this query."),
  "directory.lookupExternalUser": resource("Slack identity settings fetch this on demand."),
  "directory.previewIntegrationAccess": resource("Integration settings fetch this on demand."),
  "document.diff": immutable("The input names two exact document revisions."),
  "document.get": resource("The document editor owns document revision changes."),
  "document.groupCounts": live("documentChanged"),
  "document.kinds": live("documentChanged"),
  "document.list": resource("The document sidebar owns document collection changes."),
  "document.listAttachable": live("documentChanged"),
  "document.proposalContext": resource("The link interceptor fetches proposal context on demand."),
  "document.revision": immutable("The input names an exact document revision."),
  "document.revisions": resource("The document editor owns revision history changes."),
  "document.revisionRef": resource(
    "ProseInput paste conversion fetches the revision ref on demand.",
  ),
  "externalFailure.listForProject": live("noticesChanged", "external failure Retry invalidation"),
  "externalFailure.listForIntegration": live(
    "noticesChanged",
    "external failure Retry invalidation",
  ),
  "invitation.list": resource("Organization settings own invitation changes."),
  "member.list": resource("Account and project membership views own this query."),
  "memory.changelog": live("memoryChanged", "memory editor local writes"),
  "memory.taskChanges": live(
    "memoryChanged stage/application and direct-write publication",
    "results lazy slice (memory effects)",
    "resolution mutation invalidation",
  ),
  "memory.taskChangeSummaries": live(
    "memoryChanged stage/application and direct-write publication",
    "results lazy slice (memory effects)",
  ),
  "memory.concepts": resource("The memory graph owns this query."),
  "memory.descriptionsBySeqs": live(
    "projectMemoryChanged",
    "/ws/user registration refresh on first connect and reconnect",
  ),
  "memory.embeddingStats": resource("Memory calibration owns this report query."),
  "memory.embeddingStatus": resource("Memory calibration owns this report query."),
  "memory.get": resource("Memory settings fetch this on demand."),
  "memory.getBySeq": resource("Memory drawers own this query."),
  "memory.getStage": live("memoryChanged stage/application publication"),
  "memory.getSettings": resource("Memory calibration owns this query."),
  "memory.graph": resource("Memory settings own the graph query."),
  "memory.kinds": resource("Memory settings own kind changes."),
  "memory.list": resource("Memory settings own collection changes."),
  "memory.searchAsAgent": resource("The memory link drawer owns this search."),
  "mention.forgeItems": resource(
    "The mention popover fetches forge item suggestions from the provider on open and per query.",
  ),
  "mention.tasks": resource("The mention popover fetches task suggestions on open and per query."),
  "mention.wireframes": resource(
    "The mention popover fetches wireframe suggestions on open and per query.",
  ),
  "notifications.list": live(
    "/ws/user notificationsChanged account snapshots",
    "notification-card-store per-account issuedAt ordering",
    "/ws/user reconnect refetch",
  ),
  "project.artifactViewer": live("projectChanged"),
  "project.checkBranchExists": resource("The branch picker owns this availability check."),
  "project.get": live("projectChanged"),
  "project.getResultView": live("TaskEntityChanged:results", "projectChanged slug refs"),
  "project.list": live("projectChanged"),
  "project.managerHome": live(
    "taskListChanged",
    "memoryChanged",
    "documentChanged",
    "workflowChanged",
    "roleChanged",
    "projectChanged",
  ),
  "project.listForAccount": live("projectChanged"),
  "project.listLinks": live("projectChanged", "projectListChanged for deleted link targets"),
  "project.listRepoFiles": live("projectChanged for implicit repository refs"),
  "project.previewSlackTeardown": resource("A settings confirmation fetches this on demand."),
  "project.resolveRoute": live("projectChanged slug migration"),
  "project.resolveUncRef": resource("The reference drawer resolves each opened reference."),
  "playbook.list": resource(
    "The playbook catalog ships with the app; the project form fetches it for the chosen repository connection.",
  ),
  "playbook.listForProject": live("projectChanged for repository eligibility"),
  "pushSubscriptions.getPrefs": resource("Notification settings own this query."),
  "pushSubscriptions.getPublicKey": resource("Push registration owns this query."),
  "pushSubscriptions.listDevices": resource("Notification settings own this query."),
  "role.get": live("roleChanged"),
  "role.list": live("roleChanged"),
  "rules.getPollSettings": resource("Project rule settings own this query."),
  "rules.listCommandDenials": resource("Project rule settings own this query."),
  "rules.listProjectModels": live("projectModelChanged"),
  "rules.listPromptRules": live("promptRuleChanged"),
  "runtime.authSealingKey": resource(
    "OpenCode authentication fetches the key before sealing each credential submission.",
  ),
  "runtime.envSealingKey": resource(
    "Codex API-key recovery and the runtime environment editor fetch the key before sealing each submission.",
  ),
  "runtime.slotUsage": live(
    "runtimeChanged",
    "Agent slot tooltip reads with staleTime:0 on each hover/remount.",
  ),
  "runtime.list": live("runtimeChanged"),
  "runtime.listDedicatedToMe": live("runtimeChanged"),
  "runtime.listForAccount": live("runtimeChanged"),
  "runtime.listForProject": live("runtimeChanged"),
  "runtime.agentAuthAvailability": resource("Agent authentication owns this query."),
  "runtime.opencodeProviders": resource("OpenCode authentication owns this query."),
  "runtime.repositoryStatus": live("5-second repository setup availability poll"),
  "runtime.searchToolchainRegistry": resource(
    "The toolchain editor queries the build-time registry snapshot when the picker opens or its debounced search changes, and on edit for the saved tool's backend. No task-page invalidation applies.",
  ),
  "runtimePref.get": resource("Runtime selection owns this preference query."),
  "search.everything": live("taskListChanged", "documentChanged"),
  "search.taskGroups": live("taskListChanged reconnect reconciliation"),
  "sidebarFold.list": live("taskLabelChanged", "local fold writes"),
  "task.actions": actions,
  "task.agentCommandAttempts": lazySlice("agents"),
  // Status, usage and goal execution are patched in place from a frame's `agentPatch`.
  "task.agentSlice": lazySlice("agents"),
  "task.artifactSlice": lazySlice("artifacts"),
  "task.sidebarSources": live("taskListChanged", "loopChanged", "/ws/user reconnect refetch"),
  "task.countDone": live("taskListChanged", "/ws/user reconnect refetch"),
  "task.documentsSlice": lazySlice("documents"),
  "task.entity": entity,
  "task.externalConversationLink": resource(
    "The conversation link is fetched for an explicit task.",
  ),
  "task.findingDecisionCards": lazySlice("findings"),
  "task.get": resource(
    "The sidebar's cross-project move fetches its source once per drop with staleTime 0; no view renders it.",
  ),
  "task.getValidationTarget": lazySlice("validationTargets"),
  "task.goalSlice": lazySlice("goal"),
  "task.childrenSlice": lazySlice("children"),
  "task.joinableRolesSlice": lazySlice("joinableRoles"),
  "task.goalBacklog": live("taskListChanged"),
  "task.list": live("taskListChanged", "TaskEntityChanged entity overlay"),
  "task.listCardChanges": live("taskListChanged reconnect reconciliation"),
  "task.listDone": live(
    "taskListChanged",
    "/ws/user reconnect refetch",
    "TaskEntityChanged entity overlay",
  ),
  "task.loadPreviousSession": resource("The chat view fetches an explicit prior session."),
  "task.planSlice": lazySlice("plans"),
  "task.projectSetupSlice": lazySlice("projectSetup"),
  "task.repositorySetup": live(
    "A newer card revision invalidates the task's setup; the editor rechecks on conflict, Retry and before guarded actions.",
    "projectChanged resets the project's reads (identity conflict only invalidates); projectListChanged and /ws/user reconnect reset all.",
  ),
  "task.relatedChain": resource(
    "Related-chain views fetch this when the loaded task rows miss an ancestor.",
  ),
  "task.resultSlice": lazySlice("results"),
  "task.runtimeSlice": lazySlice("runtime"),
  "task.slackMentionNames": resource(
    "Slack-name hydration owns this query; an unnamed id re-asks on a bounded 15s timer.",
  ),
  "task.snapshot": entity,
  "task.taskMetaSlice": lazySlice("taskMeta or rollover"),
  "task.channels.list": lazySlice("taskMeta"),
  "task.todoSlice": lazySlice("todos"),
  "task.uncoverSlice": lazySlice("uncover"),
  "task.validationSlice": lazySlice("validation"),
  "taskLabel.list": live("taskLabelChanged"),
  "taskSeen.list": resource("The task page marks a draft seen and patches this cache."),
  "tokens.list": resource("Client-token settings own this query."),
  "uncCloud.admin.status": resource(
    "Instance cloud settings polls every 10s after a successful read and invalidates after Refresh capabilities or Re-register.",
  ),
  "uncCloud.billing": resource(
    "The Add cloud runtime stub fetches billing for the selected account on open; unlink and Re-register invalidate it.",
  ),
  "uncCloud.status": resource(
    "Organization Runtimes fetches cloud status for the selected account on mount; unlink, Re-register, and billing reauth invalidate it.",
  ),
  "uncover.entry": resource(
    "The bug report dialog refetches on every open and after a write refusal that changes availability.",
  ),
  "uncover.me": resource(
    "Preferences reads the current activity page; reports, votes and retractions invalidate it.",
  ),
  "uncover.search": resource("The bug report dialog owns the search keyed by debounced text."),
  "uncover.links": resource(
    "The Uncover sidebar section, the drawer and the bug report dialog read the viewer's unc.sh links; they change only with the account link.",
  ),
  "uncover.browse": resource(
    "The uncover search drawer reads a page keyed by ref, query and skip on open; it is never kept.",
  ),
  "uncover.read": resource(
    "The uncover drawer reads a topic page keyed by ref and skip on open; a retract invalidates it.",
  ),
  "upNext.list": live("taskListChanged"),
  "upload.list": resource("The mention popover owns upload changes."),
  "upload.viewer": live("projectChanged", "projectListChanged", "repository reconnect reset"),
  "user.getSelf": resource("Account settings own this query."),
  "user.listProjectGitEmails": live(
    "projectListChanged, including organization renames",
    "Override saves and organization rename mutations invalidate the list locally.",
  ),
  "wireframe.get": immutable("The input names an exact wireframe revision."),
  "wireframe.listRevisions": resource("The wireframe dialog owns revision changes."),
  "wireframe.listUnattached": resource("The composer add menu owns this query."),
  "workflow.childConfigs": live("workflowChanged", "roleChanged", "projectChanged"),
  "workflow.get": live("workflowChanged", "roleChanged"),
  "workflow.list": live("workflowChanged", "roleChanged"),
  "workflow.matrix": live("workflowChanged", "roleChanged"),
  "wrapper.useNormalizedTaskSnapshot": entity,
  "wrapper.useTaskEntity": entity,
  "wrapper.useTaskHeavySlices": lazySlice("requested slices"),
  "wrapper.useTaskResultView": lazySlice("results"),
} as const satisfies Record<string, QueryChannel>;

interface QueryUse {
  key: string;
  file: string;
  line: number;
}

function propertyChain(node: ts.Expression): string[] {
  const names: string[] = [];
  let current = node;
  while (ts.isPropertyAccessExpression(current)) {
    names.unshift(current.name.text);
    current = current.expression;
  }
  if (ts.isIdentifier(current)) names.unshift(current.text);
  return names;
}

function queryKey(node: ts.CallExpression): string | undefined {
  const chain = propertyChain(node.expression);
  const method = chain.at(-1) ?? "";
  if (chain.length >= 4 && chain[0] === "trpc" && QUERY_METHODS.has(method)) {
    return chain.slice(1, -1).join(".");
  }
  if (chain.length >= 4 && chain[0] === "utils" && UTILITY_METHODS.has(method)) {
    return chain.slice(1, -1).join(".");
  }
  if (chain.length >= 5 && chain[0] === "utils" && chain[1] === "client" && method === "query") {
    return chain.slice(2, -1).join(".");
  }
  if (chain.length === 1 && REQUIRED_WRAPPERS.includes(chain[0] as never)) {
    return `wrapper.${chain[0]}`;
  }
  return undefined;
}

function inspectSource(sourceText: string, file: string): QueryUse[] {
  const source = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const uses: QueryUse[] = [];
  /** Names `trpc.useQueries` callbacks give the client they build their queries from. */
  const builders = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const chain = propertyChain(node.expression);
      const [build] = node.arguments;
      if (chain.join(".") === "trpc.useQueries" && build && ts.isArrowFunction(build)) {
        const name = build.parameters[0]?.name.getText(source) ?? "";
        builders.add(name);
        ts.forEachChild(node, visit);
        builders.delete(name);
        return;
      }
      const key = builders.has(chain[0] ?? "") ? chain.slice(1).join(".") : queryKey(node);
      if (key !== undefined) {
        uses.push({
          key,
          file,
          line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return uses;
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(absolute);
    return /\.tsx?$/.test(entry.name) ? [absolute] : [];
  });
}

function inspectClientQueries(): QueryUse[] {
  const sourceRoot = path.join(ROOT, "src");
  return sourceFiles(sourceRoot).flatMap((file) =>
    inspectSource(readFileSync(file, "utf8"), path.relative(ROOT, file)),
  );
}

function unclassified(uses: readonly QueryUse[]): QueryUse[] {
  return uses.filter((use) => {
    if (!(use.key in QUERY_CHANNELS)) return true;
    const owner = QUERY_CALL_OWNERS[use.key];
    return owner !== undefined && use.file !== owner;
  });
}

describe("task-page query consistency channels", () => {
  it("classifies every client query and required task wrapper", () => {
    const uses = inspectClientQueries();
    expect(
      unclassified(uses),
      "Each query needs a consistency classification with its concrete refresh owner.",
    ).toEqual([]);

    const discovered = new Set(uses.map((use) => use.key));
    const stale = Object.keys(QUERY_CHANNELS).filter((key) => !discovered.has(key));
    expect(stale, "Delete classifications after their last query call is removed.").toEqual([]);
  });

  it("rejects an unclassified hook query in any namespace", () => {
    const uses = inspectSource(
      "const query = trpc.arbitrary.unmapped.useSuspenseQuery({});",
      "fixture.tsx",
    );
    expect(unclassified(uses)).toEqual([
      { key: "arbitrary.unmapped", file: "fixture.tsx", line: 1 },
    ]);
  });

  it("rejects an unclassified imperative client query in any namespace", () => {
    const uses = inspectSource(
      "const value = await utils.client.arbitrary.unmapped.query({});",
      "fixture.ts",
    );
    expect(unclassified(uses)).toEqual([
      { key: "arbitrary.unmapped", file: "fixture.ts", line: 1 },
    ]);
  });

  it("rejects an unclassified query built for useQueries", () => {
    const uses = inspectSource(
      "trpc.useQueries((t) => ids.map((id) => t.arbitrary.unmapped({ id })));",
      "fixture.ts",
    );
    expect(unclassified(uses)).toEqual([
      { key: "arbitrary.unmapped", file: "fixture.ts", line: 1 },
    ]);
  });

  it("preserves nested router paths for hooks and imperative queries", () => {
    const uses = inspectSource(
      [
        "trpc.arbitrary.nested.read.useQuery();",
        "utils.arbitrary.nested.prefetched.prefetch();",
        "utils.client.arbitrary.nested.imperative.query();",
      ].join("\n"),
      "fixture.ts",
    );
    expect(unclassified(uses)).toEqual([
      { key: "arbitrary.nested.read", file: "fixture.ts", line: 1 },
      { key: "arbitrary.nested.prefetched", file: "fixture.ts", line: 2 },
      { key: "arbitrary.nested.imperative", file: "fixture.ts", line: 3 },
    ]);
  });
});
