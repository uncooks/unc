import {
  Children,
  createElement,
  isValidElement,
  type EffectCallback,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type HookValue = object | string | number | boolean | null | undefined;
const interaction = vi.hoisted(() => ({
  active: false,
  effects: [] as EffectCallback[],
  states: [] as HookValue[],
  refs: [] as { current: HookValue }[],
  stateIndex: 0,
  refIndex: 0,
  fetch: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
}));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useEffect: (...args: Parameters<typeof actual.useEffect>) => {
      if (!interaction.active) actual.useEffect(...args);
      else interaction.effects.push(args[0]);
    },
    useId: () => (interaction.active ? "embed-publication-group" : actual.useId()),
    useCallback: <Args extends never[], Result>(
      callback: (...args: Args) => Result,
      deps: readonly object[],
    ): ((...args: Args) => Result) =>
      interaction.active ? callback : actual.useCallback(callback, deps),
    useRef: <T>(initial: T) => {
      if (!interaction.active) return actual.useRef(initial);
      const index = interaction.refIndex++;
      interaction.refs[index] ??= { current: initial as HookValue };
      return interaction.refs[index] as { current: T };
    },
    useState: <T>(initial: T | (() => T)) => {
      if (!interaction.active) return actual.useState(initial);
      const index = interaction.stateIndex++;
      if (!(index in interaction.states))
        interaction.states[index] = (
          typeof initial === "function" ? (initial as () => T)() : initial
        ) as HookValue;
      return [
        interaction.states[index] as T,
        (next: T | ((current: T) => T)) => {
          interaction.states[index] = (
            typeof next === "function"
              ? (next as (current: T) => T)(interaction.states[index] as T)
              : next
          ) as HookValue;
        },
      ];
    },
  };
});
// The embed page has no app Providers and a nonce CSP: modules that need
// either must stay out of its import graph.
const appOnly = vi.hoisted(() => ({ sonner: 0, diagramDiffBlock: 0, providers: 0 }));
vi.mock("sonner", async (importOriginal) => {
  appOnly.sonner += 1;
  return importOriginal();
});
vi.mock("@/components/diagram-diff-block", async (importOriginal) => {
  appOnly.diagramDiffBlock += 1;
  return importOriginal();
});
vi.mock("@/components/providers", async (importOriginal) => {
  appOnly.providers += 1;
  return importOriginal();
});

vi.mock("@/hooks/use-now", () => ({ useNow: () => new Date("2026-10-24T00:00:00Z") }));

vi.mock("@/hooks/use-keyboard-inset", () => ({ useKeyboardInset: () => 0 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsNarrow: () => false }));
vi.mock("@/components/ui/scroll-area", async () => {
  const { createElement: h } = await import("react");
  return {
    ScrollArea: ({ children }: { children?: ReactNode }) => h("div", null, children),
  };
});
vi.mock("@/components/diff-review/diff-pane", async () => {
  const { createElement: h } = await import("react");
  return {
    getChangeKey: () => "change",
    DiffPane: (props: { onLineClick?: () => void }) =>
      h("div", {
        "data-testid": "mock-diff-pane",
        "data-commentable": props.onLineClick ? "yes" : "no",
      }),
  };
});

import {
  SlackReviewActions,
  SlackReviewDocumentChanges,
  SlackReviewEmbed,
  applySlackReviewOutcome,
  slackReviewActionLayout,
  slackReviewOutcomeLine,
  slackReviewRefreshDelay,
} from "@/components/slack-review-embed";
import {
  ResultPublicationConfirmation,
  publicationChoiceKey,
} from "@/components/result-publication-confirmation";
import { PublicationManagementControls } from "@/components/result-publication-controls";
import { flushMicrotasks as flushComponentMicrotasks } from "../helpers/upload-ownership";
import { isJsonObject, jsonValueSchema, type JsonObject } from "@/lib/json-value";
import type { SlackReviewPublicationChoiceJson } from "@/server/integrations/slack/review-capability";
import type { MemberResultDecision } from "@/server/engine/results/member-decision";
import type { SlackReviewViewJson } from "@/server/integrations/slack/review-capability";

function actions(allowed: MemberResultDecision[]): string {
  return renderToStaticMarkup(
    createElement(SlackReviewActions, {
      allowed,
      pending: null,
      rejectOpen: false,
      onDecide: vi.fn(),
      onToggleReject: vi.fn(),
    }),
  );
}

/** The opening tag of the button carrying `testId`. */
function buttonTag(html: string, testId: string): string {
  const tag = new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0];
  if (!tag) throw new Error(`button ${testId} missing`);
  return tag;
}

