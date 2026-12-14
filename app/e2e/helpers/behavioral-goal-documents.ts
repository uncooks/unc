import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { readAgentSession } from "./agent-script";
import { goalScenario } from "./behavioral-goal";
import { required } from "./behavioral-result-cases";
import type { BehavioralRuntime } from "./behavioral-runtime";
import type { FakeGitLabProvider } from "./fake-gitlab";

export const ORIGINAL_DOCUMENT = "# Contract\n\nKeep the service boundary.";
export const CHILD_DOCUMENT = `${ORIGINAL_DOCUMENT}\n\nChild A adds bounded retries.`;
export const OTHER_CHILD_DOCUMENT = `${ORIGINAL_DOCUMENT}\n\nChild B adds overflow handling.`;
export const COMBINED_DOCUMENT = `${CHILD_DOCUMENT}\n\nChild B adds overflow handling.`;
export const USER_DOCUMENT = `${ORIGINAL_DOCUMENT}\n\nThe user requires a timeout.`;
export const REPAIRED_DOCUMENT = `${CHILD_DOCUMENT}\n\nThe user requires a timeout.`;

export function goalDocumentScenario(unique: string, provider: FakeGitLabProvider | undefined) {
  const scenario = goalScenario(unique, provider);
  required(scenario.tasks[0], "Goal").validationEffort = "off";
  scenario.documentKinds = [{ name: "spec", description: "Project specification" }];
  scenario.documents = [
    { title: "Serving contract", kind: "spec", body: ORIGINAL_DOCUMENT },
    { title: "Deployment contract", kind: "spec", body: ORIGINAL_DOCUMENT },
  ];
  return scenario;
}

export async function attachGoalDocuments(fixture: BehavioralRuntime) {
  const { client, projectId, documentIds } = fixture.seeded;
  return Promise.all(
    documentIds.map(async (documentId) => {
      const original = await client.document.get.query({ projectId, documentId });
      await client.document.attach.mutate({
        projectId,
        documentId,
        taskId: fixture.task.id,
        revisionId: original.revision.id,
        role: "dependency",
        agentAccess: "edit",
      });
      return { documentId, original, bare: original.resultRef.replace(/-\d+$/, "") };
    }),
  );
}

export async function goalDocumentBag<T>(fixture: BehavioralRuntime) {
  return (
    await readAgentSession<T>(fixture.fakeAgentDir, fixture.branch("coordinator", fixture.task))
  ).bag;
}

export async function expectReadBody(read: { path: string }, body: string) {
  expect(await readFile(read.path, "utf8")).toBe(body);
}

export async function expectGoalDocumentTip(
  fixture: BehavioralRuntime,
  documentRef: string,
  proposalRef: string,
) {
  await expect
    .poll(async () => {
      const slice = await fixture.seeded.client.task.documentsSlice.query({
        projectId: fixture.seeded.projectId,
        taskId: fixture.task.id,
      });
      return slice.documentSidebar.find((row) => row.documentRef === documentRef)?.target;
    })
    .toEqual({ kind: "proposal_diff", proposalRef });
}

export async function expectLibraryUnchanged(
  fixture: BehavioralRuntime,
  documents: Awaited<ReturnType<typeof attachGoalDocuments>>,
) {
  for (const { documentId, original } of documents) {
    expect(
      await fixture.seeded.client.document.get.query({
        projectId: fixture.seeded.projectId,
        documentId,
      }),
    ).toMatchObject({ body: original.body, version: original.version });
  }
}
