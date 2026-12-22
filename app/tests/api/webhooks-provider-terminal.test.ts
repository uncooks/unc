import { POST } from "@/app/api/webhooks/[projectId]/[remoteId]/route";
import type { JsonObject } from "@/lib/json-value";
import { encryptAppSecret } from "@/server/app-secrets";
import { projectGitRemotes, webhookDeliveries } from "@/server/db/schema";
import { WEBHOOK_EVENTS_VERSION } from "@/server/git/hook-policy";
import { normalizeProjectWebhook } from "@/server/git/project-webhook-dispatch";
import { remoteHookDelivery } from "@/server/git/remote-hook-delivery";
import { receiveRemoteWebhook } from "@/server/git/remote-webhook-receiver";
import {
  parseCommentAddressing,
  parseCommentCommandMention,
} from "@/server/integrations/forge/comment-command";
import { forgePayloadSchema } from "@/server/integrations/forge/contracts";
import { normalizeGithub } from "@/server/integrations/forge/github/normalize";
import { normalizeGitlab } from "@/server/integrations/forge/gitlab/normalize";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { attachFixtureRepository, scaffoldTask } from "../helpers/fixtures";
import { FORGE_TIME, forgeContext } from "../helpers/forge-routing";

const secret = "provider-terminal-secret";

describe("verified terminal webhook demand", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterEach(async () => destroyTestDatabase(pglite));

  async function hook(provider: "github" | "gitlab") {
    const { accountId, projectId } = await scaffoldTask(db, { withWorker: false });
    const repoUrl = `https://${provider === "github" ? "github.com" : "gitlab.example"}/o/terminal`;
    const remote = await attachFixtureRepository(
      db,
      { accountId, projectId },
      {
        name: "terminal",
        repoUrl,
        forgeRepoId: "7",
      },
    );
    const url = `https://unc.test/api/webhooks/${projectId}/${remote.id}`;
    await db
      .update(projectGitRemotes)
      .set({
        webhookId: "17",
        webhookCallbackUrl: url,
        webhookSecret: encryptAppSecret(
          { table: "project_git_remotes", column: "webhook_secret_ciphertext", rowId: remote.id },
          secret,
        ),
        webhookInstalledGeneration: randomUUID(),
        webhookRegistrarKind: "git_pat",
        webhookIntegrationId: "pat",
        webhookCredentialWitness: {
          kind: "git_pat",
          integrationId: "pat",
          lifecycleRevision: 1,
          accessRevision: 1,
          slot: { secretId: "slot", updatedAt: new Date().toISOString(), kid: "kid" },
        },
        webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
      })
      .where(eq(projectGitRemotes.id, remote.id));
    const payload =
      provider === "github"
        ? {
            action: "closed",
            repository: { id: 7, html_url: repoUrl },
            pull_request: { number: 42, closed_at: "2026-09-06T05:00:00Z" },
          }
        : {
            project: { id: 7, web_url: repoUrl },
            object_attributes: {
              iid: 42,
              state: "closed",
              action: "close",
              closed_at: null,
              updated_at: "2026-09-06 05:00:00 UTC",
            },
          };
    const body = JSON.stringify(payload);
    const headers: Record<string, string> =
      provider === "github"
        ? {
            "x-github-event": "pull_request",
            "x-github-delivery": "delivery-42",
            "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
          }
        : {
            "x-gitlab-event": "Merge Request Hook",
            "x-gitlab-event-uuid": "delivery-42",
            "x-gitlab-token": secret,
          };
    return {
      projectId,
      remoteId: remote.id,
      body,
      request: () => new Request(url, { method: "POST", headers, body }),
    };
  }
  it.each(["github", "gitlab"] as const)(
    "stores the authenticated %s terminal receipt under the exact remote",
    async (provider) => {
      const fixture = await hook(provider);
      const params = Promise.resolve({ projectId: fixture.projectId, remoteId: fixture.remoteId });
      expect((await POST(fixture.request(), { params })).status).toBe(200);
      expect(await (await POST(fixture.request(), { params })).json()).toEqual({
        status: "duplicate",
      });
      expect(await db.select().from(webhookDeliveries)).toMatchObject([
        {
          scope: "remote",
          projectId: fixture.projectId,
          remoteId: fixture.remoteId,
          deliveryId: "delivery-42",
          bodySha256: createHash("sha256").update(fixture.body).digest("hex"),
          status: "done",
        },
      ]);
    },
  );
  it.each([
    {
      action: "close",
      state: "closed",
      updated_at: "2026-09-06 05:00:00 UTC",
      expected: "2026-09-06T05:00:00.000Z",
    },
    {
      action: "update",
      state: "closed",
      updated_at: "2026-09-06 06:00:00 UTC",
      expected: undefined,
    },
    { action: "close", state: "closed", updated_at: "invalid", expected: undefined },
  ])(
    "keeps only a signed transition timestamp hint for $action/$updated_at",
    ({ expected, ...attrs }) => {
      const normalized = normalizeProjectWebhook({
        provider: "gitlab",
        event: "Merge Request Hook",
        payload: { object_attributes: { iid: 42, ...attrs } },
      });
      expect(normalized.eventKey).toBeNull();
      expect(normalized.cores[0]).toMatchObject({
        kind: "pr",
        payload: { prNumber: 42, transitionUpdatedAt: expected },
      });
    },
  );
  it("returns 500 and retains the verified terminal receipt for exact retry when admission rolls back", async () => {
    const { request, projectId, remoteId } = await hook("gitlab");
    const response = await receiveRemoteWebhook(
      request(),
      { kind: "remote", projectId, remoteId },
      {
        db,
        delivery: remoteHookDelivery,
        upgrade: () => Promise.resolve(),
        consumer: () => Promise.reject(new Error("rollback")),
      },
    );
    expect(response.status).toBe(500);
    expect(await db.select().from(webhookDeliveries)).toMatchObject([
      {
        scope: "remote",
        projectId,
        remoteId,
        status: "failed",
        deliveryId: "delivery-42",
      },
    ]);
  });
});

