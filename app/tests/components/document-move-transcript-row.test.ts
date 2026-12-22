import { TranscriptRowScope } from "@/contexts/transcript-row-state";
import { TranscriptRowState } from "@/lib/chat-transcript-window";
import { uiEventWireSchema } from "@/lib/ui-event-wire";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// `ToolCallRow` reaches for the app router to push URL-backed entity refs. A
// document ref is drawer-backed and never touches it, but the hook still runs.
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/contexts/project-slugs", () => ({
  useProjectSlugs: () =>
    new Map([["project-db-id", { accountSlug: "account", projectSlug: "owner-project" }]]),
}));
// A target-less row never opens a link; the opener's providers are not mounted.
vi.mock("@/hooks/use-custom-link-interceptor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-custom-link-interceptor")>()),
  useOpenCustomLink: () => ({ openCustomLink: vi.fn() }),
}));
const branchOpen = vi.hoisted(() => ({
  calls: [] as { item: object | null; projectId: string }[],
}));
vi.mock("@/hooks/use-historical-branch-open", () => ({
  useHistoricalBranchOpen: (item: object | null, projectId: string) => {
    branchOpen.calls.push({ item, projectId });
    return { open: item ? () => undefined : null, pending: false };
  },
}));
import {
  ChatTranscriptEventRow,
  WITHDRAWN_COMMIT_TOOLTIP,
} from "@/components/chat/transcript-event-row";
import { WithdrawnCommitsProvider } from "@/contexts/withdrawn-commits";
import { openDocumentLink } from "@/components/document-link";
import { UncLinkProvider } from "@/contexts/unc-link";
import {
  documentTranscriptLinkTarget,
  mapUiEventWireToTranscriptEvent,
  type ChatTranscriptEvent,
} from "@/lib/chat-transcript-events";

function renderMove(direction: "out" | "in", taskNumber: number): string {
  const ev: ChatTranscriptEvent = {
    id: `move-${direction}`,
    kind: "document",
    documentId: "document-db-id",
    documentSeq: 9,
    title: "Feature draft",
    documentKind: "feature",
    version: 4,
    action: "moved",
    moveDirection: direction,
    moveTaskDbId: "other-task-db-id",
    moveTaskNumber: taskNumber,
    createdAt: "2026-08-21T10:00:00.000Z",
    agentId: direction === "out" ? 17 : null,
  };
  return renderToStaticMarkup(
    createElement(
      UncLinkProvider,
      null,
      createElement(ChatTranscriptEventRow, { ev, projectId: "project-db-id" }),
    ),
  );
}

describe("document move transcript row", () => {
  it("links the destination task from the source row and keeps the document row clickable", () => {
    const html = renderMove("out", 42);
    expect(html).toContain("moved");
    expect(html).toContain("v4 · to");
    expect(html).toContain("#42");
    expect(html).toContain('aria-label="Open document Feature draft"');
    expect(html).toContain('aria-label="Open task #42"');
    expect(html.indexOf("</button>")).toBeLessThan(html.indexOf('aria-label="Open task #42"'));
  });

  it("names the source task on the destination row", () => {
    const html = renderMove("in", 7);
    expect(html).toContain("v4 · from");
    expect(html).toContain("#7");
  });
});

describe("document update transcript navigation", () => {
  const event: Extract<ChatTranscriptEvent, { kind: "document" }> = {
    id: "cross-project-update",
    kind: "document",
    documentId: "owner-document-id",
    documentProjectId: "owner-project-id",
    documentSeq: 1,
    title: "Owned document",
    documentKind: "general",
    version: 2,
    action: "updated",
    createdAt: "2026-09-18T10:00:00.000Z",
    agentId: 17,
  };

  it("opens the owning document id and project without foreign task authority", () => {
    const target = documentTranscriptLinkTarget(event, "acting-project-id", "acting-task-id");
    const open = vi.fn();

    openDocumentLink(open, target);

    expect(open).toHaveBeenCalledWith(
      { kind: "document", documentId: "owner-document-id", revisionId: undefined },
      { projectId: "owner-project-id" },
    );
  });

  it("keeps same-project task context for legacy rows without an owner field", () => {
    const legacy = { ...event };
    delete legacy.documentProjectId;
    const target = documentTranscriptLinkTarget(legacy, "acting-project-id", "acting-task-id");
    const open = vi.fn();

    openDocumentLink(open, target);

    expect(open).toHaveBeenCalledWith(
      { kind: "document", documentId: "owner-document-id", revisionId: undefined },
      { projectId: "acting-project-id", actingTaskId: "acting-task-id" },
    );
  });
});

