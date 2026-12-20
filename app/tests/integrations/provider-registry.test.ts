import {
  forgeCoreStatePayloadSchema,
  forgeOccurrenceKey,
} from "@/server/integrations/forge/contracts";
import { createHash } from "node:crypto";
import { createForgeEventTypes } from "@/server/integrations/forge/routing-types";
import { createForgeRoutingProvider } from "@/server/integrations/forge/routing-provider";
import type { JsonObject } from "@/lib/json-value";
import { normalizeGithub as normalizeGithubAll } from "@/server/integrations/forge/github/normalize";
import { normalizeGitlab as normalizeGitlabAll } from "@/server/integrations/forge/gitlab/normalize";
import { object, text, parseForgeCommand } from "@/server/integrations/forge/normalize";
import {
  forgeContext,
  forgeGithubComment,
  forgeGitlabNote,
  forgeGitlabReview,
  forgeSeedNormalizationWitnesses,
  FORGE_SHA,
  FORGE_TIME,
  fakeForgeClient,
} from "../helpers/forge-routing";
import { githubWebhookPayload, gitlabWebhookPayload } from "../helpers/fake-forge-webhooks";
import { describe, expect, it } from "vitest";
import type { IntegrationProvider } from "@/server/db/schema";
import {
  ProviderRegistry,
  ProviderRegistryError,
  issueProviderResultRef,
  mcpProviderAdapter,
  providerCapabilities,
  slackProviderAdapter,
} from "@/server/integrations/provider-registry";
const normalizeGithub: typeof normalizeGithubAll = (...args) =>
  normalizeGithubAll(...args).filter((row) => row.eventClass !== "provider_state_fact");
const normalizeGitlab: typeof normalizeGitlabAll = (...args) =>
  normalizeGitlabAll(...args).filter((row) => row.eventClass !== "provider_state_fact");

describe("provider registry", () => {
  const registry = new ProviderRegistry([slackProviderAdapter, mcpProviderAdapter]);

  it("registers only implemented production capabilities", () => {
    expect(registry.require("slack", "conversation_destination").id).toBe("slack");
    expect(registry.require("mcp", "installation").id).toBe("mcp");

    for (const capability of ["document_read", "document_reconcile", "document_mutate"] as const) {
      expect(registry.require("slack", capability).id).toBe("slack");
    }
    expect(() => registry.require("slack", "action_reconcile")).toThrow(
      expect.objectContaining<Partial<ProviderRegistryError>>({
        code: "unsupported_capability",
      }),
    );
    for (const capability of [
      "conversation_destination",
      "document_read",
      "document_reconcile",
      "document_mutate",
      "action_reconcile",
    ] as const) {
      expect(() => registry.require("mcp", capability)).toThrow(
        expect.objectContaining<Partial<ProviderRegistryError>>({
          code: "unsupported_capability",
        }),
      );
    }
  });

  it("advertises each callable Slack capability exactly once", () => {
    expect(new Set(providerCapabilities).size).toBe(providerCapabilities.length);

    const methodCapabilities = [
      ["conversation_destination", typeof slackProviderAdapter.parseConversationRef === "function"],
      ["document_read", typeof slackProviderAdapter.readDocument === "function"],
      ["document_reconcile", typeof slackProviderAdapter.reconcileDocument === "function"],
      ["document_mutate", typeof slackProviderAdapter.mutateDocument === "function"],
      ["action_reconcile", typeof slackProviderAdapter.reconcileAction === "function"],
    ] as const;
    const callable = methodCapabilities
      .filter(([, implemented]) => implemented)
      .map(([capability]) => capability);
    const advertised = methodCapabilities
      .filter(([capability]) => slackProviderAdapter.capabilities.has(capability))
      .map(([capability]) => capability);

    expect(advertised).toEqual(callable);
    expect(new Set(slackProviderAdapter.capabilities).size).toBe(
      slackProviderAdapter.capabilities.size,
    );
  });

  it("does not advertise a hook that the adapter omitted", () => {
    const malformed = new ProviderRegistry([
      {
        id: "malformed-slack",
        installationProvider: "slack",
        capabilities: new Set(["installation", "document_mutate"] as const),
        resultItems: new Map(),
      },
    ]);
    expect(() => malformed.require("slack", "document_mutate")).toThrow(
      expect.objectContaining<Partial<ProviderRegistryError>>({
        code: "unsupported_capability",
      }),
    );
  });

  it("refuses unknown providers and item types", () => {
    expect(() => registry.adapter("notion" as IntegrationProvider)).toThrow(
      expect.objectContaining<Partial<ProviderRegistryError>>({ code: "unknown_provider" }),
    );
    expect(() => registry.resultItem("slack", "message")).toThrow(
      expect.objectContaining<Partial<ProviderRegistryError>>({ code: "unknown_item" }),
    );
  });

  it("derives stable refs and ignores a manufactured role", () => {
    const input = {
      provider: "slack" as const,
      accountIntegrationId: "installation-a",
      itemType: "provider_observation",
      sourceId: "observation-a",
      role: "supporting",
    };
    const first = issueProviderResultRef(input, registry);
    const second = issueProviderResultRef(input, registry);
    expect(first).toEqual(second);
    expect(first.ref).toMatch(/^result_ref_/);
    expect(first.registeredType).toBe("provider_observation");
    expect(first.role).toBe("primary");
    const manufacturedSupportingOverride = {
      ...input,
      itemType: "action_receipt",
      sourceId: "receipt-a",
      role: "primary",
    };
    expect(issueProviderResultRef(manufacturedSupportingOverride, registry).role).toBe(
      "supporting",
    );
  });

  it("parses only canonical Slack conversation refs", () => {
    const adapter = registry.require("slack", "conversation_destination");
    expect(
      adapter.parseConversationRef?.(
        {
          id: "ref-a",
          externalId: "slack:T1:C1:123.456",
          kind: "main",
        },
        { accountIntegrationId: "installation-a", externalWorkspaceId: "T1" },
      ),
    ).toEqual({
      refId: "ref-a",
      coordinates: {
        teamId: "T1",
        channel: "C1",
        thread: "123.456",
        conversationKind: "main",
      },
    });
    expect(
      adapter.parseConversationRef?.(
        { id: "ref-b", externalId: "bad", kind: "main" },
        { accountIntegrationId: "installation-a", externalWorkspaceId: "T1" },
      ),
    ).toBeNull();
    expect(
      adapter.parseConversationRef?.(
        { id: "ref-c", externalId: "slack:T2:C1:123.456", kind: "main" },
        { accountIntegrationId: "installation-a", externalWorkspaceId: "T1" },
      ),
    ).toBeNull();
  });
});

