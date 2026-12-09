import { expect, test } from "@playwright/test";
import { gotoResolved } from "./helpers/nav";
import { loginViaApi } from "./helpers/login";
import { seedScenario } from "./helpers/scenario";

test("one declarative scenario seeds resolvable control-plane prerequisites", async ({ page }) => {
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error("Playwright baseURL is not set");
  const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  const seeded = await seedScenario(baseURL, {
    user: {
      email: `pw-scenario-${unique}@example.com`,
      password: "password12345",
      userHandle: `pwscenario-${unique}`,
      organizationHandle: `scenario-e2e-${unique}`,
    },
    slug: `scenario-${unique}`,
    roles: [
      {
        name: "Coordinator",
        description: "Coordinates the scripted scenario",
        systemPrompt: "Coordinate the scripted scenario.",
        adapter: "opencode",
        model: "scripted/coordinator",
      },
    ],
    workflow: {
      name: "Scripted",
      coordinatorRole: "Coordinator",
      roleNames: [],
    },
    memoryKinds: [{ name: "behavior", description: "Behavioral scenario facts" }],
    documentKinds: [{ name: "brief", description: "Behavioral scenario briefs" }],
    documents: [{ title: "Scenario brief", kind: "brief", body: "Open the seeded task." }],
    memories: [
      {
        kind: "behavior",
        description: "scenarioseedbrowser marker",
        content: "The browser opens the task created by the scenario helper.",
      },
    ],
    tasks: [
      {
        slug: "seeded-task",
        title: "Seeded behavioral task",
        content: "This task came from one declarative scenario.",
        deliverable: "answer",
        requirePlanApproval: false,
      },
    ],
  });

  expect(
    (await seeded.client.project.list.query()).some((project) => project.id === seeded.projectId),
  ).toBe(true);
  await expect(
    seeded.client.role.get.query({ projectId: seeded.projectId, id: seeded.managerRoleId }),
  ).resolves.toMatchObject({ id: seeded.managerRoleId });
  for (const id of Object.values(seeded.roleIds)) {
    await expect(
      seeded.client.role.get.query({ projectId: seeded.projectId, id }),
    ).resolves.toMatchObject({ id });
  }
  await expect(
    seeded.client.workflow.get.query({ projectId: seeded.projectId, id: seeded.workflowId }),
  ).resolves.toMatchObject({ id: seeded.workflowId });
  expect(
    new Set(
      (await seeded.client.memory.kinds.query({ projectId: seeded.projectId })).map((r) => r.id),
    ),
  ).toEqual(new Set(Object.values(seeded.memoryKindIds)));
  expect(
    new Set(
      (await seeded.client.document.kinds.query({ projectId: seeded.projectId })).map((r) => r.id),
    ),
  ).toEqual(new Set(Object.values(seeded.documentKindIds)));
  for (const id of seeded.documentIds) {
    await expect(
      seeded.client.document.get.query({ projectId: seeded.projectId, documentId: id }),
    ).resolves.toMatchObject({ id });
  }
  for (const id of seeded.memoryIds) {
    await expect(
      seeded.client.memory.get.query({ projectId: seeded.projectId, id }),
    ).resolves.toMatchObject({ id });
  }
  const task = seeded.tasks[0];
  if (!task) throw new Error("Scenario did not create its task");
  await expect(
    seeded.client.task.get.query({ projectId: seeded.projectId, id: task.id }),
  ).resolves.toMatchObject(task);

  await loginViaApi(page, seeded.user);
  await gotoResolved(page, `${baseURL}/api/go/task/${task.id}`);
  await expect(page.locator("body")).toContainText("Seeded behavioral task", { timeout: 20_000 });
});