describe("document entity ref on a tool row", () => {
  it("makes an exact update_document call open its revision drawer", () => {
    const ev: ChatTranscriptEvent = {
      id: "tool-doc",
      kind: "tool",
      tool: "update_document",
      args: '{"ref":"unc://owner-project/document/9-4"}',
      createdAt: "2026-08-21T10:00:00.000Z",
      agentId: 17,
      entityRef: {
        kind: "document",
        documentSeq: 9,
        sourceRef: "unc://owner-project/document/9-4",
      },
    };
    const html = renderToStaticMarkup(
      createElement(
        UncLinkProvider,
        null,
        createElement(ChatTranscriptEventRow, { ev, projectId: "project-db-id" }),
      ),
    );

    // A `<button>` at all is the assertion: with the placeholder arm the row
    // rendered inert, so the ref was carried onto the wire and led nowhere.
    expect(html).toContain("<button");
    expect(html).toContain("update_document");
  });

  it("keeps an ownerless legacy document row inert", () => {
    const ev: ChatTranscriptEvent = {
      id: "tool-doc-legacy",
      kind: "tool",
      tool: "create_document",
      args: '{"title":"Legacy"}',
      createdAt: "2026-08-21T10:00:00.000Z",
      agentId: 17,
      entityRef: { kind: "document", documentSeq: 9 },
    };
    const html = renderToStaticMarkup(
      createElement(
        UncLinkProvider,
        null,
        createElement(ChatTranscriptEventRow, { ev, projectId: "project-db-id" }),
      ),
    );

    expect(html).not.toContain("<button");
    expect(html).toContain("create_document");
  });
});

describe("runtime MCP warning diagnostics", () => {
  it("renders stderr and message as escaped plain text, never markdown or HTML", () => {
    const detail =
      '<script>alert("secret")</script>\n**not bold** [not a link](https://example.com)\n<img src=x onerror=alert(1)>';
    const html = renderToStaticMarkup(
      createElement(
        UncLinkProvider,
        null,
        createElement(ChatTranscriptEventRow, {
          ev: {
            id: "stdio-exit",
            kind: "warning",
            message: "MCP server <unsafe> failed",
            detail,
            createdAt: "2026-11-13T10:00:00.000Z",
            agentId: 7,
          },
          projectId: "project-db-id",
        }),
      ),
    );
    expect(html).toContain("MCP server &lt;unsafe&gt; failed");
    expect(html).toContain("&lt;script&gt;alert(&quot;secret&quot;)&lt;/script&gt;");
    expect(html).toContain("**not bold** [not a link](https://example.com)");
    expect(html).toMatch(/<pre[^>]*>[\s\S]*&lt;script&gt;/);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<strong");
    expect(html).not.toContain('<a href="https://example.com"');
  });
  it.each([undefined, ""])("omits a diagnostics block when detail is %s", (detail) => {
    const html = renderToStaticMarkup(
      createElement(
        UncLinkProvider,
        null,
        createElement(ChatTranscriptEventRow, {
          ev: {
            id: "warning",
            kind: "warning",
            message: "Warning",
            detail,
            createdAt: "2026-11-13T10:00:00.000Z",
            agentId: null,
          },
          projectId: "project-db-id",
        }),
      ),
    );
    expect(html).toContain("Warning");
    expect(html).not.toContain("<pre");
  });
});

describe("toolchain install failure transcript row", () => {
  const event = {
    id: "toolchain-install-failure",
    createdAt: "2026-11-20T10:00:00.000Z",
    taskId: "task",
    agentId: null,
    eventType: "SystemExternalFailed",
    source: "system",
    payload: {
      type: "SystemExternalFailed",
      operation: "toolchain_install",
      reason:
        "Runtime runner could not install its toolchains (install failed). Agents started without them.",
    },
  };
  function renderFailure(input: object, expanded = false) {
    const projection = mapUiEventWireToTranscriptEvent(uiEventWireSchema.parse(input));
    if (projection?.kind !== "error") throw new Error("expected an error row");
    const store = new TranscriptRowState();
    if (expanded) store.set(projection.id, "error-details", true);
    const scope = {
      store,
      row: projection.id,
      children: createElement(ChatTranscriptEventRow, {
        ev: projection,
        projectId: "project-db-id",
      }),
    };
    return renderToStaticMarkup(
      createElement(UncLinkProvider, null, createElement(TranscriptRowScope, scope)),
    );
  }

  it("offers Details collapsed by default, expanding escaped plain-text stderr", () => {
    const failure = { ...event, payload: { ...event.payload, errorTail: "first line\n<unsafe>" } };
    const collapsed = renderFailure(failure);
    expect(collapsed).toContain(event.payload.reason);
    expect(collapsed).toContain(">Details<");
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).not.toContain("first line");
    const expanded = renderFailure(failure, true);
    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).toContain("first line\n&lt;unsafe&gt;");
    expect(expanded).not.toContain("<unsafe>");
  });

  it("omits Details without a tail and preserves a legacy external failure projection", () => {
    expect(renderFailure(event)).not.toContain(">Details<");
    const legacy = {
      ...event,
      payload: { ...event.payload, operation: "fetch", reason: "offline" },
    };
    expect(renderFailure(legacy)).toContain("Fetch failed: offline");
    expect(renderFailure(legacy)).not.toContain(">Details<");
    expect(
      uiEventWireSchema.safeParse({
        ...event,
        payload: { ...event.payload, unrecognizedField: "unknown" },
      }).success,
    ).toBe(false);
  });
});

