import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TranscriptRowScope } from "@/contexts/transcript-row-state";
import { TranscriptRowState } from "@/lib/chat-transcript-window";
import { UncLinkProvider } from "@/contexts/unc-link";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";

const { rosterQuery, slackNamesQuery, projectQuery, memberQuery } = vi.hoisted(() => ({
  rosterQuery: vi.fn(),
  slackNamesQuery: vi.fn(),
  projectQuery: vi.fn(),
  memberQuery: vi.fn(),
}));
vi.mock("@/components/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/providers")>();
  return {
    ...actual,
    trpc: {
      task: {
        list: actual.trpc.task.list,
        channels: { list: { useQuery: rosterQuery } },
        slackMentionNames: { useQuery: slackNamesQuery },
      },
      search: actual.trpc.search,
      project: { managerHome: actual.trpc.project.managerHome, get: { useQuery: projectQuery } },
      memory: { descriptionsBySeqs: actual.trpc.memory.descriptionsBySeqs },
      member: { list: { useQuery: memberQuery } },
    },
  };
});

const { projectSlugs } = vi.hoisted(() => ({
  projectSlugs: new Map<string, { accountSlug: string; projectSlug: string }>(),
}));
vi.mock("@/contexts/project-slugs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/project-slugs")>()),
  useProjectSlugs: () => projectSlugs,
}));

// The prose body renders through `MarkdownView`, whose link interceptor needs
// providers this test has no reason to mount. This test is about the directed
// header — who did what to whom — so the body is stubbed to a marker element.
vi.mock("@/components/markdown-view", () => ({
  MarkdownView: ({ value }: { value: string }) =>
    createElement("div", { "data-testid": "prose" }, value),
}));

const { DirectedMessageRow } = await import("@/components/chat/directed-message-row");
const { ChannelMessageRow, ChannelEventRow, ChannelPostRow } =
  await import("@/components/chat/channel-rows");
const { CheckTranscriptRow } = await import("@/components/chat/check-row");
const { ChatVerboseSsrProvider } = await import("@/components/chat-verbose");
const { SystemInputRow } = await import("@/components/chat/system-input-rows");
const { transcriptMarks } = await import("@/components/chat/transcript-minimap");

const base: Extract<ChatTranscriptEvent, { kind: "directed" }> = {
  id: "ev-1",
  kind: "directed",
  inputKind: "question",
  senderWire: "coordinator",
  recipientAgentId: 7,
  todoSeq: 12,
  body: "Which migration ran first?",
  createdAt: "2026-08-17T10:00:00.000Z",
  agentId: 3,
};

const agentRoleMap = new Map([
  [7, "ts"],
  [3, "coordinator"],
]);

