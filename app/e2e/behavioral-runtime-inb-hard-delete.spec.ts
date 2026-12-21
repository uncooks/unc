import { isTRPCClientError } from "@trpc/client";
import { expect, test } from "@playwright/test";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { openAccountSettings, openOrgSettings } from "./helpers/sidebar";
import { suppressToastPointerEvents } from "./helpers/toasts";

const UI_TIMEOUT = 20_000;

for (const target of ["project", "account"] as const) {
  test(`INB hard deletion: ${target} accepted during real hook registration completes in the background without an orphan`, async ({
    page,
  }, info) => {
    test.setTimeout(420000);
    let organization = "";
    await withBehavioralRuntime(
      page,
      info,
      {
        fakeGitLab: true,
        scenario: (unique, provider) => {
          const scenario = behavioralScenario(unique, provider);
          organization = scenario.user.organizationHandle;
          scenario.tasks = [];
          return scenario;
        },
      },
      async (fixture) => {
        const provider = fixture.provider;
        if (!provider) throw new Error("Real GitLab provider missing");
        const held = provider.holdNextWebhookRegistration();
        const { client, projectId, user } = fixture.seeded;
        const accountId = user.accountId;
        let registration: Promise<{ settled: true; error?: string }> = Promise.resolve({
          settled: true,
        });
        let answered = false;
        try {
          await fixture.boot();
          const owner = { accountId, projectId };
          const settings = await client.projectRemotes.get.query(owner);
          if (!settings.defaultRemoteId) throw new Error("Missing GitLab attachment");
          const ref = { ...owner, remoteId: settings.defaultRemoteId };
          const callbackPath = `/api/webhooks/${projectId}/${ref.remoteId}`;
          registration = client.projectRemotes.registerHook
            .mutate({ ...ref, version: settings.version })
            .then(
              () => {
                answered = true;
                return { settled: true as const };
              },
              (error: Error) => {
                if (!isTRPCClientError(error)) throw error;
                expect(error.data).toMatchObject({ code: "PRECONDITION_FAILED" });
                answered = true;
                return {
                  settled: true as const,
                  error: error.message,
                };
              },
            );
          await expect
            .poll(() => provider.registeredWebhook(callbackPath), {
              timeout: 40000,
            })
            .not.toBeNull();
          const remote = await held.entered;
          expect(answered).toBe(false);
          expect(remote.url).toContain(callbackPath);
          expect(Object.values(remote.events).every((enabled) => !enabled)).toBe(true);
          await page.goto("/home");
          await suppressToastPointerEvents(page);
          await openOrgSettings(page, organization, target === "project" ? "projects" : "settings");
          const procedure = target === "project" ? "project.deleteForAccount" : "account.delete";
          const response = page.waitForResponse(
            (reply) =>
              reply.request().method() === "POST" &&
              reply.url().includes(`/api/trpc/${procedure}?`),
          );
          await test.step(`INB-HardDelete-${target}-Accepted-In-Flight`, async () => {
            if (target === "project") {
              await page.getByTestId(`org-project-delete-${projectId}`).click();
              await page.getByTestId("org-project-delete-confirm").click();
            } else {
              await page.getByTestId("org-delete-start").click();
              await page.getByTestId("org-delete-confirm-input").fill(organization);
              await page.getByTestId("org-delete-submit").click();
            }
            const accepted = await response;
            expect(accepted.status()).toBe(200);
            expect(await accepted.json()).toMatchObject([
              { result: { data: { json: { status: "deleting" } } } },
            ]);
            expect(answered).toBe(false);
            expect(provider.registeredWebhook(callbackPath)?.id).toBe(remote.id);
            if (target === "project") {
              await expect(page.getByTestId(`org-project-deleting-${projectId}`)).toHaveText(
                "Deleting…",
                { timeout: UI_TIMEOUT },
              );
              expect(
                (await client.project.listForAccount.query({ accountId })).find(
                  (row) => row.id === projectId,
                )?.deletion?.state,
              ).toBe("deleting");
            } else {
              await openAccountSettings(page, "organizations");
              await expect(
                page
                  .getByTestId("account-org-row")
                  .filter({ hasText: organization })
                  .getByTestId("account-org-deleting"),
              ).toHaveText("Deleting…", { timeout: UI_TIMEOUT });
              expect(
                (await client.account.listMine.query()).find((row) => row.id === accountId)
                  ?.deletion?.state,
              ).toBe("deleting");
            }
          });
          held.release();
          const completedRegistration = await registration;
          expect(completedRegistration.error).toBe(
            "Hook setup could not finish. Refresh repository settings.",
          );
          await test.step(`INB-HardDelete-${target}-Background-Hook-Cleanup`, async () => {
            // Observe actual background completion; no clock override or shortened dispatch high-water.
            await expect
              .poll(
                async () =>
                  target === "project"
                    ? (await client.project.listForAccount.query({ accountId })).some(
                        (row) => row.id === projectId,
                      )
                    : (await client.account.listMine.query()).some((row) => row.id === accountId),
                { timeout: 240000 },
              )
              .toBe(false);
            if (target === "project") {
              await expect(page.getByTestId(`org-project-row-${projectId}`)).toHaveCount(0, {
                timeout: UI_TIMEOUT,
              });
            } else {
              await expect(
                page.getByTestId("account-org-row").filter({ hasText: organization }),
              ).toHaveCount(0, { timeout: UI_TIMEOUT });
            }
            expect(
              provider.requests.filter(
                (row) =>
                  row.method === "DELETE" &&
                  row.path === `/api/v4/projects/1/hooks/${String(remote.id)}`,
              ),
            ).toContainEqual(expect.objectContaining({ status: 204 }));
            expect(
              provider.requests.filter(
                (row) => row.method === "PUT" && row.path.endsWith("/hooks/" + String(remote.id)),
              ),
            ).toEqual([]);
            expect(provider.registeredWebhook(callbackPath)).toBeNull();
            const outcomes =
              target === "project"
                ? await client.project.listDeletionOutcomes.query({ accountId })
                : await client.account.listDeletionOutcomes.query();
            expect(
              outcomes.find((row) => row.id === (target === "project" ? projectId : accountId)),
            ).toBeUndefined();
          });
        } finally {
          held.release();
          await registration;
        }
      },
    );
  });
}