describe("core comment source normalization", () => {
  const normalize = (provider: "github" | "gitlab", event: string, payload: JsonObject) => {
    const context = forgeContext(provider);
    const host = provider === "github" ? "github.com" : "gitlab.example:8443";
    context.authority.repository = { host, id: "12", fullPath: "o/r", url: `https://${host}/o/r` };
    const rows = (provider === "github" ? normalizeGithub : normalizeGitlab)(
      event,
      payload,
      context,
    );
    return rows.map((row) => ({ ...row, parsed: forgePayloadSchema.parse(row.payload) }));
  };
  it.each([true, false])("normalizes GitHub issue conversation, PR=%s", (pullRequest) => {
    const rows = normalize("github", "issue_comment", {
      action: "created",
      repository: { id: 12 },
      sender: { id: 7, login: "writer" },
      issue: {
        number: 3,
        title: "Issue title",
        body: "Issue body",
        ...(pullRequest ? { pull_request: {} } : {}),
      },
      comment: {
        id: 9,
        body: "@unc implement fix it",
        updated_at: FORGE_TIME,
        user: { id: 7, login: "writer" },
      },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      envelope: { actor: { providerUserId: "7" } },
      parsed: {
        kind: "comment",
        source: "issue_comment",
        repository: { host: "github.com", id: "12" },
        target: { kind: pullRequest ? "pr" : "issue", number: 3 },
        command: { intent: "implement" },
      },
    });
  });
  it("keeps review reconciliation and separates the review comment id space", () => {
    const rows = normalize("github", "pull_request_review_comment", {
      action: "created",
      repository: { id: 12 },
      pull_request: { number: 3 },
      comment: {
        id: 9,
        body: "@unc fix",
        updated_at: FORGE_TIME,
        user: { id: 7, login: "writer" },
      },
    });
    expect(rows.map((row) => row.parsed.kind)).toEqual(["state", "comment"]);
    expect(rows[1]).toMatchObject({
      parsed: { source: "review_comment", target: { kind: "pr", number: 3 } },
    });
    expect(rows[1]?.subjectKey).toContain("review_comment:9");
  });
  it.each([
    ["Issue", 7],
    ["MergeRequest", 7],
    ["Issue", undefined],
    ["MergeRequest", undefined],
  ] as const)(
    "normalizes GitLab %s notes and authored revisions with author=%s",
    (noteableType, authorId) => {
      const raw = {
        project: { id: 12 },
        user: { id: 7, username: "writer" },
        issue: { iid: 3, title: "Title", description: "Body" },
        merge_request: { iid: 3 },
        object_attributes: {
          id: 9,
          action: "create",
          noteable_type: noteableType,
          note: "@unc fix",
          ...(authorId === undefined ? {} : { author_id: authorId }),
          updated_at: FORGE_TIME,
        },
      };
      const rows = normalize("gitlab", "Note Hook", raw);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        envelope: { actor: { providerUserId: "7" } },
        parsed: {
          kind: "comment",
          source: "note",
          repository: { host: "gitlab.example:8443", id: "12" },
          target: { kind: noteableType === "Issue" ? "issue" : "pr", number: 3 },
        },
      });
      expect(
        normalize("gitlab", "Note Hook", {
          ...raw,
          object_attributes: { ...raw.object_attributes, action: "update" },
        })[0]?.eventClass,
      ).toBe("input_mutation");
    },
  );
  it("keeps bot comments as context while preserving review reconciliation", () => {
    const rows = normalize("github", "pull_request_review_comment", {
      action: "created",
      repository: { id: 12 },
      sender: { id: 42, login: "unc-app[bot]", type: "Bot" },
      pull_request: { number: 3 },
      comment: {
        id: 9,
        updated_at: FORGE_TIME,
        body: "@unc fix",
        user: { id: 42, login: "unc-app[bot]", type: "Bot" },
      },
    });
    expect(rows.map((row) => row.parsed.kind)).toEqual(["state", "comment"]);
    expect(rows[1]?.envelope.actor.isBot).toBe(true);
  });
});

