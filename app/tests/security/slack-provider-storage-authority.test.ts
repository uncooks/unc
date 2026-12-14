import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/server");
const installationFields = [
  "externalWorkspaceId",
  "externalWorkspaceName",
  "botToken",
  "signingSecret",
  "botUserId",
  "appId",
  "selfServeClaimEnabled",
  "defaultProjectId",
  "rateLimitedAt",
  "rateLimitedMinute",
  "lastInboundEventAt",
  "lastInboundEventType",
  "lastInboundEventChannelId",
] as const;
const bindingFields = [
  "taskNotificationsEnabled",
  "rosterScanState",
  "rosterScanStartedAt",
  "rosterScanCompletedAt",
  "rosterScanError",
  "rosterScanTruncated",
  "rosterWarningsOverflow",
  "rosterWarnings",
] as const;

function sourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    return entry.isDirectory()
      ? sourceFiles(absolute)
      : entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)
        ? [absolute]
        : [];
  });
}

describe("Slack provider storage authority", () => {
  it("has no live server access through legacy Slack-owned parent columns", () => {
    const violations: string[] = [];
    for (const file of sourceFiles(serverRoot)) {
      if (file.endsWith("/db/schema.ts")) continue;
      const source = fs.readFileSync(file, "utf8");
      for (const field of installationFields) {
        if (source.includes(`accountIntegrations.${field}`)) {
          violations.push(`${path.relative(serverRoot, file)}:accountIntegrations.${field}`);
        }
      }
      for (const field of bindingFields) {
        if (source.includes(`projectIntegrations.${field}`)) {
          violations.push(`${path.relative(serverRoot, file)}:projectIntegrations.${field}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps provider child tables behind Slack adapter modules", () => {
    const violations: string[] = [];
    for (const file of sourceFiles(serverRoot)) {
      const relative = path.relative(serverRoot, file).replaceAll(path.sep, "/");
      if (relative === "db/schema.ts" || relative.startsWith("integrations/slack/")) {
        continue;
      }
      const source = fs.readFileSync(file, "utf8");
      for (const table of ["slackInstallationSecrets", "slackProjectBindingSettings"]) {
        if (source.includes(table)) violations.push(`${relative}:${table}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("centralizes production provider child writes in provider-storage", () => {
    const violations: string[] = [];
    for (const file of sourceFiles(serverRoot)) {
      const relative = path.relative(serverRoot, file).replaceAll(path.sep, "/");
      if (relative === "integrations/slack/provider-storage.ts") {
        continue;
      }
      const source = fs.readFileSync(file, "utf8");
      for (const table of ["slackInstallationSecrets", "slackProjectBindingSettings"]) {
        const directDml = new RegExp(`\\.(?:insert|update|delete)\\(\\s*${table}\\s*\\)`, "m");
        if (directDml.test(source)) violations.push(`${relative}:${table}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps provider-backed E2E fixture storage behind an integration adapter", () => {
    const source = fs.readFileSync(path.join(serverRoot, "trpc/routers/e2e.ts"), "utf8");
    for (const symbol of [
      "accountIntegrations",
      "accountIntegrationProjects",
      "integrationEntities",
      "documentBindings",
      "documentObservations",
      "bearerToken",
      "e2e-notion-token",
    ]) {
      expect(source, symbol).not.toContain(symbol);
    }
    const routes = source.slice(
      source.indexOf("seedDocumentLibraryStates:"),
      source.indexOf("seedDocumentListContinuation:", source.indexOf("seedDocumentLibraryStates:")),
    );
    expect(routes).toContain("seedProviderDocumentLibraryFixture");
    expect(routes).toContain("seedUnavailableProviderDocumentObservation");
    expect(routes.match(/assertAdminOfAccount/g)).toHaveLength(2);
    const githubRoute = source.slice(source.indexOf("seedGithubAppInstallation:"));
    expect(githubRoute).toContain("assertAdminOfAccount");
    expect(githubRoute).toContain(
      "seedGithubAppInstallationFixture(ctx.db, ctx.session.user.id, input)",
    );
    const githubFixture = fs.readFileSync(
      path.join(serverRoot, "integrations/github-app-e2e-fixtures.ts"),
      "utf8",
    );
    expect(githubFixture).toContain("!e2eFixturesEnabled()");
    expect(githubFixture).toContain(".insert(accountIntegrations)");
  });

  it("gates the fake Canvas create failure seam to admins of the binding's project", () => {
    const source = fs.readFileSync(path.join(serverRoot, "trpc/routers/e2e.ts"), "utf8");
    const route = source.slice(
      source.indexOf("setSlackFakeCanvasCreateFailure:"),
      source.indexOf("setSlackFakeThread:", source.indexOf("setSlackFakeCanvasCreateFailure:")),
    );
    expect(route).toContain("assertCapstoneE2eGate");
    expect(route).toContain("assertAdminOfAccount");
    expect(route).toContain("eq(projectIntegrations.projectId, input.projectId)");
    expect(route).toContain("z.enum(envGatedSlackFakeCanvasCreateFailures)");
  });

  it("returns only allowlisted Slack Result card state from E2E tRPC", () => {
    const source = fs.readFileSync(path.join(serverRoot, "trpc/routers/e2e.ts"), "utf8");
    const route = source.slice(
      source.indexOf("getSlackResultCardState:"),
      source.indexOf("resetSlackFake:", source.indexOf("getSlackResultCardState:")),
    );
    expect(route).toContain("assertCapstoneE2eGate");
    expect(route).toContain("assertAdminOfAccount");
    expect(route).toContain("inspectSlackResultCardE2eState");
    const projection = fs.readFileSync(
      path.join(serverRoot, "integrations/slack/e2e-result-card-assertions.ts"),
      "utf8",
    );
    expect(projection).toContain("readSlackResultCardCompletionEvidence");
    expect(projection).toContain("claimPresent: sql<boolean>");
    expect(projection).toContain("reconcileClaimPresent: sql<boolean>");
    expect(projection).not.toContain("claimToken: integrationOutbox.claimToken");
    expect(projection).not.toContain("reconcileClaimToken: integrationOutbox.reconcileClaimToken");
    expect(projection).not.toContain("payload: integrationOutbox.payload");
    for (const symbol of [
      "botToken",
      "signingSecret",
      "leaseToken",
      "providerReceipt",
      "action?.value",
      ".blocks",
      "message.text",
    ]) {
      expect(projection, symbol).not.toContain(symbol);
    }
  });
});