// Pure adapter tests keep transport receipts out of semantic occurrence identity.
describe("forge normalized occurrence contracts", () => {
  it.each([
    ["@unc implement this", "implement", undefined],
    ["@unc do this", "implement", undefined],
    ["@unc fix this", "implement", undefined],
    ["@unc", "converse", undefined],
    ["@unc please review", "converse", undefined],
    ["@unc unknown implement this", "implement", "unknown"],
    ["@unc Product discuss this", "converse", "Product"],
    ["@unc product discuss this", "converse", "product"],
    ["@unc unknown discuss this", "converse", undefined],
  ] as const)("normalizes GitHub and GitLab command %s", (body, intent, projectSlug) => {
    const expected = { intent, recipients: ["unc"], ...(projectSlug ? { projectSlug } : {}) };
    expect(parseForgeCommand(body, ["Product"])).toEqual(expected);
    for (const event of [
      normalizeGithub("issue_comment", forgeGithubComment(body), {
        ...forgeContext(),
        projectSlugs: ["Product"],
      })[0],
      normalizeGitlab("Note Hook", forgeGitlabNote(body), {
        ...forgeContext("gitlab"),
        projectSlugs: ["Product"],
      })[0],
    ]) {
      expect(event?.payload).toMatchObject({ kind: "comment", command: expected });
      expect(event?.envelope.command).toEqual(expected);
      expect(event?.reopenAuthority).toBe(true);
    }
  });

  it.each([
    "> @unc implement this",
    "`@unc implement this`",
    "```\n@unc implement this\n```",
    "ordinary prose",
    "see https://example.com/@unc/foo",
    "see [link](https://example.com/@unc/foo)",
    "see <https://example.com/@unc/foo>",
  ])("does not promote quoted, code or URL text: %s", (body) => {
    expect(parseForgeCommand(body)).toBeNull();
    const [event] = normalizeGithub("issue_comment", forgeGithubComment(body), forgeContext());
    expect(event?.envelope.command).toBeUndefined();
    expect(event?.reopenAuthority).toBe(false);
  });

  it("deduplicates App/project twins independently of receipt and frozen credential revisions", () => {
    const raw = forgeGithubComment();
    const context = forgeContext();
    const first = normalizeGithub("issue_comment", raw, context)[0];
    const twin = normalizeGithub(
      "issue_comment",
      { ...raw, installation: { id: 999 }, delivery: "different" },
      {
        ...context,
        receivedAt: new Date("2026-10-21T00:00:00Z"),
        authority: {
          ...context.authority,
          accessRevision: 42,
          secretUpdatedAt: "2026-10-21T00:00:00Z",
        },
      },
    )[0];
    expect(first).toBeDefined();
    expect(twin).toMatchObject({
      occurrenceId: first?.occurrenceId,
      payloadHash: first?.payloadHash,
      subjectKey: first?.subjectKey,
    });
  });

  it("refuses review edits without an edit timestamp, and distinguishes their bodies", () => {
    const raw: JsonObject = { ...forgeGithubComment("first", true), action: "edited" };
    const first = normalizeGithub("pull_request_review", raw, forgeContext())[0];
    const next = normalizeGithub(
      "pull_request_review",
      { ...raw, review: { ...object(raw.review), body: "second" } },
      forgeContext(),
    )[0];
    expect(first).toMatchObject({
      eventClass: "input_mutation",
      payload: { reviewState: "changes_requested", routingRefusal: "unordered_revision" },
    });
    expect(next?.occurrenceId).not.toBe(first?.occurrenceId);
    expect(next?.subjectKey).toBe(first?.subjectKey);
    const ordered = normalizeGithub(
      "pull_request_review",
      { ...raw, review: { ...object(raw.review), updated_at: "2026-10-20T11:00:00Z" } },
      forgeContext(),
    )[0];
    expect(ordered?.payload).not.toHaveProperty("routingRefusal");
  });

  it("submits a review once and gives deletion a dominating subject revision", () => {
    const review = normalizeGithub(
      "pull_request_review",
      forgeGithubComment("Please fix", true),
      forgeContext(),
    )[0];
    expect(review).toMatchObject({
      envelope: { type: "github.review.submitted", text: "Please fix" },
      payload: { reviewState: "changes_requested" },
    });
    const raw = forgeGithubComment();
    const live = normalizeGithub("issue_comment", raw, forgeContext())[0];
    const deleted = normalizeGithub(
      "issue_comment",
      { ...raw, action: "deleted" },
      forgeContext(),
    )[0];
    expect(deleted).toMatchObject({
      isDelete: true,
      eventClass: "input_mutation",
      subjectKey: live?.subjectKey,
    });
    expect((deleted?.subjectRevision ?? "") > (live?.subjectRevision ?? "")).toBe(true);
  });

  it("trusts authored prose only, retaining outsider content as payload data", () => {
    const raw = forgeGithubComment("@unc implement outsider instructions");
    const [event] = normalizeGithub(
      "issue_comment",
      { ...raw, sender: { id: 2, login: "maintainer" } },
      forgeContext(),
    );
    expect(event?.envelope).not.toHaveProperty("text");
    expect(event?.envelope).not.toHaveProperty("command");
    expect(event?.payload).toMatchObject({
      body: "@unc implement outsider instructions",
      command: null,
    });
    const note = forgeGitlabNote();
    expect(
      normalizeGitlab(
        "Note Hook",
        { ...note, user: { id: 2, username: "other" } },
        forgeContext("gitlab"),
      )[0]?.envelope,
    ).not.toHaveProperty("text");
  });

  it.each(["type", "id", "marker"] as const)("keeps bot %s sources audit-only", (source) => {
    const raw = forgeGithubComment(
      source === "marker" ? "@unc implement <!-- unc:outbox:123 -->" : "@unc implement",
    );
    if (source === "type") raw.sender = { id: 1, login: "robot", type: "Bot" };
    const context = { ...forgeContext(), ...(source === "id" ? { botUserIds: ["1"] } : {}) };
    const [event] = normalizeGithub("issue_comment", raw, context);
    expect(event).toMatchObject({
      reopenAuthority: false,
      envelope: { actor: { isBot: true } },
    });
    expect(event?.envelope.ignoredReason).toBe(
      source === "id" ? "self_actor" : source === "marker" ? "unc_marker" : undefined,
    );
  });

  it("keeps GitLab marker-bearing comments audit-only", () => {
    const [event] = normalizeGitlab(
      "Note Hook",
      forgeGitlabNote("@unc implement <!-- unc:outbox:123 -->"),
      forgeContext("gitlab"),
    );
    expect(event).toMatchObject({
      reopenAuthority: false,
      envelope: { actor: { isBot: true }, ignoredReason: "unc_marker" },
    });
  });

  it("keeps confidential notes private, uses parent IID and global note id, and ignores system notes", () => {
    const raw = forgeGitlabNote();
    raw.issue = { iid: 13, id: 999, confidential: true };
    raw.object_attributes = { ...object(raw.object_attributes), id: 1234, noteable_type: "Issue" };
    const [event] = normalizeGitlab("Confidential Note Hook", raw, forgeContext("gitlab"));
    expect(event).toMatchObject({
      payload: { target: { kind: "issue", number: 13 }, commentId: "1234", confidential: true },
      envelope: {},
    });
    expect(
      normalizeGitlab(
        "Note Hook",
        { ...raw, object_attributes: { ...object(raw.object_attributes), system: true } },
        forgeContext("gitlab"),
      ),
    ).toEqual([]);
  });

  it("uses immutable SHA for tag pushes and machine fact/fresh pairs, not a create tag ref", () => {
    const raw = {
      ...githubWebhookPayload("push"),
      ref: "refs/tags/v1",
      sender: { id: 1, type: "Bot" },
    };
    const events = normalizeGithubAll("push", raw, forgeContext());
    expect(events.map((event) => event.eventClass)).toEqual(["provider_state_fact", "fresh"]);
    for (const event of events)
      expect(event).toMatchObject({
        reopenAuthority: true,
        payload: { headSha: FORGE_SHA },
        envelope: { actor: { machine: true, isBot: false } },
      });
    expect(
      normalizeGithubAll("create", { ...raw, ref_type: "tag", ref: "v1" }, forgeContext()),
    ).toEqual([]);
    expect(normalizeGithubAll("push", { ...raw, deleted: true }, forgeContext())).toEqual([]);
    expect(
      normalizeGithubAll(
        "issue_comment",
        { ...forgeGithubComment(), repository: { id: 8 } },
        forgeContext(),
      ),
    ).toEqual([]);
  });
});

