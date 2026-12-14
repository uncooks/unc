import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSlackDueWorkOnce, SLACK_DUE_WORK_LANES } from "@/server/integrations/slack/due-work";
import { registeredDueWorkJobs } from "@/server/scheduler/due-work";
import { registerSchedulerDueWorkJobs } from "@/server/scheduler/due-work-jobs";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";

const expectedSlackLanes: string[] = [
  "slack-roster-scan",
  "slack-identity-claim-expiry",
  "slack-review-capability-expiry",
  "slack-binding-teardown",
  "slack-installation-teardown",
  "slack-result-card-projection-refresh",
  "slack-canvas-import",
  "slack-canvas-sync-drain",
  "slack-canvas-binding-work",
  "slack-canvas-pull",
];
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let unregister: (() => void) | undefined;
beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("UNC_PUBLIC_URL", "https://unc.example");
  vi.stubEnv("E2E_DB", undefined);
  vi.stubEnv("CANVAS_MIRROR_SWEEPER_DISABLED", undefined);
  ({ db, pglite } = await createTestDatabase());
});
afterEach(async () => {
  unregister?.();
  await destroyTestDatabase(pglite);
  vi.unstubAllEnvs();
});
it("installs Slack registrations through the scheduler and removes them on disposal", async () => {
  unregister = registerSchedulerDueWorkJobs(db);
  await settleRegistrationImports();
  const slack = registeredDueWorkJobs().filter(
    (name) => name.startsWith("slack-") && name !== "slack-handoff-card-repair",
  );
  expect(slack.sort()).toEqual([...expectedSlackLanes].sort());
  expect(registeredDueWorkJobs()).toContain("web-push");
  for (const owner of ["integration-inbox-retention", "integration-outbox-retention"])
    expect(registeredDueWorkJobs().filter((name) => name === owner)).toHaveLength(1);
  expect(slack).toHaveLength(expectedSlackLanes.length);
  unregister();
  expect(registeredDueWorkJobs()).toEqual([]);
});

async function settleRegistrationImports() {
  // Registration starts handler imports. Finish them before tearing down the test environment.
  await Promise.all([
    import("@/server/engine/followup-repair"),
    import("@/server/engine/goal-bridge"),
    import("@/server/engine/validation-cancellation-repair"),

    import("@/server/engine/review-notify"),
    import("@/server/notifications/task-condition-reconciliation"),
    import("@/server/engine/poll-guardrails"),
    import("@/server/notifications/push-sender"),
    import("@/server/engine/results/input-invalidation-intents"),
    import("@/server/engine/git-push-requests"),
    import("@/server/engine/stranded-agents"),
    import("@/server/task-state/effects/dispatcher"),
    import("@/server/task-state/effects/claim"),
    import("@/server/task-state/effects/recovery"),
  ]);
}

it.each([
  { nodeEnv: "test", e2eDb: undefined },
  { nodeEnv: "production", e2eDb: "pglite" },
])("leaves Slack fixture polling explicit under $nodeEnv/$e2eDb", async ({ nodeEnv, e2eDb }) => {
  vi.stubEnv("NODE_ENV", nodeEnv);
  vi.stubEnv("E2E_DB", e2eDb);
  unregister = registerSchedulerDueWorkJobs(db);
  await settleRegistrationImports();
  expect(
    registeredDueWorkJobs().filter(
      (name) => name.startsWith("slack-") && name !== "slack-handoff-card-repair",
    ),
  ).toEqual([]);
  expect(registeredDueWorkJobs()).toContain("web-push");
});

it("drives every Slack lane explicitly without installing background registrations", async () => {
  vi.stubEnv("NODE_ENV", "test");
  expect([...SLACK_DUE_WORK_LANES].sort()).toEqual([...expectedSlackLanes].sort());
  for (const lane of SLACK_DUE_WORK_LANES)
    expect(await runSlackDueWorkOnce(db, lane, { limit: 1 })).toBe(0);
  expect(registeredDueWorkJobs()).toEqual([]);
});

it("leaves Canvas mirroring and pull disabled while keeping import polling", async () => {
  vi.stubEnv("CANVAS_MIRROR_SWEEPER_DISABLED", "true");
  unregister = registerSchedulerDueWorkJobs(db);
  await settleRegistrationImports();
  expect(registeredDueWorkJobs().filter((name) => name.startsWith("slack-canvas-"))).toEqual([
    "slack-canvas-import",
  ]);
});
