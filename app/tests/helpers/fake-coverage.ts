import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { gitTokenBinding } from "@/lib/sealed-secret";
import type { ConnectionLabelParts, CoverageSourceKind } from "@/lib/connection-label";
import { accountIntegrationProjects, accountIntegrations } from "@/server/db/schema";
import {
  candidateFence,
  coverageIntegrationEligibleSql,
  setCoverageSourcesForTests,
  setProjectProblemSourcesForTests,
  type CoverageCandidate,
  type CoverageSource,
  type ProjectProblemSource,
} from "@/server/git/connection";
import type { GitCredentialOp } from "@/server/git/credentials";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { sealTestSecret } from "./secrets";

/**
 * A coverage source backed by a test table. Each `fake_coverage` row says "this
 * integration covers this repository URL at this specificity"; the integration
 * itself is a real `account_integrations` row, so the shared eligibility rule
 * (account, disabled, access mode, grants) and the revision fence apply as they
 * will for the GitHub App and GitLab bot sources.
 */

export interface FakeIssue {
  kind: CoverageSourceKind;
  integrationId: string;
  forgeRepoId: string | null;
  op: GitCredentialOp;
}

export interface FakeCoverage {
  /** Every credential the fake issued, in order. */
  issued: FakeIssue[];
  /** Make the next issue calls fail with this error. */
  failIssue: Error | null;
  /** Runs after a credential is issued, before the caller dispatches it. */
  afterIssue: (() => Promise<void>) | null;
  credentialLifetimeMs: number;
}

const FAKE_TOKEN = "fake-coverage-installation-token";

export async function createFakeCoverageTable(db: AppDbOrTx): Promise<void> {
  await db.execute(sql`CREATE TABLE IF NOT EXISTS fake_coverage (
    kind text NOT NULL,
    integration_id text NOT NULL,
    account_id text NOT NULL,
    repo_url text NOT NULL,
    specificity int NOT NULL DEFAULT 1,
    forge_repo_id text NOT NULL,
    label_parts jsonb NOT NULL,
    auth_scheme text NOT NULL DEFAULT 'github_token'
  )`);
}

function fakeSource(kind: CoverageSourceKind, state: FakeCoverage): CoverageSource {
  return {
    kind,
    candidatesSql: (target) => sql`
      SELECT fc.integration_id, fc.specificity, fc.forge_repo_id, fc.label_parts,
        ai.lifecycle_revision, ai.access_revision
      FROM fake_coverage fc
      JOIN account_integrations ai ON ai.id = fc.integration_id
      WHERE fc.kind = ${kind}
        AND fc.repo_url = ${target.repoUrl}
        AND fc.account_id = ${target.accountId}
        AND ${coverageIntegrationEligibleSql(
          {
            id: sql`ai.id`,
            accountId: sql`ai.account_id`,
            disabledAt: sql`ai.disabled_at`,
            accessMode: sql`ai.access_mode`,
          },
          target,
        )}`,
    issueCredential: async (db, candidate: CoverageCandidate, input) => {
      state.issued.push({
        kind,
        integrationId: candidate.integrationId,
        forgeRepoId: candidate.forgeRepoId,
        op: input.op,
      });
      if (state.failIssue) throw state.failIssue;
      const result = await db.execute<{
        account_id: string;
        repo_url: string;
        auth_scheme: "github_token" | "gitlab_private_token" | "gitlab_oauth";
      }>(sql`SELECT account_id, repo_url, auth_scheme FROM fake_coverage
        WHERE integration_id = ${candidate.integrationId}
          AND forge_repo_id = ${candidate.forgeRepoId}
        LIMIT 1`);
      const row = result.rows[0];
      if (!row) throw new Error("fake coverage row vanished");
      const sealed = await sealTestSecret(
        db,
        row.account_id,
        FAKE_TOKEN,
        gitTokenBinding(row.repo_url),
      );
      await state.afterIssue?.();
      return {
        envelope: sealed.envelope,
        authScheme: row.auth_scheme,
        principal: kind,
        expiresAt: new Date(Date.now() + state.credentialLifetimeMs),
        coverageFence: candidateFence(candidate),
        authority:
          kind === "github_app"
            ? {
                kind: "app",
                integrationId: candidate.integrationId,
                coverageFence: candidateFence(candidate),
              }
            : null,
      };
    },
  };
}