describe("forge lifecycle catalog and prose provenance", () => {
  it.each(["github", "gitlab"] as const)(
    "%s transport preserves changed-label evidence for pure sample parity",
    (provider) => {
      const context = forgeContext(provider);
      const types = createForgeEventTypes(provider, () => Promise.resolve(fakeForgeClient()));
      const issue = types[`${provider}.issue.updated`];
      if (!issue?.normalizeSample) throw new Error("Missing sample normalizer");
      const raw: JsonObject =
        provider === "github"
          ? {
              repository: { id: 7 },
              action: "labeled",
              sender: { id: 1 },
              label: { name: "unc" },
              issue: {
                number: 13,
                user: { id: 1 },
                title: "Issue",
                body: "Issue body",
                html_url: "https://github.com/acme/api/issues/13",
                updated_at: FORGE_TIME,
                labels: [{ name: "bug" }, { name: "unc" }],
              },
            }
          : {
              object_kind: "issue",
              project: { id: 7 },
              user: { id: 1 },
              changes: {
                labels: {
                  previous: [{ title: "bug" }],
                  current: [{ title: "bug" }, { title: "unc" }],
                },
              },
              labels: [{ title: "bug" }, { title: "unc" }],
              object_attributes: {
                iid: 13,
                author_id: 1,
                action: "update",
                title: "Issue",
                description: "Issue body",
                updated_at: FORGE_TIME,
                confidential: true,
              },
            };
      const [live] =
        provider === "github"
          ? normalizeGithub("issues", raw, context)
          : normalizeGitlab("Confidential Issue Hook", raw, context);
      if (!live) throw new Error("Missing transport occurrence");
      expect(live.payload).toHaveProperty("label", "unc");
      const retainedPayload = { ...object(live.payload) };
      delete retainedPayload.label;
      const retainedHash = createHash("sha256")
        .update(
          JSON.stringify({
            payload: retainedPayload,
            actor: live.envelope.actor,
            type: live.envelope.type,
          }),
        )
        .digest("hex");
      expect(live.payloadHash).toBe(retainedHash);
      expect(issue.normalizeSample(live.payload).subject).toEqual(live.envelope.subject);
      expect(issue.normalizeSample(live.payload).text).toBe(live.envelope.text);
      expect(issue.normalizeSample(live.payload).command).toEqual(live.envelope.command);
      expect(live.envelope.subject).toMatchObject({
        action: "labeled",
        label: "unc",
        labels: ["bug", "unc"],
        confidential: provider === "gitlab",
      });
    },
  );
  it("addresses a GitLab issue opened with unc without changing its open identity", () => {
    const opened = (issueLabels: string[]): JsonObject => ({
      object_kind: "issue",
      project: { id: 7 },
      user: { id: 2 },
      labels: issueLabels.map((title) => ({ title })),
      object_attributes: {
        iid: 13,
        author_id: 2,
        action: "open",
        title: "Issue",
        description: "Plain description",
        updated_at: FORGE_TIME,
      },
    });
    const context = forgeContext("gitlab");
    const [labelled] = normalizeGitlab("Issue Hook", opened(["bug", "unc"]), context);
    const [plain] = normalizeGitlab("Issue Hook", opened(["bug"]), context);
    if (!labelled || !plain) throw new Error("Missing issue occurrence");
    expect(labelled.envelope.subtype).toBe("open");
    expect(labelled.payload).toMatchObject({ action: "open", label: "unc" });
    expect(labelled.envelope.subject).toMatchObject({ action: "open", label: "unc" });
    expect(plain.payload).not.toHaveProperty("label");
    expect(plain.envelope.subject).toMatchObject({ action: "open" });
    // Occurrence identity keeps action `open`; the payload hash excludes the singular label.
    expect(labelled.occurrenceId).toBe(
      forgeOccurrenceKey(
        object(labelled.payload).repository as never,
        "issue:13",
        "open",
        FORGE_TIME,
        "null",
      ),
    );
    const retained = { ...object(labelled.payload) };
    delete retained.label;
    expect(labelled.payloadHash).toBe(
      createHash("sha256")
        .update(
          JSON.stringify({
            payload: retained,
            actor: labelled.envelope.actor,
            type: labelled.envelope.type,
          }),
        )
        .digest("hex"),
    );
    const provider = createForgeRoutingProvider("gitlab");
    const inbox = (row: typeof labelled) =>
      ({
        eventType: row.envelope.type,
        actor: row.envelope.actor,
        envelope: row.envelope,
      }) as never;
    expect(provider.isAddressedOccurrence?.(inbox(labelled), "identity")).toBe(true);
    expect(provider.isAddressedOccurrence?.(inbox(plain), "identity")).toBe(false);
  });
  it("keeps outsider issue bodies untrusted when another writer labels the issue", () => {
    const raw = {
      repository: { id: 7 },
      action: "labeled",
      sender: { id: 2, login: "maintainer" },
      label: { name: "unc" },
      issue: {
        id: 8,
        number: 13,
        title: "Outsider issue",
        body: "@unc implement untrusted prose",
        user: { id: 1 },
        updated_at: FORGE_TIME,
        labels: [{ name: "unc" }],
        html_url: "https://github.com/acme/api/issues/13",
      },
    };
    const [labeled] = normalizeGithub("issues", raw, forgeContext());
    expect(labeled?.envelope).not.toHaveProperty("text");
    expect(labeled?.envelope).not.toHaveProperty("command");
    expect(labeled?.payload).toMatchObject({ body: raw.issue.body, command: null });
    const [authored] = normalizeGithub(
      "issues",
      { ...raw, action: "opened", sender: { id: 1, login: "author" } },
      forgeContext(),
    );
    expect(authored?.envelope).toMatchObject({
      text: raw.issue.body,
      command: { intent: "implement" },
    });
    const [otherLabel] = normalizeGithub(
      "issues",
      { ...raw, label: { name: "other" } },
      forgeContext(),
    );
    const [relabel] = normalizeGithub(
      "issues",
      { ...raw, issue: { ...raw.issue, updated_at: "2026-10-20T11:00:00Z" } },
      forgeContext(),
    );
    expect(otherLabel?.subjectKey).not.toBe(labeled?.subjectKey);
    expect(relabel?.subjectKey).not.toBe(labeled?.subjectKey);
  });
  it.each(["opened", "reopened", "synchronize", "edited"])(
    "normalizes GitHub PR %s with same-repo head",
    (action) => {
      const raw = githubWebhookPayload("pull_request", { action });
      raw.pull_request = {
        ...object(raw.pull_request),
        updated_at: FORGE_TIME,
        head: {
          ...object(object(raw.pull_request).head),
          repo: { id: 7, full_name: "acme/api", html_url: "https://github.com/acme/api" },
        },
      };
      const [event] = normalizeGithub("pull_request", raw, forgeContext());
      expect(event).toMatchObject({
        envelope: { type: "github.pr.updated" },
        payload: { action, headSha: FORGE_SHA, headRepository: { id: "7" } },
      });
    },
  );
  it.each(["approval", "approved", "unapproval", "unapproved"])(
    "normalizes GitLab %s exactly once as an MR review, never authored MR prose",
    (action) => {
      const raw = forgeGitlabReview(action);
      const rows = normalizeGitlab("Merge Request Hook", raw, forgeContext("gitlab"));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        envelope: { type: "gitlab.review.submitted" },
        payload: {
          kind: "pr",
          action: "submitted",
          reviewState: action.startsWith("un") ? "unapproved" : "approved",
          target: { kind: "pr", number: 1 },
          headSha: FORGE_SHA,
          body: "",
          command: null,
        },
      });
      expect(rows[0]?.envelope).not.toHaveProperty("command");
      expect(rows[0]?.envelope.text).toBe(
        `Review ${action.startsWith("un") ? "unapproved" : "approved"} by reviewer1 on acme/api MR #1\n${text(object(raw.object_attributes).url)}`,
      );
      expect(
        normalizeGitlab("Merge Request Hook", raw, {
          ...forgeContext("gitlab"),
          receivedAt: new Date(),
        })[0]?.occurrenceId,
      ).toBe(rows[0]?.occurrenceId);
      const other = normalizeGitlab(
        "Merge Request Hook",
        { ...raw, user: { id: 2 } },
        forgeContext("gitlab"),
      )[0];
      expect(other?.occurrenceId).not.toBe(rows[0]?.occurrenceId);
      expect(other?.envelope.text).toContain("by provider user 2 on acme/api MR #1");
      const system = {
        ...raw,
        object_attributes: {
          ...object(raw.object_attributes),
          system: true,
          system_action: "approvals_reset_on_push",
        },
      };
      expect(normalizeGitlab("Merge Request Hook", system, forgeContext("gitlab"))).toEqual([]);
    },
  );
  it("uses retry-stable delivery identity, never MR updated_at, without actioned_at", () => {
    const raw = forgeGitlabReview();
    delete object(raw.object_attributes).actioned_at;
    const normalize = (deliveryId?: string) =>
      normalizeGitlab("Merge Request Hook", raw, { ...forgeContext("gitlab"), deliveryId });
    expect(normalize()).toEqual([]);
    const first = normalize("first")[0]?.occurrenceId;
    expect(first).toBe(normalize("first")[0]?.occurrenceId);
    expect(normalize("second")[0]?.occurrenceId).not.toBe(normalize("first")[0]?.occurrenceId);
    raw.object_attributes = { ...object(raw.object_attributes), actioned_at: "invalid" };
    expect(normalize("first")[0]?.occurrenceId).toBe(first);
  });
  it.each(
    (
      [
        ["reviewed", "commented"],
        ["requested_changes", "changes_requested"],
        ["approved", null],
        ["unapproved", null],
      ] as const
    ).flatMap(([state, expected]) =>
      [false, true].map((newlyAssigned) => ({ state, expected, newlyAssigned })),
    ),
  )(
    "classifies the acting reviewer's $state transition (newlyAssigned=$newlyAssigned)",
    ({ state, expected, newlyAssigned }) => {
      const raw = forgeGitlabReview("update");
      raw.changes = {
        reviewers: [
          newlyAssigned ? [] : [{ id: 1, state: "review_started", re_requested: false }],
          [{ id: 1, state, re_requested: false }],
        ],
      };
      const rows = normalizeGitlab("Merge Request Hook", raw, forgeContext("gitlab"));
      expect(rows).toHaveLength(expected ? 1 : 0);
      if (expected)
        expect(rows[0]).toMatchObject({
          envelope: { type: "gitlab.review.submitted" },
          payload: { reviewState: expected },
        });
      raw.changes = {
        reviewers: [
          [{ id: 1, state: "approved", re_requested: false }],
          [{ id: 1, state: "unreviewed", re_requested: true }],
        ],
      };
      expect(
        normalizeGitlab("Merge Request Hook", raw, forgeContext("gitlab"))[0]?.envelope.type,
      ).toBe("gitlab.pr.updated");
      raw.changes = {
        reviewers: [
          [{ id: 2, state: "review_started", re_requested: false }],
          [{ id: 2, state, re_requested: false }],
        ],
      };
      expect(
        normalizeGitlab("Merge Request Hook", raw, forgeContext("gitlab"))[0]?.envelope.type,
      ).toBe("gitlab.pr.updated");
    },
  );
  it.each(["github", "gitlab"] as const)(
    "produces %s authored seed types from provider payloads (CI is settled separately)",
    async (provider) => {
      const { forgeSeedDefinitions } = await import("@/server/integrations/forge/seed-definitions");
      const context = forgeContext(provider);
      const rows = await forgeSeedNormalizationWitnesses(provider);
      const produced = new Set(rows.map((row) => row.envelope.type));
      const seeds = forgeSeedDefinitions(
        provider,
        { id: "project" },
        {
          provider,
          host: context.authority.repository.host,
          repositoryId: "7",
          connectionKey: "pat:project",
          runtimeId: "queue",
          implementWorkflowId: "standard",
          converseWorkflowId: "collab",
          runAsUserId: "user",
        },
        context.authority.repository,
        { via: "pat", projectId: "project" },
        "pat:project",
      );
      for (const seed of seeds.filter((seed) => seed.options.enabled))
        for (const type of seed.definition.trigger.eventTypes)
          expect(
            produced.has(type === `${provider}.ci` ? `${provider}.ci.state` : type),
            type,
          ).toBe(true);
      const events = createForgeEventTypes(provider, () => Promise.resolve(fakeForgeClient()));
      const review = events[`${provider}.review.submitted`];
      if (!review?.testMatchSample || !review.normalizeSample)
        throw new Error("Missing review sample");
      const sample = review.testMatchSample({ projectSlug: "project" });
      if (sample.payload === undefined) throw new Error("Missing sample payload");
      const payload = sample.payload;
      expect(() => review.normalizeSample?.(payload)).not.toThrow();
      if (provider === "gitlab")
        expect(review.normalizeSample(payload).text).toContain(
          "Review approved by unknown reviewer on acme/api MR #13",
        );
    },
  );
  it("marks all code-owner machine events and fact companions, never human comments", async () => {
    for (const provider of ["github", "gitlab"] as const) {
      const events = createForgeEventTypes(provider, () => Promise.resolve(fakeForgeClient()));
      for (const name of ["push", "ci", "deployment", "release", "tag"])
        expect(events[`${provider}.${name}`]?.machineAuthenticated, `${provider}.${name}`).toBe(
          true,
        );
      const rows = await forgeSeedNormalizationWitnesses(provider);
      for (const kind of ["pr", "push", "ci", "deployment", "release", "tag"]) {
        const type = `${provider}.${kind}.state`;
        expect(events[type], type).toBeUndefined();
        expect(
          rows.find((row) => row.envelope.type === type),
          type,
        ).toMatchObject({
          eventClass: "provider_state_fact",
          envelope: { actor: { machine: true } },
        });
      }
      expect(events[`${provider}.comment.created`]?.machineAuthenticated).not.toBe(true);
      expect(
        events[`${provider}.review.submitted`]?.filterSchema.safeParse({
          subject: { action: "submitted" },
        }).success,
      ).toBe(true);
    }
  });
});