function view(overrides: Partial<SlackReviewViewJson>): SlackReviewViewJson {
  return {
    taskTitle: "#4 Docs review",
    resultRef: "unc://docs/result/4",
    attempt: {
      ref: "unc://docs/result/4-1",
      number: 1,
      state: "submitted",
      summary: "Review <b>this</b>",
      submittedAt: "2026-10-01T00:00:00.000Z",
    },
    status: "ready_for_review",
    items: [
      {
        id: "item-1",
        position: 0,
        type: "document_proposal",
        role: "primary",
        title: "Launch notes",
        publishStatus: null,
        publishFailureReason: null,
        publicationRetry: null,
        typeLabel: "document proposal",
        code: null,
        sourceUnavailable: false,
        href: null,
        diff: {
          target: { kind: "proposal_diff", proposalRef: "unc://docs/document/7/proposal/1" },
          documentRef: "unc://docs/document/7",
          fromRef: null,
          toRef: "unc://docs/document/7/proposal/1",
          document: {
            projectSlug: "docs",
            sequence: 7,
            placement: "task",
            sourceTaskRef: null,
            backing: "native",
          },
          from: null,
          to: {
            ref: "unc://docs/document/7/proposal/1",
            sourceKind: "document_proposal",
            title: "Launch notes",
            kind: "general",
            body: "<script>x</script>",
          },
          fields: [
            { field: "title", before: "", after: "Launch notes" },
            { field: "body", before: "", after: "<script>x</script>", patch: "@@ -0,0 +1 @@" },
          ],
        },
      },
    ],
    reviews: [],
    allowedActions: ["accept", "accept_and_publish", "request_changes"],
    ...overrides,
  };
}

function embed(input: SlackReviewViewJson): string {
  return renderToStaticMarkup(
    createElement(SlackReviewEmbed, {
      token: "t".repeat(43),
      nonce: "bm9uY2U=",
      initialView: input,
    }),
  );
}

type EmbedItem = SlackReviewViewJson["items"][number];

function documentChanges(item: EmbedItem): string {
  return renderToStaticMarkup(createElement(SlackReviewDocumentChanges, { item, nested: false }));
}

function editedDocument(fields: NonNullable<EmbedItem["diff"]>["fields"]): EmbedItem {
  const [item] = view({}).items;
  if (!item?.diff) throw new Error("document fixture missing");
  return {
    ...item,
    diff: {
      ...item.diff,
      fromRef: "unc://docs/document/7-1",
      from: {
        ref: "unc://docs/document/7-1",
        sourceKind: "document_revision",
        title: "Draft notes",
        kind: "general",
        body: "Old body.",
      },
      fields,
    },
  };
}

it("keeps sonner, diagram blocks and app Providers out of the embed, expanded documents included", () => {
  documentChanges(
    editedDocument([{ field: "body", before: "Old body.", after: "New body.", patch: "@@" }]),
  );
  expect(appOnly).toEqual({ sonner: 0, diagramDiffBlock: 0, providers: 0 });
});

describe("Slack review embed actions", () => {
  it("draws each button only for an allowed decision", () => {
    expect(slackReviewActionLayout(["request_changes"])).toEqual({
      primary: null,
      acceptInMenu: false,
      reject: true,
    });
    expect(slackReviewActionLayout(["accept", "request_changes"])).toEqual({
      primary: "accept",
      acceptInMenu: false,
      reject: true,
    });
    expect(slackReviewActionLayout(["accept", "accept_and_publish", "request_changes"])).toEqual({
      primary: "accept_and_publish",
      acceptInMenu: true,
      reject: true,
    });
    expect(slackReviewActionLayout([])).toEqual({
      primary: null,
      acceptInMenu: false,
      reject: false,
    });
  });

  it("offers Approve without acceptance/publishing and keeps the attempt submitted", () => {
    expect(slackReviewActionLayout(["approve", "request_changes"])).toEqual({
      primary: "approve",
      acceptInMenu: false,
      reject: true,
    });
    const html = actions(["approve", "request_changes"]);
    expect(html).toContain('data-testid="slack-review-approve"');
    expect(html).toContain("Approve");
    expect(buttonTag(html, "slack-review-approve")).toContain("btn-attention");
    expect(buttonTag(html, "slack-review-reject")).not.toContain("btn-attention");
    expect(html).not.toContain('data-testid="slack-review-accept"');
    expect(html).not.toContain("slack-review-publish");
    expect(applySlackReviewOutcome(view({}), "approved")).toMatchObject({
      status: "approved_awaiting_goal",
      attempt: { state: "submitted" },
    });
  });

  it("renders Reject alone while acceptance is refused", () => {
    const html = actions(["request_changes"]);
    expect(html).toContain('data-testid="slack-review-reject"');
    expect(html).not.toContain("slack-review-accept");
    expect(html).not.toContain("slack-review-publish");
  });

  it("renders Accept and Reject without publish, and Publish with its menu with it", () => {
    const plain = actions(["accept", "request_changes"]);
    expect(plain).toContain('data-testid="slack-review-accept"');
    expect(plain).not.toContain("slack-review-publish");
    // Decisions wear the attention tone; Request changes stays neutral.
    expect(buttonTag(plain, "slack-review-accept")).toContain("btn-attention");
    expect(buttonTag(plain, "slack-review-reject")).not.toContain("btn-attention");
    const publish = actions(["accept", "accept_and_publish", "request_changes"]);
    expect(publish).toContain('data-testid="slack-review-publish-primary"');
    expect(publish).toContain('data-testid="slack-review-publish-chevron"');
    expect(buttonTag(publish, "slack-review-publish-primary")).toContain("btn-attention");
    expect(buttonTag(publish, "slack-review-publish-chevron")).toContain("btn-attention");
    expect(publish).toContain(">Publish<");
    expect(publish).not.toContain('data-testid="slack-review-accept"');
  });
});

