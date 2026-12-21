// Covers RES-07.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  bagRef,
  proposesDocument,
  readsDocument,
  commits,
  editsFiles,
  readsMemories,
  resolvesMemoryConflict,
  responds,
  script,
  submitsPlan,
  submitsResult,
  updatesMemories,
} from "./helpers/agent-script";
import {
  caseMemory,
  memoryChanges,
  memoryClient,
  SHARED_MEMORY,
  STAGED_MEMORY,
  withCaseMemory,
} from "./helpers/behavioral-memory";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { acceptAndMergeResult } from "./helpers/behavioral-review";
import { releaseObservedCommit, required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns, waitForAcceptedResult } from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { connectSlack, liveCanvasDocument, slackScenario } from "./helpers/behavioral-slack";

const CANVAS_BASE = "Retry a transient request.";
const CANVAS_PROPOSED = "Retry a transient request with bounded attempts.";
const CONFLICT = /Your staged memory changes need repair before acceptance\./;
const CURRENT = "Use bounded retries with two attempts.";
const COMBINED =
  "Use bounded retries with three attempts; preserve the shared two-attempt compatibility policy.";

test("RES-07 A staged memory conflict sends the Result back", async ({ page }, info) => {
  test.setTimeout(300_000);
  let slug = "";
  let unique = "";
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (id, provider) => {
        unique = id;
        const scenario = withCaseMemory(slackScenario(id, provider));
        slug = scenario.slug;
        const task = required(scenario.tasks[0], "Task");
        task.requirePlanApproval = false;
        task.validationEffort = "off";
        return scenario;
      },
    },
    async (fixture) => {
      const memory = await caseMemory(fixture);
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const commit = fixture.gate("res-07-commit");
      const repair = fixture.gate("res-07-repair");
      const repaired = fixture.gate("res-07-repaired");
      const provider = required(fixture.provider, "Provider");
      await fixture.boot({ deferNavigation: true });
      const slack = await connectSlack(fixture, { unique });
      const live = await liveCanvasDocument(fixture, slack, {
        title: "Retry checklist",
        paragraphs: [CANVAS_BASE],
      });
      await fixture.seeded.client.document.attach.mutate({
        projectId: fixture.seeded.projectId,
        documentId: live.documentId,
        taskId: fixture.task.id,
        revisionId: live.revisionId,
        role: "dependency",
        agentAccess: "edit",
      });
      const canvasEdits = (await slack.canvas(live.documentId)).calls.canvasesEdit;
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(submitsPlan("# Deliver retry guidance\n\nVerify the retry policy."))
            .on(
              PLAN_APPROVED,
              readsMemories({ queries: [], ids: [memory.seq] }),
              updatesMemories({
                ref: `memory://${String(memory.seq)}`,
                content: STAGED_MEMORY,
                rationale: "Keep verified retry guidance",
              }),
              readsMemories({ queries: [], ids: [memory.seq] }),
              editsFiles({ "src/retry-guidance.ts": "export const retries = 3;\n" }),
              commits("Verify retry guidance", ["src/retry-guidance.ts"]),
              awaitsRelease(commit, { timeoutMs: 120_000 }),
              readsDocument(live.documentRef),
              proposesDocument({
                ref: bagRef("document.ref"),
                body: CANVAS_PROPOSED,
                rationale: "Document the verified retry bound.",
              }),
              submitsResult({
                command_id: "res-07-one",
                summary: "Verified retry policy.",
                include: [bagRef("proposal.result_ref")],
              }),
            )
            .on(
              CONFLICT,
              awaitsRelease(repair, { busy: true, timeoutMs: 120_000 }),
              resolvesMemoryConflict({
                project: slug,
                seq: memory.seq,
                content: COMBINED,
              }),
              awaitsRelease(repaired, { busy: true, timeoutMs: 120_000 }),
              submitsResult({
                command_id: "res-07-two",
                summary: "Combined reusable retry guidance.",
                include: [bagRef("proposal.result_ref")],
              }),
              responds("Memory conflict repaired."),
            ),
        ).build(),
      );
      try {
        await fixture.navigate();
        await fixture.go();
        await releaseObservedCommit(fixture, commit);
        await state.waitForAttempts(1);
        const agentClient = await memoryClient(fixture);
        await test.step("RES-07-Staged-Private", async () => {
          expect(await agentClient.callToolText("get_memory", { id: memory.seq })).toContain(
            STAGED_MEMORY,
          );
          expect(
            await fixture.seeded.client.memory.get.query({
              projectId: fixture.seeded.projectId,
              id: memory.id,
            }),
          ).toMatchObject({ content: SHARED_MEMORY });
          expect(
            (await memoryChanges(fixture)).changes.filter((entry) => entry.source === "stage"),
          ).toContainEqual(expect.objectContaining({ status: "pending", seq: memory.seq }));
          await expect(
            page.locator('[data-testid^="sidebar-memory-"][data-memory-status="pending"]'),
          ).toBeVisible();
          expect(
            (await state.results()).currentResult?.attempts[0]?.items.map((item) => item.type),
          ).not.toContain("memory");
          expect(
            (
              await fixture.seeded.client.memory.list.query({
                projectId: fixture.seeded.projectId,
                query: "bounded retries",
              })
            ).items.map((row) => row.seq),
          ).toContain(memory.seq);
        });
        await fixture.seeded.client.memory.update.mutate({
          projectId: fixture.seeded.projectId,
          id: memory.id,
          content: CURRENT,
        });
        let marker = "",
          token = "";
        await test.step("RES-07-Premerge-Conflict", async () => {
          await acceptAndMergeResult(page);
          await fixture.waitForGate(repair);
          const notice = await observer.waitForPrompt("coordinator", CONFLICT);
          expect(notice.promptText).toContain(`memory://${String(memory.seq)}`);
          expect(notice.promptText).toContain("content:");
          expect(notice.promptText).toContain(
            `$UNC_AGENT_DIR/${slug}/mem/${String(memory.seq)}.md`,
          );
          expect(await observer.prompts("coordinator", CONFLICT)).toHaveLength(1);
          expect((await state.results()).currentResult?.attempts[0]?.state).toBe(
            "changes_requested",
          );
          expect((await state.task())?.taskState.phase).not.toBe("closed");
          expect(
            provider.requests.filter(
              (request) =>
                request.method === "PUT" && /\/merge_requests\/\d+\/merge$/.test(request.path),
            ),
          ).toHaveLength(0);
          expect((await slack.canvas(live.documentId)).blocks).toEqual([CANVAS_BASE]);
          expect((await slack.canvas(live.documentId)).calls.canvasesEdit).toBe(canvasEdits);
          expect(
            (
              await fixture.seeded.client.document.get.query({
                projectId: fixture.seeded.projectId,
                documentId: live.documentId,
              })
            ).version,
          ).toBe(live.version);
          const head = required(
            (await memoryChanges(fixture)).changes
              .filter((entry) => entry.source === "stage")
              .find((head) => head.seq === memory.seq),
            "Conflict head",
          );
          expect(head.status).toBe("conflict");
          const agent = required(
            (await state.agents()).agents.find((agent) => agent.wireName === "coordinator"),
            "Coordinator",
          );
          const root = join(fixture.reposDir, "agents", String(agent.id), slug, "mem");
          marker = await readFile(join(root, `${String(memory.seq)}.md`), "utf8");
          token = (await readFile(join(root, `.${String(memory.seq)}.md.version`), "utf8")).trim();
          expect(marker).toBe(head.conflict?.markerContent);
          expect(marker).toMatch(
            /^<<<<<<< current\n[\s\S]+\n=======\n[\s\S]+\n>>>>>>> proposed\n?$/,
          );
          expect(token).toBe(`s${head.stageId}.${String(head.revision)}`);
          await expect(
            page.locator('[data-testid^="sidebar-memory-"][data-memory-status="conflict"]'),
          ).toBeVisible();
        });
        await test.step("RES-07-Marker-Refused", async () => {
          const before = (await memoryChanges(fixture)).changes.filter(
            (entry) => entry.source === "stage",
          );
          await expect(
            agentClient.callToolText("update_memory", {
              id: memory.seq,
              version: token,
              content: marker,
              rationale: "Resolve staged conflict",
            }),
          ).rejects.toThrow("Resolve memory conflict markers");
          expect(
            (await memoryChanges(fixture)).changes.filter((entry) => entry.source === "stage"),
          ).toEqual(before);
          expect(
            await fixture.seeded.client.memory.get.query({
              projectId: fixture.seeded.projectId,
              id: memory.id,
            }),
          ).toMatchObject({ content: CURRENT });
        });
        await test.step("RES-07-Resolve-Resubmit", async () => {
          await fixture.release(repair);
          await fixture.waitForGate(repaired);
          expect(
            (await memoryChanges(fixture)).changes.filter((entry) => entry.source === "stage"),
          ).toContainEqual(
            expect.objectContaining({ status: "pending", content: COMBINED, seq: memory.seq }),
          );
          await fixture.release(repaired);
          await state.waitForAttempts(2);
        });
        await test.step("RES-07-Apply-On-Accept", async () => {
          await acceptAndMergeResult(page);
          await waitForAcceptedResult(fixture);
          expect(
            await fixture.seeded.client.memory.get.query({
              projectId: fixture.seeded.projectId,
              id: memory.id,
            }),
          ).toMatchObject({ content: COMBINED });
          expect(
            (await memoryChanges(fixture)).changes.filter((entry) => entry.source === "stage"),
          ).toContainEqual(
            expect.objectContaining({
              status: "applied",
              appliedBaseContent: CURRENT,
              appliedContent: COMBINED,
            }),
          );
          await page
            .locator('[data-testid^="sidebar-memory-"][data-memory-status="applied"]')
            .click();
          const drawer = page.getByTestId("memory-change-drawer");
          await expect(drawer.getByTestId("memory-diff-field-content")).toContainText(
            "compatibility policy",
          );
          await expect(drawer.getByRole("button", { name: "Resolve", exact: true })).toHaveCount(0);
          // Applied in this project, the memory is named by its ref.
          await expect(
            drawer.locator('[data-slot="ref-header"]').getByRole("button", { name: "Copy ref" }),
          ).toHaveAttribute("data-copy-ref", `memory://${String(memory.seq)}`);
          // Collapsed renders the memory as marked-up markdown; expanded is the line diff.
          const rendered = drawer.getByTestId("memory-diff-field-content").locator("[data-diff]");
          await expect(rendered.first()).toBeVisible();
          const expand = drawer.locator('[data-slot="drawer-expand"]');
          await expect(expand).toHaveText("");
          await drawer.getByRole("button", { name: "Expand drawer", exact: true }).click();
          await expect(drawer.locator(".diff-split")).toBeVisible();
          await expect(expand).toHaveAccessibleName("Collapse drawer");
          await drawer.getByRole("button", { name: "Collapse drawer", exact: true }).click();
          await expect(rendered.first()).toBeVisible();
          await expect(drawer.locator(".diff-split")).toHaveCount(0);
          expect((await slack.canvas(live.documentId)).blocks).toEqual([CANVAS_PROPOSED]);
          expect((await slack.canvas(live.documentId)).calls.canvasesEdit).toBe(canvasEdits + 1);
          await assertScriptedTurns(fixture, ["coordinator"], live.task);
          const history = await fixture.seeded.client.memory.changelog.query({
            projectId: fixture.seeded.projectId,
            seq: memory.seq,
          });
          expect(history).toContainEqual(
            expect.objectContaining({
              status: "applied",
              diff: expect.objectContaining({ content: { old: marker, new: COMBINED } }),
            }),
          );
          await assertScriptedTurns(fixture, ["coordinator"]);
        });
      } finally {
        observer.dispose();
        await slack.close();
      }
    },
  );
});