describe("DirectedMessageRow", () => {
  it("reads as a sentence naming the recipient", () => {
    const html = renderToStaticMarkup(
      createElement(DirectedMessageRow, { ev: base, projectId: "p1", agentRoleMap }),
    );

    expect(html).toContain("asked");
    expect(html).toContain("ts");
    expect(html).toContain("Which migration ran first?");
    // The noun label and the arrow are what the phrase replaced.
    expect(html).not.toContain("Question");
    expect(html).not.toContain("→");
  });

  it("drops the todo number — the sentence carries the link instead", () => {
    const html = renderToStaticMarkup(
      createElement(
        UncLinkProvider,
        null,
        createElement(DirectedMessageRow, {
          ev: base,
          projectId: "p1",
          taskId: "t1",
          agentRoleMap,
        }),
      ),
    );
    expect(html).toContain('aria-label="Open todo #12"');
    expect(html).not.toContain("#12<");
  });

  it("leaves the header inert when no todo drawer is mounted", () => {
    // No provider in this render, so the phrase must not become a button that
    // would do nothing on click.
    const html = renderToStaticMarkup(
      createElement(DirectedMessageRow, { ev: base, projectId: "p1", taskId: "t1", agentRoleMap }),
    );
    expect(html).not.toContain("<button");
    expect(html).toContain("asked");
  });

  it("falls back to the agent id when the role map has no entry", () => {
    const html = renderToStaticMarkup(
      createElement(DirectedMessageRow, { ev: base, projectId: "p1" }),
    );

    expect(html).toContain("#7");
  });

  // Under a filter every row involves the selected agent. Naming it on an
  // inbound row would repeat a word that never varies, so the phrase goes bare.
  it("drops the counterparty when it is the filtered agent", () => {
    const outbound = renderToStaticMarkup(
      createElement(DirectedMessageRow, {
        ev: base,
        projectId: "p1",
        agentRoleMap,
        filterAgentId: 3,
      }),
    );
    expect(outbound).toContain("asked");
    expect(outbound).toContain("ts");
    expect(outbound).not.toContain("coordinator");

    // Inbound has no run header above it — the filter suppresses it — so the
    // sender leads the sentence rather than the row losing its identity.
    const inbound = renderToStaticMarkup(
      createElement(DirectedMessageRow, {
        ev: base,
        projectId: "p1",
        agentRoleMap,
        filterAgentId: 7,
      }),
    );
    expect(inbound).toContain("asked a question");
    expect(inbound).toContain("coordinator");
    expect(inbound).not.toContain(">ts<");
  });

  it("still renders the phrase when the payload had no seq", () => {
    const noSeq = { ...base };
    delete noSeq.todoSeq;
    const html = renderToStaticMarkup(
      createElement(DirectedMessageRow, { ev: noSeq, projectId: "p1", agentRoleMap }),
    );

    expect(html).not.toContain("<button");
    expect(html).toContain("asked");
    expect(html).toContain("ts");
  });

  describe("another task's coordinator", () => {
    const render = (ev: Extract<ChatTranscriptEvent, { kind: "directed" }>, filter?: number) =>
      renderToStaticMarkup(
        createElement(DirectedMessageRow, {
          ev,
          projectId: "p1",
          agentRoleMap,
          ...(filter !== undefined ? { filterAgentId: filter } : {}),
        }),
      );
    const fromParent = { ...base, senderWire: "parent", agentId: null, recipientAgentId: 3 };
    const record = (
      inputKind: "cross_task_question" | "cross_task_answer",
      recipientLabel: string,
      body: string,
    ) => ({
      ...base,
      inputKind,
      senderWire: "coordinator",
      agentId: 3,
      recipientAgentId: null,
      recipientLabel,
      body,
    });
    beforeEach(() => {
      projectSlugs.clear();
    });

    it("leads with an external sender and names the local recipient unfiltered", () => {
      const html = render(fromParent);
      expect(html).toMatch(/parent<\/span>.*asked<\/span>.*coordinator<\/span>/);
      expect(html).toContain('data-direction="inbound"');
      expect(html).toContain('aria-label="parent agent"');
      expect(html).not.toContain("--peer-hue");

      const filtered = render(fromParent, 3);
      expect(filtered).toMatch(/parent<\/span>.*asked a question<\/span>/);
      expect(filtered).not.toContain("coordinator");
      expect(filtered).toContain('data-direction="inbound"');
    });

    it("names an external recipient on the author's outbound records", () => {
      const replied = render(record("cross_task_answer", "parent", "Version 7."));
      expect(replied).toMatch(/replied to<\/span>.*parent<\/span>/);
      expect(replied).toContain('data-direction="outbound"');
      expect(replied).toContain('aria-label="parent agent"');
      expect(render(record("cross_task_question", "parent", "Which API?"))).toMatch(
        /asked<\/span>.*parent<\/span>/,
      );
      const first = render(record("cross_task_answer", "child #1", "Use REST."));
      const second = render(record("cross_task_answer", "child #2", "Use gRPC."));
      expect(first).toMatch(/replied to<\/span>.*child #1<\/span>/);
      expect(first).toContain("Use REST.");
      expect(second).toMatch(/replied to<\/span>.*child #2<\/span>/);
      expect(second).toContain("Use gRPC.");
    });

    it("labels both ends of a linked child's exchange with its current slug", () => {
      const asked = {
        ...base,
        recipientAgentId: null,
        recipientLabel: "child #4",
        peerProjectId: "p2",
      };
      const replied = {
        ...base,
        inputKind: "cross_task_answer" as const,
        senderWire: "child #4",
        agentId: null,
        recipientAgentId: 3,
        peerProjectId: "p2",
      };
      projectSlugs.set("p2", { accountSlug: "acme", projectSlug: "linked" });
      expect(
        [render(asked), render(replied)].map((html) => html.includes("child #4 · linked<")),
      ).toEqual([true, true]);
      projectSlugs.set("p2", { accountSlug: "acme", projectSlug: "renamed" });
      expect(
        [render(asked), render(replied)].map((html) => html.includes("child #4 · renamed<")),
      ).toEqual([true, true]);
      expect(render({ ...asked, peerProjectId: "p1" })).toContain("child #4<");
    });

    it("shows no slug for a child without a recorded project", () => {
      projectSlugs.set("p1", { accountSlug: "acme", projectSlug: "host" });
      const html = render({ ...base, recipientAgentId: null, recipientLabel: "child #4" });
      expect(html).toContain("child #4<");
      expect(html).not.toContain(" · ");
    });
  });

  describe("body only", () => {
    // A worker assignment with an attached document: the coordinator wrote the
    // brief, the worker received it framed and with the file link swapped for
    // the read instruction. The row shows the brief alone, in either mode.
    const assignment: Extract<ChatTranscriptEvent, { kind: "directed" }> = {
      ...base,
      inputKind: "assignment",
      body: "Review [spec](file://docs/spec.md).",
    };
    const render = (ev: typeof assignment, verbose: boolean) => {
      const props: ComponentProps<typeof ChatVerboseSsrProvider> = {
        value: verbose,
        children: createElement(DirectedMessageRow, { ev, projectId: "p1", agentRoleMap }),
      };
      return renderToStaticMarkup(createElement(ChatVerboseSsrProvider, props));
    };

    it.each([false, true])(
      "shows the sender's words without a delivered-text disclosure in verbose=%s",
      (verbose) => {
        const html = render(assignment, verbose);
        expect(html).toContain("Review [spec](file://docs/spec.md).");
        expect(html).not.toContain("Delivered text");
        expect(html).not.toContain("for the attached document");
      },
    );

    it("frames an undelivered reply in red", () => {
      const html = render(
        {
          ...assignment,
          inputKind: "question_answered",
          senderWire: "user_joe",
          senderUserId: "u1",
          body: "Yes",
          deliveryFailure: "Not delivered (dropped)",
        },
        true,
      );
      expect(html).toContain('data-direction="user-reply"');
      expect(html).toContain('data-delivery-failed="true"');
      expect(html).toContain('data-testid="chat-delivery-failure-line"');
      expect(html).toContain("Not delivered (dropped)");
      expect(html).not.toContain("Delivered text");
    });

    it("frames an undelivered agent brief in red", () => {
      const html = render({ ...assignment, deliveryFailure: "Not delivered (dropped)" }, true);
      expect(html).toContain('data-delivery-failed="true"');
      expect(html).toContain("Not delivered (dropped)");
      expect(html).not.toContain("Delivered text");
    });
  });
});

describe("channel transcript rows", () => {
  const message: Extract<ChatTranscriptEvent, { kind: "channel-message" }> = {
    id: "message",
    kind: "channel-message",
    agentId: null,
    recipientAgentId: 7,
    createdAt: "2026-12-01T10:00:00.000Z",
    body: "Hello <@U0123456789>\nSecond line",
    integration: {
      provider: "slack",
      eventType: "slack.thread_reply",
      author: { kind: "external", providerUserId: "U0123456789" },
      channel: { id: "c1", provider: "slack", kind: "thread" },
    },
  };
  const machine: Extract<ChatTranscriptEvent, { kind: "channel-event" }> = {
    ...message,
    id: "event",
    kind: "channel-event",
    integration: {
      provider: "github",
      eventType: "github.ci",
      channel: { id: "pr1", provider: "github", kind: "pr_comment" },
      author: { kind: "machine" },
    },
    body: "Build failed\nRun details",
  };
  const post: Extract<ChatTranscriptEvent, { kind: "channel-post" }> = {
    id: "post",
    createdAt: message.createdAt,
    kind: "channel-post",
    agentId: 7,
    channelPost: {
      channelId: "pr1",
      provider: "github",
      kind: "pr_comment",
      text: "Fixed the checks",
      fileCount: 2,
      opIds: ["op1", "op2"],
    },
    deliveryFailure: "Not delivered. The provider rejected the delivery.",
  };
  const check: Extract<ChatTranscriptEvent, { kind: "check" }> = {
    id: "check",
    kind: "check",
    agentId: 7,
    createdAt: message.createdAt,
    prNumber: 42,
    succeeded: ["quality / lint"],
    failed: [],
  };
  beforeEach(() => {
    rosterQuery.mockReset().mockReturnValue({ data: { channels: [] } });
    slackNamesQuery.mockReset().mockReturnValue({ data: {} });
    projectQuery.mockReset().mockReturnValue({ data: { accountId: "a1" } });
    memberQuery.mockReset().mockReturnValue({ data: [{ userId: "alice", name: "Alice Member" }] });
  });
  function render(
    ev: typeof message | typeof machine | typeof post | typeof check,
    expanded = false,
    verbose = true,
  ) {
    const store = new TranscriptRowState();
    store.set(ev.id, `${ev.kind === "check" ? "checks" : ev.kind}:${ev.id}`, expanded);
    const context = { projectId: "p1", taskId: "t1" };
    const row =
      ev.kind === "channel-message"
        ? createElement(ChannelMessageRow, { ev, ...context })
        : ev.kind === "channel-event"
          ? createElement(ChannelEventRow, { ev, ...context })
          : ev.kind === "check"
            ? createElement(CheckTranscriptRow, { event: ev })
            : createElement(ChannelPostRow, { ev, actorName: "coordinator", ...context });
    const queryClient = new QueryClient();
    const scopeProps: ComponentProps<typeof TranscriptRowScope> = {
      store,
      row: ev.id,
      children: row,
    };
    const verboseProps: ComponentProps<typeof ChatVerboseSsrProvider> = {
      value: verbose,
      children: createElement(TranscriptRowScope, scopeProps),
    };
    try {
      return renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(ChatVerboseSsrProvider, verboseProps),
        ),
      );
    } finally {
      queryClient.clear();
    }
  }

  it("labels an unmapped Slack user, a forge login, and an unc member", () => {
    expect(render(message)).toContain("U0123456789");
    expect(render(message)).toContain("in Slack thread");
    const integration = {
      provider: "github",
      eventType: "github.comment",
      author: { kind: "external" as const, providerUserId: "123", login: "octocat" },
    };
    expect(render({ ...message, integration })).toContain("@octocat");
    expect(
      render({
        ...message,
        integration: { ...integration, author: { kind: "member", userId: "alice" } },
      }),
    ).toContain("Alice Member");
  });

  it("withholds cached Slack names once the viewer's roster no longer holds the channel", () => {
    rosterQuery.mockReturnValue({
      data: { channels: [{ id: "c1", provider: "slack", label: "#support", url: null }] },
    });
    // An observer may still hold a cached answer even after its query is disabled.
    slackNamesQuery.mockReturnValue({ data: { U0123456789: "Pat External" } });
    const visible = render(message);
    expect(visible).toContain("Pat External");
    expect(visible).toContain("U0123456789");
    expect(visible).toContain("#support");
    expect(slackNamesQuery).toHaveBeenCalledWith(
      { projectId: "p1", taskId: "t1", channelId: "c1", ids: [] },
      expect.objectContaining({ enabled: false }),
    );
    rosterQuery.mockReturnValue({ data: { channels: [] } });
    const revoked = render(message);
    expect(revoked).not.toContain("Pat External");
    expect(revoked).not.toContain("#support");
    expect(revoked).toContain("&lt;@U0123456789&gt;");
  });

  it("places CI on the rail and renders failed channel posts with their card and reason", () => {
    const rail = render(machine);
    expect(rail).toContain('data-testid="channel-event"');
    expect(rail).toContain("is-rail");
    expect(rail).toContain("CI");
    expect(rail).toContain("Build failed");
    const failed = render(post);
    expect(failed).toContain('data-testid="channel-post"');
    expect(failed).toContain("channel-post-card is-error");
    expect(failed).toContain('data-delivery-failed="true"');
    expect(failed).toContain('data-testid="chat-delivery-failure-line"');
    expect(failed).toContain("Fixed the checks");
    expect(failed).toContain("+2 files");
    expect(failed).toContain(post.deliveryFailure);
    expect(failed).toContain("commented on");
  });

  it.each([false, true])(
    "keeps inbound messages expandable on the rail in verbose=%s",
    (verbose) => {
      const collapsed = render(message, false, verbose);
      expect(collapsed).toContain("is-rail");
      expect(collapsed).toContain('aria-expanded="false"');
      expect(collapsed).not.toContain('data-testid="prose"');

      const expanded = render(message, true, verbose);
      expect(expanded).toContain("is-rail");
      expect(expanded).toContain('aria-expanded="true"');
      expect(expanded).toContain("chat-meta-expanded-content ml-auto");
      expect(expanded).toContain("Second line");
    },
  );

  it.each([false, true])("expands machine events in verbose=%s", (verbose) => {
    const collapsed = render(machine, false, verbose);
    expect(collapsed).toContain("is-rail");
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).toContain("lucide-chevron-right");
    expect(collapsed).toContain("Build failed");
    expect(collapsed).not.toContain("Run details");

    const expanded = render(machine, true, verbose);
    expect(expanded).toContain("is-rail");
    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).toContain("Run details");
    expect(expanded).toContain('data-testid="prose"');
    expect(expanded).not.toContain("Delivered text");
  });

  it.each([false, true])("keeps passing and failed checks on the rail in verbose=%s", (verbose) => {
    const passing = render(check, false, verbose);
    expect(passing).toContain("is-rail");
    expect(passing).toContain('aria-expanded="false"');
    expect(passing).toContain("lucide-check");
    const failed = { ...check, failed: ["browser / mobile accessibility"] };
    const collapsed = render(failed, false, verbose);
    expect(collapsed).toContain("is-rail");
    expect(collapsed).toContain("lucide-x");
    expect(collapsed).not.toContain(failed.failed[0]);
    const expanded = render(failed, true, verbose);
    expect(expanded).toContain("is-rail");
    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).toContain("chat-meta-expanded ml-auto");
    expect(expanded).toContain(failed.failed[0]);
    expect(expanded).toContain(check.succeeded[0]);
  });

  it.each([false, true])("frames suppressed inbound rows when expanded=%s", (expanded) => {
    for (const ev of [message, machine]) {
      const html = render({ ...ev, deliveryFailure: "Not delivered (dropped)" }, expanded);
      expect(html).toContain('data-delivery-failed="true"');
      expect(html).toContain('data-testid="chat-delivery-failure-line"');
      expect(html).toContain("Not delivered (dropped)");
      expect(html).toContain('<div class="ml-auto w-fit max-w-full">');
      expect(html).toContain(`aria-expanded="${String(expanded)}"`);
      expect(html).not.toContain("Delivered text");
      if (expanded) expect(html).toContain('data-testid="prose"');
    }
  });

  it("keeps a suppressed concise machine event framed and expandable", () => {
    const html = render({ ...machine, deliveryFailure: "Not delivered (dropped)" }, true, false);
    expect(html).toContain('data-delivery-failed="true"');
    expect(html).toContain('data-testid="chat-delivery-failure-line"');
    expect(html).toContain("Not delivered (dropped)");
    expect(html).toContain("is-rail");
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('data-testid="prose"');
  });

  it("previews past an empty-line placeholder, judged on the whole body", () => {
    const body = "* <br />\n\nCheck the appendix";
    for (const ev of [
      { ...message, body },
      { ...machine, body },
    ]) {
      const collapsed = render(ev);
      expect(collapsed, ev.kind).toContain("Check the appendix");
      expect(collapsed, ev.kind).not.toContain("&lt;br");
    }
  });

  it("links only to a URL from the current viewer roster", () => {
    expect(render(machine, true)).not.toContain("Open in GitHub");
    expect(render(post)).not.toContain("href=");
    rosterQuery.mockReturnValue({
      data: {
        channels: [
          { id: "pr1", label: "org/repo #42", url: "https://github.com/org/repo/pull/42" },
        ],
      },
    });
    expect(render(machine, true)).toContain("Open in GitHub");
    expect(render(post)).toContain('href="https://github.com/org/repo/pull/42"');
  });
});