describe("Slack review embed page", () => {
  it("shows the readable status, collapsed document lines and the action bar for a decidable attempt", () => {
    const html = embed(view({}));
    expect(html).toContain("#4 Docs review");
    expect(html).not.toContain("unc://docs/result");
    expect(html.split("Ready for review")).toHaveLength(2);
    expect(html).toContain('data-testid="slack-review-item-toggle"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-testid="slack-review-document-changes"');
    expect(html).not.toMatch(/document-diff-field-|diff-gutter|Comment on/);
    // Ref pills draw their icons from the mounted sprite.
    expect(html).toContain('id="ref-icon-');
    expect(html).toContain('data-testid="slack-review-actions"');
    expect(html).toContain("Review &lt;b&gt;this&lt;/b&gt;");
    expect(html).not.toContain("<script>x</script>");
  });

  it("renders the summary as embed-safe Markdown with no clamp", () => {
    const html = embed(
      view({
        attempt: {
          ...view({}).attempt,
          summary:
            "## Shipped\n\n**All** done, see [PR](https://git.example/pr/1) and unc://docs/task/4",
        },
      }),
    );
    expect(html).toContain('class="md-prose');
    expect(html).not.toContain("line-clamp");
    expect(html).toContain("<h2");
    expect(html).toContain("<strong>All</strong>");
    expect(html).toContain(
      'href="https://git.example/pr/1" target="_blank" rel="noopener noreferrer"',
    );
    expect(html).not.toContain('href="unc://');
  });

  it("lists every item as a Result line, primary first and the rest behind supporting", () => {
    const base = view({});
    const [document] = base.items;
    if (!document) throw new Error("document fixture missing");
    const line = (
      id: string,
      overrides: Partial<SlackReviewViewJson["items"][number]>,
    ): SlackReviewViewJson["items"][number] => ({
      ...document,
      id,
      type: "artifact",
      diff: null,
      typeLabel: "screenshot",
      ...overrides,
    });
    const html = embed(
      view({
        items: [
          line("code", {
            type: "repository_snapshot",
            title: "feature/x",
            typeLabel: "code",
            code: {
              branch: "feature/x",
              headSha: "0123456789abcdef",
              pullRequest: { provider: "github", number: 12 },
            },
            href: "https://git.example/pr/12",
          }),
          line("shot", {
            role: "supporting",
            title: "Before",
            href: "https://unc.example/acme/docs/4?ref=unc%3A%2F%2Fdocs%2Fresult%2F4-1%2F2",
          }),
          line("gone", { role: "supporting", title: "Gone", sourceUnavailable: true }),
          document,
        ],
      }),
    );
    expect(html.split('data-testid="result-items"')).toHaveLength(2);
    // Primary items keep their attempt order, the document among them, before the fold.
    const code = html.indexOf("feature/x");
    const doc = html.indexOf('data-testid="slack-review-item"');
    const fold = html.indexOf('data-testid="result-items-more"');
    expect(code).toBeGreaterThan(-1);
    expect(code).toBeLessThan(doc);
    expect(doc).toBeLessThan(fold);
    expect(html).toContain("012345678");
    expect(html).toContain(" · PR #12");
    expect(html).toMatch(
      /<a data-testid="slack-review-item-line" href="https:\/\/git\.example\/pr\/12"[^>]* target="_blank" rel="noopener noreferrer"/,
    );
    expect(html).toContain("2 supporting");
    // Supporting items stay folded until the reader opens them.
    expect(html).not.toContain("Before");
    expect(html).not.toContain('<span class="chip">');
    expect(html.split('data-testid="slack-review-item"')).toHaveLength(2);
  });

  it("is read-only with no action bar once the attempt is decided", () => {
    const html = embed(
      view({
        attempt: { ...view({}).attempt, state: "changes_requested" },
        status: "changes_requested",
        allowedActions: [],
        reviews: [
          {
            decision: "changes_requested",
            actor: "Ada",
            documentPublication: null,
            publicationControls: { canRetry: false, failureReason: null },
            createdAt: "2026-10-01T00:01:00.000Z",
          },
        ],
      }),
    );
    expect(html).toContain('data-testid="slack-review-outcome">Rejected by Ada</p>');
    expect(html.split("Changes requested")).toHaveLength(2);
    expect(html).not.toContain('data-testid="slack-review-actions"');
  });

  it("links a confirmed published Canvas from its expanded document", () => {
    const base = view({});
    const item = base.items[0];
    if (!item) throw new Error("document fixture missing");
    const html = documentChanges({
      ...item,
      publishStatus: "published",
      canvasUrl: "https://app.slack.com/docs/T1/F1",
    });
    expect(html).toContain('data-testid="slack-review-open-canvas"');
    expect(html).toContain('href="https://app.slack.com/docs/T1/F1"');
    expect(html).toContain("Open Canvas");
  });

  it("shows the per-document Canvas publish status", () => {
    const base = view({});
    const [item] = base.items;
    if (!item) throw new Error("missing item");
    const html = embed(
      view({
        status: "accepted",
        allowedActions: [],
        items: [{ ...item, publishStatus: "published" }],
      }),
    );
    expect(html).toContain("Published to Canvas");
    expect(html).toContain("Accepted");
  });
});

