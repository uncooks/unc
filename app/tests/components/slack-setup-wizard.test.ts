/**
 * Step 5 of the Slack install wizard, pinned at the source.
 *
 * A source-level pin, deliberately, and it is the only kind available here.
 * The save is an inline `onSubmit` inside a client component that drives two
 * tRPC mutations — nothing this suite can call — and the e2e fixture cannot
 * reach the defect either: `createSlackE2eFixtureStorage` inserts its
 * connection with the default `access_revision` of 0, which is precisely the
 * value the broken code assumed.
 *
 * The defect: step 5 sent `accessRevision: 0` on the grounds that the wizard
 * had just created the connection. Manage renders the wizard for ANY connection
 * Slack has never delivered to, and a resume starts at step 4 — so the
 * connection arriving at step 5 may already carry bindings, a default project
 * and a revision above 0. Every one of those saves was refused with
 * `integration_access_changed`, leaving the installation with no default
 * project, which is the state that makes unc refuse the workspace's first
 * mention.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const wizardSource = async (): Promise<string> =>
  readFile(
    new URL("../../src/components/settings/slack-setup-wizard.tsx", import.meta.url),
    "utf8",
  );

describe("Slack setup wizard step 5", () => {
  it("reads the access revision instead of assuming a fresh connection", async () => {
    const source = await wizardSource();
    expect(source).not.toMatch(/accessRevision:\s*0\b/);
    expect(source).toContain("utils.directory.getAccountIntegration.fetch");
  });

  it("sets the chosen project as the default even when one is already set", async () => {
    // `grantProjectAccess` adopts the default only for a connection that has
    // none, so a resumed connection pointing somewhere else needs the explicit
    // write or this step quietly does not do what its label says.
    const source = await wizardSource();
    expect(source).toContain("setDefaultProject.mutateAsync");
  });

  it("explains a genuine access conflict rather than printing the server code", async () => {
    // `bindRejectionMessage` passes unmapped reasons through verbatim, which is
    // the right default — but it is how an admin came to read
    // `integration_access_changed` in a toast.
    const source = await wizardSource();
    expect(source).toContain("integration_access_changed");
    expect(source).toContain("changed while you were choosing");
  });
});

describe("Slack runtime choices", () => {
  it("loads eligible runtimes rather than queues for the default binding", async () => {
    const source = await wizardSource();
    expect(source).toContain("utils.runtime.listForProject.fetch");

    expect(source).toContain("runtimeId: input.runtimeId");
  });
});