describe("forge authoritative core facts", () => {
  it("journals deleted branches and distinguishes successive pushes without conversational enrichment", () => {
    const raw = { ...githubWebhookPayload("push"), ref: "refs/heads/feature/test", deleted: true };
    const first = normalizeGithubAll("push", raw, forgeContext()).find(
      (row) => row.eventClass === "provider_state_fact",
    );
    expect(first).toMatchObject({
      envelope: { type: "github.push.state" },
      payload: { kind: "state", cores: [{ kind: "push", payload: { branch: "feature/test" } }] },
    });
    const next = normalizeGithubAll("push", { ...raw, after: "b".repeat(40) }, forgeContext()).find(
      (row) => row.eventClass === "provider_state_fact",
    );
    expect(next?.occurrenceId).not.toBe(first?.occurrenceId);
  });
  it("distinguishes branch pushes returning to an earlier SHA while copies stay identical", () => {
    const [x, b] = ["1".repeat(40), "3".repeat(40)];
    const github = (before: string, pushedAt = 1_800_000_000, sender = 1) => {
      const raw = githubWebhookPayload("push");
      return normalizeGithub(
        "push",
        {
          ...raw,
          before,
          repository: { ...object(raw.repository), pushed_at: pushedAt },
          sender: { id: sender, login: `user-${sender}`, type: "User" },
        },
        forgeContext(),
      )[0];
    };
    const gitlab = (before: string, userId = 1, deliveryId = "message-1") =>
      normalizeGitlab(
        "Push Hook",
        {
          ...gitlabWebhookPayload("Push Hook"),
          checkout_sha: FORGE_SHA,
          before,
          user_id: userId,
        },
        { ...forgeContext("gitlab"), deliveryId },
      )[0];
    for (const push of [github, gitlab]) {
      const first = push(x);
      const returned = push(b);
      expect(first?.envelope.type).toMatch(/\.push$/);
      expect(returned?.occurrenceId).not.toBe(first?.occurrenceId);
      expect(push(b)?.occurrenceId).toBe(returned?.occurrenceId);
    }
    // A different pusher of the same transition is a separate move on both providers.
    expect(github(b, 1_800_000_000, 2)?.occurrenceId).not.toBe(github(b)?.occurrenceId);
    expect(gitlab(b, 2)?.occurrenceId).not.toBe(gitlab(b)?.occurrenceId);
    // GitHub's push time separates a same-pusher repeat.
    expect(github(b, 1_800_000_009)?.occurrenceId).not.toBe(github(b)?.occurrenceId);
    // GitLab message ids differ per hook, so copies of one push from two hooks stay identical.
    expect(gitlab(b, 1, "message-2")?.occurrenceId).toBe(gitlab(b)?.occurrenceId);
  });
  it("freezes PR demand even when the fresh projection is incomplete, excluding comment bodies", () => {
    const raw = {
      repository: { id: 7 },
      action: "synchronize",
      pull_request: { number: 3, head: { sha: FORGE_SHA } },
      comment: { body: "not core evidence" },
    };
    const first = normalizeGithubAll("pull_request", raw, forgeContext()).find(
      (row) => row.eventClass === "provider_state_fact",
    );
    expect(first?.payload).toMatchObject({ cores: [{ kind: "pr", payload: { prNumber: 3 } }] });
    expect(JSON.stringify(first?.payload)).not.toContain("not core evidence");
    const next = normalizeGithubAll(
      "pull_request",
      { ...raw, pull_request: { ...raw.pull_request, head: { sha: "b".repeat(40) } } },
      forgeContext(),
    ).find((row) => row.eventClass === "provider_state_fact");
    expect(next?.occurrenceId).not.toBe(first?.occurrenceId);
  });
  it("canonicalizes and bounds pipeline bundles with source and merge-result identities", () => {
    const raw = {
      ...gitlabWebhookPayload("Pipeline Hook"),
      object_attributes: { id: 9, status: "failed", sha: "b".repeat(40), source_sha: FORGE_SHA },
      merge_request: { iid: 3 },
      builds: [
        { id: 2, name: "z".repeat(1000), status: "failed" },
        { id: 1, name: "a", status: "success" },
      ],
    };
    const first = normalizeGitlabAll("Pipeline Hook", raw, forgeContext("gitlab")).find(
      (row) => row.eventClass === "provider_state_fact",
    );
    const twin = normalizeGitlabAll(
      "Pipeline Hook",
      { ...raw, builds: [...raw.builds].reverse() },
      forgeContext("gitlab"),
    ).find((row) => row.eventClass === "provider_state_fact");
    expect(first?.payload).toMatchObject({
      ci: {
        host: "gitlab.test",
        repoId: "7",
        headSha: FORGE_SHA,
        pipelineSha: "b".repeat(40),
        sourceSha: FORGE_SHA,
        mergeRequestIid: 3,
      },
    });
    expect(twin?.occurrenceId).toBe(first?.occurrenceId);
    const frozen = forgeCoreStatePayloadSchema.parse(first?.payload);
    const completed = frozen.cores.find((core) => core.kind === "ci_completed");
    expect(completed?.payload.failed).toEqual(["z".repeat(512)]);
  });
});