describe("Slack review embed expanded document", () => {
  it("renders a new document in full, as escaped Markdown", () => {
    const [item] = view({}).items;
    if (!item?.diff) throw new Error("document fixture missing");
    const html = documentChanges({
      ...item,
      diff: { ...item.diff, to: { ...item.diff.to, body: "## First\n\nNew <b>body</b>." } },
    });
    expect(html).toContain('data-testid="slack-review-document-body"');
    expect(html).toMatch(/<h2[^>]*>First<\/h2>/);
    expect(html).toContain("New &lt;b&gt;body&lt;/b&gt;.");
    expect(html).not.toContain('data-testid="slack-review-document-diff"');
    expect(html).not.toContain('data-testid="document-diff-scalar-changes"');
  });

  it("renders an edited document as its title/kind changes and a changed-blocks Markdown diff", () => {
    const html = documentChanges(
      editedDocument([
        { field: "title", before: "Draft notes", after: "Launch notes" },
        { field: "kind", before: "general", after: "runbook" },
        { field: "body", before: "Old body.", after: "New body.", patch: "@@" },
      ]),
    );
    expect(html).toContain('<del class="doc-scalar-deleted">Draft</del>');
    expect(html).toContain('<ins class="doc-scalar-inserted">Launch</ins>');
    expect(html).toContain("Kind: general → runbook");
    expect(html).toContain('data-testid="slack-review-document-diff"');
    expect(html).toContain("milkdown-wrap");
    expect(html).not.toMatch(/document-diff-field-|diff-gutter|Comment on/);
  });

  it("says so when the body diff draws nothing", () => {
    // The page's first state is the diff's outcome.
    interaction.active = true;
    interaction.states = ["no_visible_change"];
    interaction.stateIndex = 0;
    try {
      const html = documentChanges(
        editedDocument([{ field: "body", before: "a **b**", after: "a __b__", patch: "@@" }]),
      );
      expect(html).toContain("No visible changes in the body.");
      expect(html).not.toContain('data-testid="slack-review-document-diff"');
    } finally {
      interaction.active = false;
      interaction.states = [];
      interaction.stateIndex = 0;
    }
  });

  it("draws no body section for a title-only edit and says when nothing changed", () => {
    const titleOnly = documentChanges(
      editedDocument([{ field: "title", before: "Draft notes", after: "Launch notes" }]),
    );
    expect(titleOnly).toContain('data-testid="document-diff-scalar-changes"');
    expect(titleOnly).not.toContain('data-testid="slack-review-document-diff"');
    expect(titleOnly).not.toContain("No changes between");

    expect(documentChanges(editedDocument([]))).toContain(
      "No changes between these document snapshots.",
    );
    const [item] = view({}).items;
    if (!item) throw new Error("document fixture missing");
    expect(documentChanges({ ...item, diff: null })).toContain(
      "This document change can&#x27;t be shown.",
    );
  });
});