/** Register the fake for both source kinds. Call `uninstallFakeCoverage` after. */
export async function installFakeCoverage(db: AppDbOrTx): Promise<FakeCoverage> {
  await createFakeCoverageTable(db);
  const state: FakeCoverage = {
    issued: [],
    failIssue: null,
    afterIssue: null,
    credentialLifetimeMs: 60 * 60_000,
  };
  setCoverageSourcesForTests([fakeSource("github_app", state), fakeSource("gitlab_bot", state)]);
  return state;
}

export function uninstallFakeCoverage(): void {
  setCoverageSourcesForTests(null);
  setProjectProblemSourcesForTests(null);
}

/** A blocking project problem from a fake problem source, keyed by project id. */
export function installFakeProjectProblem(
  projectId: string,
  problem: { code: string; message: string },
): void {
  const source: ProjectProblemSource = {
    code: problem.code,
    problemsSql: (target) =>
      sql`SELECT ${problem.code}::text AS code, ${problem.message}::text AS message
        WHERE ${target.projectId} = ${projectId}`,
  };
  setProjectProblemSourcesForTests([source]);
}

/** An integration row the fake can name. Slack-shaped: the fake ignores the provider. */
export async function seedFakeIntegration(
  db: AppDbOrTx,
  input: {
    accountId: string;
    accessMode?: "all_projects" | "selected_projects";
    displayName?: string;
    id?: string;
  },
): Promise<string> {
  const id = input.id ?? `fake-int-${randomUUID()}`;
  await db.insert(accountIntegrations).values({
    id,
    accountId: input.accountId,
    provider: "slack",
    accessMode: input.accessMode ?? "all_projects",
    displayName: input.displayName ?? "Fake coverage",
  });
  return id;
}

export const FAKE_APP_LABEL: ConnectionLabelParts = { kind: "github_app", account: "acme" };
export const FAKE_BOT_LABEL: ConnectionLabelParts = {
  kind: "gitlab_bot",
  login: "unc-bot",
  namespaceKind: "group",
  path: "acme/platform",
};

/** Declare that `integrationId` covers `repoUrl`. */
export async function coverRepository(
  db: AppDbOrTx,
  input: {
    integrationId: string;
    accountId: string;
    repoUrl: string;
    kind?: CoverageSourceKind;
    specificity?: number;
    forgeRepoId?: string;
    labelParts?: ConnectionLabelParts;
    authScheme?: "github_token" | "gitlab_private_token" | "gitlab_oauth";
  },
): Promise<{ forgeRepoId: string }> {
  const kind = input.kind ?? "github_app";
  const forgeRepoId = input.forgeRepoId ?? `forge-${randomUUID()}`;
  const labelParts = input.labelParts ?? (kind === "github_app" ? FAKE_APP_LABEL : FAKE_BOT_LABEL);
  await db.execute(sql`INSERT INTO fake_coverage
    (kind, integration_id, account_id, repo_url, specificity, forge_repo_id, label_parts, auth_scheme)
    VALUES (${kind}, ${input.integrationId}, ${input.accountId}, ${input.repoUrl},
      ${input.specificity ?? 1}, ${forgeRepoId}, ${JSON.stringify(labelParts)}::jsonb,
      ${input.authScheme ?? (kind === "github_app" ? "github_token" : "gitlab_oauth")})`);
  return { forgeRepoId };
}

export async function grantFakeIntegration(
  db: AppDbOrTx,
  input: { integrationId: string; accountId: string; projectId: string },
): Promise<void> {
  await db.insert(accountIntegrationProjects).values({
    accountIntegrationId: input.integrationId,
    accountId: input.accountId,
    projectId: input.projectId,
  });
}

/**
 * Revoke coverage the way access edits do: lock the integration, bump its
 * access revision, then remove the repository from the fake.
 */
export async function revokeFakeCoverage(
  db: AppDbOrTx,
  input: { integrationId: string },
): Promise<void> {
  await db.execute(sql`UPDATE account_integrations
    SET access_revision = access_revision + 1 WHERE id = ${input.integrationId}`);
  await db.execute(sql`DELETE FROM fake_coverage WHERE integration_id = ${input.integrationId}`);
}

/** Bump the access revision only; coverage stays. Fences issued before it fail. */
export async function bumpFakeAccessRevision(db: AppDbOrTx, integrationId: string): Promise<void> {
  await db.execute(sql`UPDATE account_integrations
    SET access_revision = access_revision + 1 WHERE id = ${integrationId}`);
}