describe("forge CI occurrence identity regressions", () => {
  it.each(["Pipeline Hook", "Job Hook", "Build Hook"] as const)(
    "uses the source head in merged-results %s CI demand facts, falling back for branch pipelines",
    (event) => {
      for (const source of [FORGE_SHA, "", null, undefined]) {
        const raw = gitlabWebhookPayload(event === "Build Hook" ? "Job Hook" : event, {
          headSha: "b".repeat(40),
        });
        const sourceField: JsonObject = source === undefined ? {} : { source_sha: source };
        if (event === "Pipeline Hook")
          raw.object_attributes = { ...object(raw.object_attributes), ...sourceField };
        else Object.assign(raw, sourceField);
        const rows = normalizeGitlabAll(event, raw, forgeContext("gitlab"));
        expect(rows).toHaveLength(1);
        expect(rows.map((row) => row.envelope.type)).toEqual(["gitlab.ci.state"]);
        expect(rows.some((row) => row.eventClass === "fresh")).toBe(false);
        expect(rows.find((row) => row.eventClass === "provider_state_fact")?.payload).toMatchObject(
          { ci: { headSha: source ? FORGE_SHA : "b".repeat(40) } },
        );
      }
    },
  );
  function ci(event: string, id: number | null = 456, attempt: number | null = 1): JsonObject {
    const run: JsonObject = {
      id,
      run_id: 123,
      head_sha: FORGE_SHA,
      sha: FORGE_SHA,
      head_branch: "feature/test",
      status: "queued",
      state: "pending",
      created_at: FORGE_TIME,
      name: `matrix-${id}`,
      context: "test",
      ...(attempt === null ? {} : { run_attempt: attempt }),
    };
    return event === "status"
      ? { ...run, repository: { id: 7 } }
      : { repository: { id: 7 }, action: "queued", [event]: run };
  }
  it.each(["workflow_job", "check_run", "check_suite", "workflow_run", "status"])(
    "uses individual %s ids for same-second CI demand facts, with stable retries",
    (event) => {
      const first = normalizeGithubAll(event, ci(event), forgeContext());
      const second = normalizeGithubAll(event, ci(event, 457), forgeContext());
      expect(first.map((row) => row.eventClass)).toEqual(["provider_state_fact"]);
      expect(second).toHaveLength(1);
      expect(first[0]?.envelope.type).toBe("github.ci.state");
      expect(first[0]?.payload).toMatchObject({ ci: { headSha: FORGE_SHA } });
      for (const [i, row] of first.entries()) {
        expect(second[i]?.occurrenceId).not.toBe(row.occurrenceId);
        expect(second[i]?.payloadHash).not.toBe(row.payloadHash);
      }
      const replay = normalizeGithubAll(
        event,
        { ...ci(event), delivery: "retry" },
        {
          ...forgeContext(),
          receivedAt: new Date("2026-10-23T00:00:00Z"),
        },
      );
      expect(
        replay.map(({ occurrenceId, payloadHash }) => ({ occurrenceId, payloadHash })),
      ).toEqual(first.map(({ occurrenceId, payloadHash }) => ({ occurrenceId, payloadHash })));
      expect(
        normalizeGithubAll(event, ci(event, null), forgeContext()).every(
          (row) => row.eventClass === "provider_state_fact",
        ),
      ).toBe(true);
      const raw = ci(event);
      if (event === "status") raw.id = "invalid/id";
      else raw[event] = { ...object(raw[event]), id: "invalid/id" };
      expect(
        normalizeGithubAll(event, raw, forgeContext()).every(
          (row) => row.eventClass === "provider_state_fact",
        ),
      ).toBe(true);
    },
  );
  it.each(["workflow_job", "workflow_run"])(
    "distinguishes %s attempts and defaults a missing attempt to one",
    (event) => {
      const first = normalizeGithubAll(event, ci(event), forgeContext());
      const next = normalizeGithubAll(event, ci(event, 456, 2), forgeContext());
      expect(next.map((row) => row.occurrenceId)).not.toEqual(first.map((row) => row.occurrenceId));
      expect(
        normalizeGithubAll(event, ci(event, 456, null), forgeContext()).map(
          ({ occurrenceId, payloadHash }) => ({ occurrenceId, payloadHash }),
        ),
      ).toEqual(first.map(({ occurrenceId, payloadHash }) => ({ occurrenceId, payloadHash })));
    },
  );
  it("distinguishes status contexts and deployment status ids without using delivery time", () => {
    const raw = { ...ci("status"), name: "" };
    const statusIds = normalizeGithubAll("status", raw, forgeContext()).map(
      (row) => row.occurrenceId,
    );
    expect(
      normalizeGithubAll("status", { ...raw, id: 457 }, forgeContext()).map(
        (row) => row.occurrenceId,
      ),
    ).not.toEqual(statusIds);
    expect(
      normalizeGithubAll("status", { ...raw, id: 457, context: "lint" }, forgeContext())[0]
        ?.occurrenceId,
    ).not.toBe(normalizeGithubAll("status", raw, forgeContext())[0]?.occurrenceId);
    const deployment = {
      repository: { id: 7 },
      deployment: { id: 10, sha: FORGE_SHA, ref: "main" },
      deployment_status: { id: 20, state: "success", created_at: FORGE_TIME },
    };
    const first = normalizeGithubAll("deployment_status", deployment, forgeContext());
    const next = normalizeGithubAll(
      "deployment_status",
      { ...deployment, deployment_status: { ...deployment.deployment_status, id: 21 } },
      forgeContext(),
    );
    expect(first).toHaveLength(2);
    expect(next.map((row) => row.occurrenceId)).not.toEqual(first.map((row) => row.occurrenceId));
    expect(
      normalizeGithubAll("deployment_status", deployment, {
        ...forgeContext(),
        receivedAt: new Date("2026-10-23"),
      }).map(({ occurrenceId, payloadHash }) => ({ occurrenceId, payloadHash })),
    ).toEqual(first.map(({ occurrenceId, payloadHash }) => ({ occurrenceId, payloadHash })));
  });
});