describe("Slack review embed after a decision", () => {
  it("drops every action and shows the outcome before the server view arrives", () => {
    const submitted = view({});
    const rejected = applySlackReviewOutcome(submitted, "changes_requested");
    expect(rejected).toMatchObject({
      status: "changes_requested",
      attempt: { state: "changes_requested" },
      allowedActions: [],
    });
    expect(embed(rejected)).not.toContain('data-testid="slack-review-actions"');
    expect(embed(rejected)).toContain("Changes requested");

    expect(applySlackReviewOutcome(submitted, "accepted")).toMatchObject({
      status: "accepted",
      attempt: { state: "accepted" },
      allowedActions: [],
    });
    expect(applySlackReviewOutcome(submitted, "document_application_pending")).toMatchObject({
      status: "document_application_pending",
      attempt: { state: "submitted" },
      allowedActions: [],
    });
    // The items stay as they were; only the server view changes them.
    expect(rejected.items).toBe(submitted.items);
  });

  it("says who decided and whether this page's Reject sent its note, in one line", () => {
    const rejected = { decision: "changes_requested" as const, actor: "Ada" };
    expect(slackReviewOutcomeLine(undefined, false)).toBeNull();
    expect(slackReviewOutcomeLine(undefined, true)).toBe("Rejected, feedback sent");
    expect(slackReviewOutcomeLine(rejected, true)).toBe("Rejected by Ada, feedback sent");
    expect(slackReviewOutcomeLine(rejected, false)).toBe("Rejected by Ada");
    expect(slackReviewOutcomeLine({ decision: "accept", actor: "Ada" }, true)).toBe(
      "Accepted by Ada",
    );
  });

  it("backs off between failed refreshes up to 30 seconds", () => {
    expect([1, 2, 3, 4, 5, 6, 50].map(slackReviewRefreshDelay)).toEqual([
      1_000, 2_000, 5_000, 10_000, 30_000, 30_000, 30_000,
    ]);
  });
});