describe("commit transcript row", () => {
  function renderCommit(artifactId: string, withdrawn: ReadonlySet<string> | null): string {
    const row = createElement(ChatTranscriptEventRow, {
      ev: {
        id: `event-${artifactId}`,
        kind: "artifact",
        artifactId,
        artifactType: "commit",
        title: "Prelock CI Result reviews",
        subtitle: "unc/task-2180/ts",
        createdAt: "2026-11-20T13:49:07.000Z",
        agentId: 7,
      },
      projectId: "project-db-id",
      taskId: "task-db-id",
    });
    return renderToStaticMarkup(
      createElement(
        UncLinkProvider,
        null,
        withdrawn ? createElement(WithdrawnCommitsProvider, { ids: withdrawn }, row) : row,
      ),
    );
  }

  it("strikes through a commit the branch reconcile withdrew", () => {
    const html = renderCommit("pre-amend", new Set(["pre-amend"]));
    expect(html).toContain('data-artifact-id="pre-amend"');
    expect(html).toContain('data-withdrawn="true"');
    expect(html).toMatch(/<span class="line-through" title="([^"]*)">Prelock CI Result reviews/);
    expect(html).toContain(`title="${WITHDRAWN_COMMIT_TOOLTIP}"`);
    expect(html).not.toContain("is-outcome");
  });

  it.each([
    ["outside a withdrawn set", null],
    ["not in the withdrawn set", new Set(["pre-amend"])],
  ])("renders a live commit plainly %s", (_label, withdrawn) => {
    const html = renderCommit("amended", withdrawn);
    expect(html).toContain('data-artifact-id="amended"');
    expect(html).not.toContain("data-withdrawn");
    expect(html).not.toContain("line-through");
    expect(html).toContain("is-outcome");
  });
});

describe("external MCP call transcript row", () => {
  function renderCall(
    over: Partial<Extract<ChatTranscriptEvent, { kind: "external-mcp-call" }>>,
    expanded = false,
  ): string {
    const ev: ChatTranscriptEvent = {
      id: "mcp-call",
      kind: "external-mcp-call",
      server: "cloudwatch",
      method: "tools/call",
      tool: "describe_log_groups",
      status: "error",
      latencyMs: 120,
      createdAt: "2026-12-07T08:58:57.000Z",
      agentId: 17,
      ...over,
    };
    const store = new TranscriptRowState();
    if (expanded) store.set(ev.id, "mcp-error", true);
    const scope = {
      store,
      row: ev.id,
      children: createElement(ChatTranscriptEventRow, { ev, projectId: "project-db-id" }),
    };
    return renderToStaticMarkup(
      createElement(UncLinkProvider, null, createElement(TranscriptRowScope, scope)),
    );
  }

  const toolFailure = {
    httpStatus: 200,
    error: "Error executing tool describe_log_groups\nMCP server error log:\n[error] AccessDenied",
  };

  it("collapses a tool error behind one red header", () => {
    const html = renderCall(toolFailure);
    expect(html).toContain("cloudwatch · describe_log_groups · tool error");
    expect(html).not.toContain("transport error");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("is-error");
    expect(html).not.toContain("<pre");
    expect(html).not.toContain("AccessDenied");
    // One label, one colour: no grey detail and no second red.
    expect(html).not.toContain("chat-meta-detail");
    expect(html).not.toContain("text-destructive");
  });

  it("shows the tool error text once expanded", () => {
    const html = renderCall(toolFailure, true);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toMatch(/<pre[^>]*>[^<]*\[error\] AccessDenied<\/pre>/);
  });

  it("keeps transport error for non-2xx, its text behind the disclosure", () => {
    const collapsed = renderCall({ httpStatus: 503, error: "HTTP 503" });
    expect(collapsed).toContain("cloudwatch · describe_log_groups · transport error");
    expect(collapsed).not.toContain("HTTP 503");
    expect(collapsed).not.toContain("<pre");
    const expanded = renderCall({ httpStatus: 503, error: "HTTP 503" }, true);
    expect(expanded).toMatch(/<pre[^>]*>HTTP 503<\/pre>/);
  });

  it("discloses by error text alone: a legacy row without httpStatus is transport", () => {
    const bare = renderCall({}, true);
    expect(bare).toContain("transport error");
    expect(bare).not.toContain("aria-expanded");
    expect(bare).not.toContain("<pre");
    const withText = renderCall({ error: "connection reset" });
    expect(withText).toContain("transport error");
    expect(withText).toContain('aria-expanded="false"');
    expect(renderCall({ error: "connection reset" }, true)).toMatch(
      /<pre[^>]*>connection reset<\/pre>/,
    );
  });

  it("shows server, tool and latency for a successful call", () => {
    const html = renderCall({ status: "ok", httpStatus: 200 });
    expect(html).toContain("cloudwatch");
    expect(html).toContain("· describe_log_groups");
    expect(html).toContain("120ms");
    expect(html).not.toContain("aria-expanded");
    expect(html).not.toContain("error");
    expect(html).not.toContain("<pre");
  });
});