describe("verbose delivery rows", () => {
  it("show an empty-line placeholder as the agent receives it", () => {
    const ev: Extract<ChatTranscriptEvent, { kind: "system" }> = {
      id: "sys",
      kind: "system",
      inputKind: "plan_verdict",
      text: "Revise the intro.\n\n<br />\n\nCheck the appendix.",
      createdAt: "2026-12-01T10:00:00.000Z",
      agentId: 7,
    };
    const store = new TranscriptRowState();
    store.set(ev.id, `system:${ev.id}`, true);
    const scopeProps: ComponentProps<typeof TranscriptRowScope> = {
      store,
      row: ev.id,
      children: createElement(SystemInputRow, { ev, projectId: "p1" }),
    };
    const html = renderToStaticMarkup(createElement(TranscriptRowScope, scopeProps));
    // Handed to the renderer escaped, so it shows the literal tag.
    expect(html).toContain("\\&lt;br /&gt;");
  });
});

describe("transcriptMarks", () => {
  const at = "2026-12-01T10:00:00.000Z";
  const user = (text: string): Extract<ChatTranscriptEvent, { kind: "user" }> => ({
    id: "u",
    kind: "user",
    text,
    createdAt: at,
    agentId: null,
    pending: false,
    userId: "alice",
  });

  it("titles a turn past an empty-line placeholder", () => {
    expect(transcriptMarks([user("* <br />\n\nRevise")])[0]?.title).toBe("Revise");
  });

  it("keeps a `<br>` that shares its paragraph with text, even when the excerpt isolates it", () => {
    const ev: Extract<ChatTranscriptEvent, { kind: "channel-message" }> = {
      id: "c",
      kind: "channel-message",
      agentId: null,
      recipientAgentId: 7,
      createdAt: at,
      body: "<br />\nInclude a fallback",
      integration: {
        provider: "slack",
        eventType: "slack.thread_reply",
        author: { kind: "external", providerUserId: "U0123456789" },
        channel: { id: "c1", provider: "slack", kind: "thread" },
      },
    };
    expect(transcriptMarks([ev])[0]?.detail).toContain("<br />");
  });

  it("gives a rejection of only a placeholder no detail", () => {
    const ev: Extract<ChatTranscriptEvent, { kind: "user-act" }> = {
      id: "r",
      kind: "user-act",
      variant: "plan-rejected",
      userId: "alice",
      feedback: "* <br />",
      createdAt: at,
      agentId: null,
    };
    expect(transcriptMarks([ev])[0]).toMatchObject({ title: "Plan rejected", detail: "" });
  });
});