const EMBED_PUBLICATION_REF = {
  provider: "slack",
  requestId: "00000000-0000-4000-8000-000000000172",
};
function embedChoice(
  overrides: Partial<SlackReviewPublicationChoiceJson> = {},
): SlackReviewPublicationChoiceJson {
  return {
    documentPublication: EMBED_PUBLICATION_REF,
    label: "#release",
    confirmationCopyVersion: "canvas-live-v3",
    requiresConfirmation: true,
    confirmationText:
      "Publish Frozen first guide, Frozen second guide to #release as a live Canvas. Later edits stay in sync.",
    documents: [
      { documentId: "first-doc", title: "Frozen first guide" },
      { documentId: "second-doc", title: "Frozen second guide" },
    ],
    expiresAt: "2099-01-01T00:00:00Z",
    ...overrides,
  };
}
function interactiveEmbed(initialView = view({})) {
  interaction.stateIndex = 0;
  interaction.refIndex = 0;
  interaction.effects = [];
  return SlackReviewEmbed({ token: "capability-token", nonce: "csp-nonce", initialView });
}
function embeddedComponent<T extends object>(
  node: ReactNode,
  name: string,
): ReactElement<T> | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode }>(child)) continue;
    if (typeof child.type === "function" && child.type.name === name)
      return child as ReactElement<T>;
    const nested = embeddedComponent<T>(child.props.children, name);
    if (nested) return nested;
  }
  return undefined;
}
function embeddedTestId(
  node: ReactNode,
  id: string,
): ReactElement<{ onClick: () => void; disabled?: boolean }> | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode; "data-testid"?: string }>(child)) continue;
    if (child.props["data-testid"] === id)
      return child as ReactElement<{ onClick: () => void; disabled?: boolean }>;
    const nested = embeddedTestId(child.props.children, id);
    if (nested) return nested;
  }
  return undefined;
}
function embedConfirmation() {
  const props = embeddedComponent<Parameters<typeof ResultPublicationConfirmation>[0]>(
    interactiveEmbed(),
    "ResultPublicationConfirmation",
  )?.props;
  if (!props) throw new Error("embed confirmation missing");
  return props;
}
function openEmbedPublication() {
  const controls = embeddedComponent<Parameters<typeof SlackReviewActions>[0]>(
    interactiveEmbed(),
    "SlackReviewActions",
  );
  if (!controls) throw new Error("embed Publish action missing");
  controls.props.onDecide("accept_and_publish");
}
function requestBody(init?: RequestInit): JsonObject {
  if (typeof init?.body !== "string") throw new Error("expected string JSON request body");
  const body = jsonValueSchema.parse(JSON.parse(init.body));
  if (!isJsonObject(body)) throw new Error("expected object JSON request body");
  return body;
}
function bodies(path: string): JsonObject[] {
  return interaction.fetch.mock.calls
    .filter(([url]) => url === path)
    .map(([, init]) => requestBody(init));
}
function jsonResponse(value: object, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
const PUBLICATION_PATH = "/api/embed/slack/result/publication";
const DECISION_PATH = "/api/embed/slack/result/decision";

describe("Slack embed immutable Canvas confirmation", () => {
  beforeEach(() => {
    interaction.active = true;
    interaction.states = [];
    interaction.refs = [];
    interaction.stateIndex = 0;
    interaction.refIndex = 0;
    interaction.fetch.mockReset();
    interaction.fetch.mockResolvedValue(jsonResponse({ choices: [embedChoice()] }));
    vi.stubGlobal("fetch", interaction.fetch);
  });
  afterEach(() => {
    interaction.active = false;
    vi.unstubAllGlobals();
  });

  it("opens/cancels without a decision POST, retries the same preparation nonce and requires a choice for multiple audiences", async () => {
    interaction.fetch.mockRejectedValueOnce(new Error("Network interrupted"));
    openEmbedPublication();
    await flushMicrotasks();
    expect(bodies(DECISION_PATH)).toEqual([]);
    expect(embedConfirmation().error).toBe("Couldn't load destinations: Network interrupted");
    const other = embedChoice({
      documentPublication: { provider: "slack", requestId: "00000000-0000-4000-8000-000000000173" },
      label: "#operations",
    });
    interaction.fetch
      .mockResolvedValueOnce(jsonResponse(view({})))
      .mockResolvedValueOnce(jsonResponse({ choices: [embedChoice(), other] }));
    embedConfirmation().onRetryPreparation();
    await flushMicrotasks();
    const [first, retry] = bodies(PUBLICATION_PATH);
    const nonce = first?.requestNonce;
    if (typeof nonce !== "string") throw new Error("preparation nonce missing");
    expect(first).toEqual({
      action: "prepare",
      provider: "slack",
      requestNonce: nonce,
    });
    expect(retry).toEqual(first);
    expect(embedConfirmation().selectedKey).toBeNull();
    expect(
      embeddedTestId(
        ResultPublicationConfirmation(embedConfirmation()),
        "result-publication-confirm",
      )?.props.disabled,
    ).toBe(true);
    embedConfirmation().onConfirm();
    expect(bodies(DECISION_PATH)).toEqual([]);
    embedConfirmation().onSelect(publicationChoiceKey(other));
    expect(embedConfirmation().selectedKey).toBe(publicationChoiceKey(other));
    embedConfirmation().onCancel();
    expect(embeddedComponent(interactiveEmbed(), "ResultPublicationConfirmation")).toBeUndefined();
    expect(bodies(DECISION_PATH)).toEqual([]);
    openEmbedPublication();
    await flushMicrotasks();
    expect(bodies(PUBLICATION_PATH)[2]).not.toEqual(first);
    expect(bodies(DECISION_PATH)).toEqual([]);
    for (const [url, init] of interaction.fetch.mock.calls) {
      if (url !== PUBLICATION_PATH) continue;
      expect(init).toMatchObject({
        method: "POST",
        headers: { Authorization: "Bearer capability-token", "Content-Type": "application/json" },
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
    }
  });

  it.each([
    ["a lost network response", () => Promise.reject(new Error("Response lost"))],
    [
      "a decision still processing",
      () =>
        Promise.resolve(
          jsonResponse(
            {
              error: "processing",
              message: "This Result decision is still processing; try again",
            },
            503,
          ),
        ),
    ],
  ])("retains the exact explicit selection and canonical command across %s", async (_, first) => {
    let decisionCalls = 0;
    interaction.fetch.mockImplementation((url) => {
      if (url === PUBLICATION_PATH)
        return Promise.resolve(jsonResponse({ choices: [embedChoice()] }));
      if (url === DECISION_PATH) {
        decisionCalls += 1;
        if (decisionCalls === 1) return first();
        return Promise.resolve(jsonResponse({ outcome: "accepted" }));
      }
      return Promise.resolve(
        jsonResponse(
          view({
            status: "accepted",
            allowedActions: [],
            attempt: { ...view({}).attempt, state: "accepted" },
          }),
        ),
      );
    });
    openEmbedPublication();
    await flushMicrotasks();
    expect(embedConfirmation().selectedKey).toBe(publicationChoiceKey(embedChoice()));
    expect(bodies(DECISION_PATH)).toEqual([]);
    embedConfirmation().onConfirm();
    await flushMicrotasks();
    expect(embedConfirmation().error).toContain("Try again");
    embedConfirmation().onConfirm();
    await flushMicrotasks();
    const sent = bodies(DECISION_PATH);
    expect(sent).toHaveLength(2);
    const commandId = sent[0]?.commandId;
    if (typeof commandId !== "string") throw new Error("decision command id missing");
    expect(sent[0]).toEqual({
      decision: "accept_and_publish",
      documentPublication: EMBED_PUBLICATION_REF,
      commandId,
    });
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[0]).not.toHaveProperty("publishToCanvas");
    expect(bodies(PUBLICATION_PATH)).toHaveLength(1);
    expect(embeddedComponent(interactiveEmbed(), "ResultPublicationConfirmation")).toBeUndefined();
    const request = interaction.fetch.mock.calls.find(([url]) => url === DECISION_PATH)?.[1];
    expect(request).toMatchObject({
      method: "POST",
      headers: { Authorization: "Bearer capability-token" },
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
  });

  it("disables expired confirmation and makes no ordinary Accept fallback", async () => {
    interaction.fetch.mockResolvedValueOnce(
      jsonResponse({ choices: [embedChoice({ expiresAt: "2000-01-01T00:00:00Z" })] }),
    );
    openEmbedPublication();
    await flushMicrotasks();
    expect(
      embeddedTestId(
        ResultPublicationConfirmation(embedConfirmation()),
        "result-publication-confirm",
      )?.props.disabled,
    ).toBe(true);
    embedConfirmation().onConfirm();
    await flushMicrotasks();
    expect(bodies(DECISION_PATH)).toEqual([]);
  });

  it("refreshes an open confirmation when the Result is decided elsewhere without sending a decision", async () => {
    const interval = vi.fn<(callback: () => void, delay: number) => number>().mockReturnValue(1);
    const clearInterval = vi.fn();
    vi.stubGlobal("window", { setInterval: interval, clearInterval });
    openEmbedPublication();
    await flushMicrotasks();
    expect(embedConfirmation().disabled).toBe(false);
    const cleanups = interaction.effects.map((effect) => effect());
    expect(interval).toHaveBeenCalledWith(expect.any(Function), 5_000);
    interaction.fetch.mockResolvedValueOnce(
      jsonResponse(
        view({
          status: "accepted",
          allowedActions: [],
          attempt: { ...view({}).attempt, state: "accepted" },
        }),
      ),
    );
    interval.mock.calls[0]?.[0]();
    await flushMicrotasks();
    const current = embedConfirmation();
    expect(current.disabled).toBe(true);
    const markup = renderToStaticMarkup(createElement(ResultPublicationConfirmation, current));
    expect(markup.match(/role="alert"/g)).toHaveLength(1);
    expect(markup).toContain("This Result changed. Refresh to see it.");
    expect(markup).toContain("Refresh");
    expect(bodies(DECISION_PATH)).toEqual([]);
    current.onRetryPreparation();
    await flushMicrotasks();
    expect(embeddedComponent(interactiveEmbed(), "ResultPublicationConfirmation")).toBeUndefined();
    expect(bodies(PUBLICATION_PATH)).toHaveLength(1);
    for (const cleanup of cleanups) cleanup?.();
    expect(clearInterval).toHaveBeenCalledWith(1);
  });

  it("honors the refreshed current-view refusal after conflict without sending another decision", async () => {
    interaction.fetch.mockImplementation((url) => {
      if (url === PUBLICATION_PATH)
        return Promise.resolve(jsonResponse({ choices: [embedChoice()] }));
      if (url === DECISION_PATH)
        return Promise.resolve(jsonResponse({ message: "This Result changed" }, 409));
      return Promise.resolve(
        jsonResponse(
          view({
            status: "changes_requested",
            allowedActions: [],
            attempt: { ...view({}).attempt, state: "changes_requested" },
          }),
        ),
      );
    });
    openEmbedPublication();
    await flushMicrotasks();
    embedConfirmation().onConfirm();
    await flushMicrotasks();
    const current = embedConfirmation();
    expect(current.disabled).toBe(true);
    current.onConfirm();
    await flushMicrotasks();
    expect(bodies(DECISION_PATH)).toHaveLength(1);
    expect(bodies(DECISION_PATH)[0]?.decision).toBe("accept_and_publish");
    current.onRetryPreparation();
    await flushMicrotasks();
    expect(embeddedComponent(interactiveEmbed(), "ResultPublicationConfirmation")).toBeUndefined();
    expect(bodies(PUBLICATION_PATH)).toHaveLength(1);
    expect(bodies(DECISION_PATH)).toHaveLength(1);
  });

  it("closes a refused Publish confirmation and shows its acceptance warning", async () => {
    const warning = "Retry once the coordinator has stopped the workers.";
    interaction.fetch.mockImplementation((url) => {
      if (url === PUBLICATION_PATH)
        return Promise.resolve(jsonResponse({ choices: [embedChoice()] }));
      if (url === DECISION_PATH)
        return Promise.resolve(
          jsonResponse({ error: "acceptance_refused", message: warning }, 409),
        );
      return Promise.resolve(jsonResponse(view({})));
    });
    openEmbedPublication();
    await flushMicrotasks();
    embedConfirmation().onConfirm();
    await flushMicrotasks();
    const embed = interactiveEmbed();
    expect(embeddedComponent(embed, "ResultPublicationConfirmation")).toBeUndefined();
    expect(embeddedTestId(embed, "slack-review-warning")?.props).toMatchObject({
      role: "status",
      children: warning,
    });
    expect(embeddedTestId(embed, "slack-review-error")).toBeUndefined();
    expect(bodies(DECISION_PATH)).toHaveLength(1);
  });

  it("retries only the frozen reference without disclosure controls", async () => {
    const accepted = (canRetry: boolean) =>
      view({
        status: "accepted",
        allowedActions: [],
        attempt: { ...view({}).attempt, state: "accepted" },
        reviews: [
          {
            decision: "provider_merge",
            actor: "Git provider",
            createdAt: "2026-10-01T00:01:00Z",
            documentPublication: EMBED_PUBLICATION_REF,
            publicationControls: {
              canRetry,
              failureReason: canRetry ? "incompatible_canvas_binding" : null,
            },
          },
        ],
      });
    let retried = false;
    interaction.fetch.mockImplementation((url, init) => {
      if (url === PUBLICATION_PATH) {
        const body = requestBody(init);
        retried ||= body.action === "retry";
        return Promise.resolve(jsonResponse({ ok: true }));
      }
      return Promise.resolve(jsonResponse(accepted(!retried)));
    });
    const controls = () => {
      const management = embeddedComponent<Parameters<typeof PublicationManagementControls>[0]>(
        interactiveEmbed(accepted(true)),
        "PublicationManagementControls",
      );
      return management ? PublicationManagementControls(management.props) : null;
    };
    let rendered = controls();
    const retry = embeddedTestId(rendered, "result-publication-retry");
    expect(retry?.props.disabled).toBe(false);
    retry?.props.onClick();
    await flushMicrotasks();
    rendered = controls();
    expect(embeddedTestId(rendered, "result-publication-revoke")).toBeUndefined();
    expect(bodies(PUBLICATION_PATH)).toEqual([
      { action: "retry", documentPublication: EMBED_PUBLICATION_REF },
    ]);
    expect(bodies(DECISION_PATH)).toEqual([]);
    expect(controls()).toBeNull();
  });
});

async function flushMicrotasks() {
  await flushComponentMicrotasks();
  await flushComponentMicrotasks();
}

describe("Slack embed publication evidence labels and controls", () => {
  it.each([
    ["publishing", null, "Publishing to Canvas"],
    ["failed", "conflicting_canvas_installations", "Canvas publish failed"],
  ] as const)(
    "renders %s without inventing published status",
    (publishStatus, publishFailureReason, label) => {
      const base = view({});
      const item = base.items[0];
      if (!item) throw new Error("document fixture missing");
      const html = embed(
        view({
          status: "accepted",
          allowedActions: [],
          attempt: { ...base.attempt, state: "accepted" },
          items: [
            {
              ...item,
              publishStatus,
              publishFailureReason,
              publicationRetry: EMBED_PUBLICATION_REF,
            },
          ],
        }),
      );
      expect(html).toContain(label);
      expect(html).not.toContain("Published to Canvas");
    },
  );

  it("shows one plain failed-publication reason beside one Retry action", () => {
    const base = view({});
    const item = base.items[0];
    if (!item) throw new Error("document fixture missing");
    const html = embed(
      view({
        status: "accepted",
        allowedActions: [],
        attempt: { ...base.attempt, state: "accepted" },
        items: [
          {
            ...item,
            publishStatus: "failed",
            publishFailureReason: "conflicting_canvas_installations",
          },
        ],
        reviews: [
          {
            decision: "accept",
            actor: "Reviewer",
            createdAt: "2026-10-01T00:00:00Z",
            documentPublication: EMBED_PUBLICATION_REF,
            publicationControls: {
              canRetry: true,
              failureReason: "conflicting_canvas_installations",
            },
          },
        ],
      }),
    );
    expect(html.match(/Couldn&#x27;t publish\. Try again\./g)).toHaveLength(1);
    expect(html.match(/data-testid="result-publication-retry"/g)).toHaveLength(1);
    expect(html).not.toMatch(/original selected|installation|binding|Refresh before/);
  });

  it("hides post-accept controls when the provider denies original-owner management", () => {
    const html = embed(
      view({
        status: "accepted",
        allowedActions: [],
        attempt: { ...view({}).attempt, state: "accepted" },
        reviews: [
          {
            decision: "accept",
            actor: "Accepted by this viewer",
            documentPublication: EMBED_PUBLICATION_REF,
            createdAt: "2026-10-01T00:01:00Z",
            publicationControls: { canRetry: false, failureReason: null },
          },
        ],
      }),
    );
    expect(html).not.toContain("result-publication-revoke");
    expect(html).not.toContain("result-publication-retry");
  });
});