describe("pushed branch transcript row", () => {
  const stale = "https://github.com/acme/api/tree/fix/retry%2Bmetrics";
  const wire = (payload: Record<string, string>) =>
    uiEventWireSchema.parse({
      id: "event-branch",
      taskId: "task-db-id",
      agentId: 7,
      source: "system",
      createdAt: "2026-11-20T13:49:07.000Z",
      eventType: "ArtifactCreated",
      payload: { type: "ArtifactCreated", artifactType: "branch-pushed", ...payload },
    });
  function render(ev: ChatTranscriptEvent, taskId?: string): string {
    branchOpen.calls.length = 0;
    return renderToStaticMarkup(
      createElement(
        UncLinkProvider,
        null,
        createElement(ChatTranscriptEventRow, {
          ev,
          projectId: "project-db-id",
          ...(taskId ? { taskId } : {}),
        }),
      ),
    );
  }
  const mapped = (payload: Record<string, string>) => {
    const ev = mapUiEventWireToTranscriptEvent(wire(payload));
    if (!ev) throw new Error("expected a transcript row");
    return ev;
  };

  it("drops legacy commit URLs in both cached mapping and fallback rendering", () => {
    const url = "https://github.com/acme/api-next/commit/abc";
    const ev = mapped({ artifactType: "commit", title: "old commit", url });
    expect(ev).not.toHaveProperty("url");
    if (ev.kind !== "artifact") throw new Error("Missing artifact");
    const html = render({ ...ev, url }, "task-db-id");
    expect(html).toContain("old commit");
    expect(html).not.toContain("href");
    expect(html).not.toContain(url);
  });

  it("opens a cached v35 row through the resolver by its event, never its stored URL", () => {
    const html = render(
      mapped({ title: "fix/retry+metrics", url: stale, artifactId: "artifact-a" }),
      "task-db-id",
    );
    expect(branchOpen.calls).toEqual([
      { item: { taskId: "task-db-id", eventId: "event-branch" }, projectId: "project-db-id" },
    ]);
    expect(html).toContain("<button");
    expect(html).toContain('data-testid="transcript-historical-branch"');
    expect(html).toContain("is-outcome");
    expect(html).toContain('<span class="font-mono text-12">fix/retry+metrics</span>');
    expect(html).not.toContain("href");
    expect(html).not.toContain(stale);
  });

  it("ignores a URL still on the row itself", () => {
    const html = render(
      {
        id: "event-branch",
        kind: "artifact",
        artifactType: "branch-pushed",
        artifactId: "artifact-a",
        title: "fix/retry+metrics",
        url: stale,
        createdAt: "2026-11-20T13:49:07.000Z",
        agentId: 7,
      },
      "task-db-id",
    );
    expect(html).toContain("<button");
    expect(html).not.toContain("href");
    expect(html).not.toContain(stale);
  });

  it.each([
    [
      "a legacy event without an artifact",
      { title: "fix/retry+metrics", url: stale },
      "task-db-id",
    ],
    [
      "a row outside its owning task",
      { title: "fix/retry+metrics", artifactId: "artifact-a" },
      undefined,
    ],
  ])("keeps %s as readable text", (_label, payload, taskId) => {
    const html = render(mapped(payload), taskId);
    expect(branchOpen.calls).toEqual([]);
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<a");
    expect(html).not.toContain(stale);
    expect(html).toContain("fix/retry+metrics");
  });
});