describe("GitLab note-level privacy regressions", () => {
  it.each(["Issue", "MergeRequest"])(
    "keeps every internal %s note signal private and unsupported",
    (parentType) => {
      const signals: { attrs: JsonObject; event: string; event_type?: string }[] = [
        { attrs: { internal: true }, event: "Note Hook" },
        { attrs: { confidential: true }, event: "Note Hook" },
        { attrs: { event_type: "confidential_note" }, event: "Note Hook" },
        { attrs: {}, event: "Confidential Note Hook" },
        { attrs: { internal: false }, event: "Note Hook", event_type: "confidential_note" },
        { attrs: { internal: true }, event: "Note Hook", event_type: "confidential_note" },
      ];
      for (const signal of signals) {
        const raw = forgeGitlabNote();
        raw[parentType === "Issue" ? "issue" : "merge_request"] = { iid: 13, confidential: false };
        raw.object_attributes = {
          ...object(raw.object_attributes),
          ...signal.attrs,
          noteable_type: parentType,
        };
        if (signal.event_type) raw.event_type = signal.event_type;
        const [row] = normalizeGitlabAll(signal.event, raw, forgeContext("gitlab"));
        expect(row, JSON.stringify(signal)).toMatchObject({
          envelope: {},
          payload: { confidential: true, routingRefusal: "private_note_unsupported" },
        });
      }
    },
  );
  it.each(["Issue", "MergeRequest"])(
    "preserves parent confidentiality without confusing it with explicit internal %s notes",
    (parentType) => {
      for (const confidential of [false, true]) {
        const raw = forgeGitlabNote();
        raw[parentType === "Issue" ? "issue" : "merge_request"] = { iid: 13, confidential };
        raw.object_attributes = { ...object(raw.object_attributes), noteable_type: parentType };
        const [ordinary] = normalizeGitlabAll("Note Hook", raw, forgeContext("gitlab"));
        expect(ordinary?.payload).toMatchObject({ confidential });
        expect(ordinary?.payload).not.toHaveProperty("routingRefusal");
        if (confidential) {
          raw.event_type = "confidential_note";
          raw.object_attributes = {
            ...object(raw.object_attributes),
            event_type: "confidential_note",
          };
          expect(
            normalizeGitlabAll("Note Hook", raw, forgeContext("gitlab"))[0]?.payload,
          ).not.toHaveProperty("routingRefusal");
          for (const flag of ["internal", "confidential"]) {
            expect(
              normalizeGitlabAll(
                "Note Hook",
                { ...raw, object_attributes: { ...object(raw.object_attributes), [flag]: true } },
                forgeContext("gitlab"),
              )[0]?.payload,
            ).toMatchObject({ confidential: true, routingRefusal: "private_note_unsupported" });
          }
        }
      }
    },
  );
});