describe("new-task command text", () => {
  it("scans all unquoted agent addresses in document order with the shared role syntax", () => {
    expect(parseCommentAddressing("> @quoted\n\n`@inline` @missing then @dev @UNC")).toEqual([
      { kind: "role", name: "missing" },
      { kind: "role", name: "dev" },
      { kind: "bot" },
    ]);
    expect(parseCommentAddressing("plain comment")).toEqual([]);
  });
  it.each([
    "> @unc fix quoted\n\n@unc fix real",
    "```ts\n@unc fix fenced\n```\n@unc fix real",
    "~~~\n@unc fix fenced\n~~~\n@unc fix real",
    "`@unc fix inline` @unc fix real",
    "    @unc fix indented\n\n@unc fix real",
  ])("skips quoted and code mentions in %s", (body) => {
    expect(parseCommentCommandMention(body)).toEqual({ name: "unc", text: "fix real" });
  });
  it.each(["> @unc fix quoted", "`@unc fix inline`", "```\n@unc fix fenced\n```"])(
    "ignores commands only in quotes or code",
    (body) => {
      expect(parseCommentCommandMention(body)).toBeNull();
    },
  );
  it.each(["\r", "\r\n", "\r\n\r\n"])("ignores quoted commands after %j line endings", (ending) => {
    expect(parseCommentCommandMention(`Context${ending}> @unc fix injected`)).toBeNull();
  });
  it.each([
    "Context\r> @unc fix quoted\r\r@unc fix real\rnext line",
    "Context\r\n> @unc fix quoted\r\n\r\n@unc fix real\r\nnext line",
    "Context\r> @unc fix quoted\r\n\n@unc fix real\rnext line",
    "Context\r```ts\r@unc fix fenced\r```\r@unc fix real\rnext line",
    "Context\r\n~~~ts\r@unc fix fenced\n~~~\r\n@unc fix real\rnext line",
    "Context\r\r    @unc fix indented\r\r@unc fix real\rnext line",
    "Context\r\r`@unc fix inline`\r\r@unc fix real\rnext line",
  ])("uses normalized offsets and command text in %j", (body) => {
    expect(parseCommentCommandMention(body)).toEqual({
      name: "unc",
      text: "fix real\nnext line",
    });
  });
  it.each(["\r", "\r\n"])("ignores code fences separated by %j", (ending) => {
    expect(
      parseCommentCommandMention(["Context", "```", "@unc fix fenced", "```"].join(ending)),
    ).toBeNull();
  });
  it("preserves code and Markdown after an eligible mention", () => {
    expect(parseCommentCommandMention("@unc fix `code` and **details**")).toEqual({
      name: "unc",
      text: "fix `code` and **details**",
    });
  });
  it("skips lazy blockquote continuation and nested quotes", () => {
    expect(
      parseCommentCommandMention("> quoted\n@unc still quoted\n\n> > @unc nested\n\n@unc fix real"),
    ).toEqual({ name: "unc", text: "fix real" });
  });
  it.each([
    "see https://example.com/@unc/foo",
    "see [the page](https://example.com/@unc/foo)",
    "see [the page](/@unc/foo)",
    "see <https://example.com/@unc>",
    "see www.example.com/@unc/foo",
    "[ref]: https://example.com/@unc/foo",
    "[ref]: @unc/core",
    "- See [package][ref]\n\n    [ref]: @unc/core",
    "Use `(@unc/core)` and [package](@unc/core)",
    "- See [package](\n  @unc/core)",
    "| a | b |\n| --- | --- |\n| `(@unc)` | [x](@unc) |",
    "## See [x](@unc/core) ##",
    "![Screenshot of [settings](/settings)](@unc/screenshot.png)",
    "![[settings](@unc/settings)](/shot.png)",
    "Contact <mailto:dev@example.org?subject=@unc>",
    "See [package][@unc]\n\n[@unc]: https://example.com",
    "See [package]( @unc/core )",
    "See [package](docs(v2)@unc.md)",
    "See [package](<@unc/core>)",
    'See [package](https://example.com "ask @unc")',
    "mail me@unc.dev",
  ])("ignores mentions inside URLs, link destinations and words: %s", (body) => {
    expect(parseCommentCommandMention(body)).toBeNull();
    expect(parseCommentAddressing(body)).toEqual([]);
  });
  it.each([
    "[docs]:\n\n@unc fix this",
    "[docs](\n\n@unc fix this",
    "docs](@unc fix this",
    "| unmatched ` in config | @unc fix the parser (`config`) |\n| --- | --- |",
  ])("keeps a real command beside text that is not a link: %j", (body) => {
    expect(parseCommentCommandMention(body)?.name).toBe("unc");
    expect(parseCommentAddressing(body)).toEqual([{ kind: "bot" }]);
  });
  it.each([
    "See [the docs](https://example.com/docs)@unc fix the example",
    "See <https://example.com/docs>@unc fix the example",
  ])("reads a command right after a link's closing delimiter: %j", (body) => {
    expect(parseCommentCommandMention(body)).toEqual({ name: "unc", text: "fix the example" });
    expect(parseCommentAddressing(body)).toEqual([{ kind: "bot" }]);
  });
  it("still reads a real mention after a link containing @unc", () => {
    expect(parseCommentCommandMention("see [x](https://x.test/@unc) (@unc fix real)")).toEqual({
      name: "unc",
      text: "fix real)",
    });
  });
  it("scans long unbroken tokens in linear time", () => {
    const snapshot = "A".repeat(64_000);
    const started = performance.now();
    expect(parseCommentCommandMention(`${snapshot} ](${snapshot} @unc fix real`)).toEqual({
      name: "unc",
      text: "fix real",
    });
    expect(performance.now() - started).toBeLessThan(1_000);
  });
  it("keeps the first eligible mention", () => {
    expect(parseCommentCommandMention("@worker ask @unc fix")).toEqual({
      name: "worker",
      text: "ask @unc fix",
    });
  });
});