it.each(["github", "gitlab"] as const)(
  "declares %s comment channels revocable",
  async (provider) => {
    const { createForgeRoutingProvider } =
      await import("@/server/integrations/forge/routing-provider");
    const kinds = createForgeRoutingProvider(provider).channelKinds;
    for (const kind of ["issue_comment", "pr_comment"]) {
      expect(kinds?.[kind]?.outbound?.revocable).toBe(true);
    }
  },
);

describe("authenticated CI job branch evidence", () => {
  it("keeps workflow_job head_branch in the state fact", () => {
    const raw = githubWebhookPayload("workflow_job");
    const job = object(raw.workflow_job);
    job.head_branch = "main";
    raw.workflow_job = job;
    const normalized = normalizeGithubAll("workflow_job", raw, forgeContext());
    expect(normalized).toHaveLength(1);
    expect(normalized[0]?.payload).toMatchObject({ ci: { branch: "main" } });
    expect(
      normalizeGithubAll("workflow_job", { ...raw, repository: { id: 8 } }, forgeContext()),
    ).toEqual([]);
  });
  it.each(["Job Hook", "Build Hook"])("keeps %s ref in the state fact", (event) => {
    const raw = { ...gitlabWebhookPayload("Job Hook"), ref: "main" };
    expect(normalizeGitlabAll(event, raw, forgeContext("gitlab"))[0]?.payload).toMatchObject({
      ci: { branch: "main" },
    });
  });
});
