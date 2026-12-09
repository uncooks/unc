import { describe, expect, it, vi } from "vitest";
import {
  activateDocumentToolNavigation,
  documentToolNavigation,
  transcriptEntityHref,
} from "@/lib/transcript-entity-navigation";
import {
  EVENT_VERBOSITY,
  isVisibleAtVerbosity,
  CONCISE_KEPT_MCP_TOOLS,
  VERBOSE_ONLY_EVENT_TYPES,
} from "@/lib/transcript-verbosity";
import { type ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { userActBody } from "@/lib/user-act-body";
import {
  parseProviderEventPayload,
  providerEventPayloadSchemaByKind,
} from "@/lib/provider-event-receipts";
import { latestCodexAuthState } from "@/lib/codex-auth-events";
import { type UiEventWire } from "@/lib/ui-event-wire";

describe("transcript-entity-navigation", () => {
  describe("transcriptEntityHref", () => {
    it("routes task and plan references through the canonical task redirect", () => {
      expect(transcriptEntityHref({ kind: "task", taskDbId: "task/id" })).toBe(
        "/api/go/task/task%2Fid",
      );
      expect(transcriptEntityHref({ kind: "plan", taskDbId: "task/id", planId: "plan?id" })).toBe(
        "/api/go/task/task%2Fid?planId=plan%3Fid",
      );
    });

    it.each([
      { kind: "memory", memoryId: 1 } as const,
      { kind: "todo", todoSeq: 2 } as const,
      { kind: "role", roleId: "role-1" } as const,
      { kind: "workflow", workflowId: "workflow-1" } as const,
    ])("keeps $kind references on their in-place drawer path", (entityRef) => {
      expect(transcriptEntityHref(entityRef)).toBeNull();
    });

    it("routes an exact foreign revision by its canonical owning slug", async () => {
      const navigation = documentToolNavigation(
        {
          kind: "document",
          documentSeq: 1,
          sourceRef: "unc://owner/document/1-4",
        },
        "acting-id",
        "acting-task",
        new Map([
          ["acting-id", { accountSlug: "account", projectSlug: "acting" }],
          ["owner-id", { accountSlug: "account", projectSlug: "owner" }],
        ]),
      );
      // No acting task across projects, but the transcript's task still
      // reviews the revision it wrote there.
      expect(navigation).toEqual({
        kind: "revision",
        revisionRef: "unc://owner/document/1-4",
        projectId: "owner-id",
        reviewTask: { projectId: "acting-id", taskId: "acting-task" },
      });
      if (!navigation) throw new Error("revision navigation missing");
      const openRevision = vi.fn();
      await activateDocumentToolNavigation(navigation, {
        resolveProposalContext: vi.fn(),
        openProposal: vi.fn(),
        openRevision,
      });
      expect(openRevision).toHaveBeenCalledWith("unc://owner/document/1-4", {
        projectId: "owner-id",
        reviewTask: { projectId: "acting-id", taskId: "acting-task" },
      });
    });

    it("routes a recorded owning project without consulting the directory", () => {
      expect(
        documentToolNavigation(
          {
            kind: "document",
            documentSeq: 1,
            sourceRef: "unc://owner/document/1-4",
            projectId: "owner-id",
          },
          "acting-id",
          "acting-task",
          new Map(),
        ),
      ).toEqual({
        kind: "revision",
        revisionRef: "unc://owner/document/1-4",
        projectId: "owner-id",
        reviewTask: { projectId: "acting-id", taskId: "acting-task" },
      });
    });

    it.each([
      { kind: "document", documentSeq: 1 } as const,
      {
        kind: "document",
        documentSeq: 2,
        sourceRef: "unc://owner/document/1-4",
      } as const,
    ])("omits unsafe document navigation for $entityRef", (entityRef) => {
      expect(
        documentToolNavigation(
          entityRef,
          "acting-id",
          "acting-task",
          new Map([["acting-id", { accountSlug: "account", projectSlug: "acting" }]]),
        ),
      ).toBeNull();
    });
  });
});

describe("transcript-verbosity", () => {
  /**
   * The Tier-1 list, asserted BY NAME.
   *
   * Every one of these either renders a row a reader wants or drives a
   * client-side state machine, and the state ones were found by auditing
   * consumers rather than grepping `payload.type ===` — several are read through
   * `switch (payload.type)` case labels, which that grep does not find. Naming
   * them here means demoting one is a deliberate act with a failing test, not an
   * edit to a table that "looked like telemetry".
   */
  const MUST_ALWAYS_PASS = [
    // Agent lifecycle and state — the status line, avatars and the working
    // indicator all read these.
    "AgentStateChanged",
    "AgentSpawned",
    "AgentExited",
    "SpawnFailed",
    // The ONLY event that clears the runtime-disconnected flag.
    "ActiveAgents",
    "RuntimeDisconnected",
    // The conversation itself.
    "AgentMessage",
    // The only trigger for the prompt/response/token detail drawer.
    "SubagentMessage",
    "AgentResponseDelta",
    "AgentDreamingStarted",
    "UserChat",
    "ConversationReset",
    "FeedbackRequested",
    // Renders nothing, but resolves pending user bubbles.
    "InputSent",
    "WorktreeChanged",
    // Codex auth flow.
    "AuthRequired",
    "AuthComplete",
    "AuthFailed",
  ] as const;

  describe("transcript verbosity", () => {
    it("keeps every Tier-1 event in concise mode", () => {
      for (const eventType of MUST_ALWAYS_PASS) {
        expect(EVENT_VERBOSITY[eventType], eventType).toBe("always");
        expect(isVisibleAtVerbosity({ eventType }, "concise"), eventType).toBe(true);
      }
    });

    it("never lists a Tier-1 event as verbose-only", () => {
      for (const eventType of MUST_ALWAYS_PASS) {
        expect(VERBOSE_ONLY_EVENT_TYPES).not.toContain(eventType);
      }
    });

    it("keeps known events and input kinds in verbose mode", () => {
      for (const eventType of Object.keys(EVENT_VERBOSITY)) {
        expect(isVisibleAtVerbosity({ eventType }, "verbose"), eventType).toBe(
          eventType !== "SystemInput",
        );
      }
      expect(
        isVisibleAtVerbosity({ eventType: "McpToolCall", tool: "get_memory" }, "verbose"),
      ).toBe(true);
      expect(
        isVisibleAtVerbosity({ eventType: "SystemInput", payloadKind: "worker_exited" }, "verbose"),
      ).toBe(true);
    });

    it("drops machine-facing chatter in concise", () => {
      for (const eventType of ["ExternalMcpCall", "ContextLength", "TokenUsage"]) {
        expect(isVisibleAtVerbosity({ eventType }, "concise"), eventType).toBe(false);
      }
    });

    describe("McpToolCall keep-set", () => {
      it("keeps mutating tools whose outcome has no companion event", () => {
        for (const tool of CONCISE_KEPT_MCP_TOOLS) {
          expect(isVisibleAtVerbosity({ eventType: "McpToolCall", tool }, "concise"), tool).toBe(
            true,
          );
        }
      });

      it("keeps the manager's task cancel and restore", () => {
        for (const tool of ["cancel_task", "restore_task"]) {
          expect(isVisibleAtVerbosity({ eventType: "McpToolCall", tool }, "concise"), tool).toBe(
            true,
          );
        }
      });

      it("drops reads and listings", () => {
        for (const tool of [
          "get_memory",
          "memory_search",
          "list_tasks",
          "get_task",
          "get_todo",
          "list_agents",
        ]) {
          expect(isVisibleAtVerbosity({ eventType: "McpToolCall", tool }, "concise"), tool).toBe(
            false,
          );
        }
      });

      // `get_memory` derives a `memory` entity ref, so a ref-kind-based rule
      // would have kept it. The rule is keyed on the TOOL for exactly this.
      it("drops get_memory despite its memory entity ref", () => {
        expect(
          isVisibleAtVerbosity({ eventType: "McpToolCall", tool: "get_memory" }, "concise"),
        ).toBe(false);
        expect(CONCISE_KEPT_MCP_TOOLS.has("get_memory")).toBe(false);
      });

      it("drops a tool call with no tool recorded", () => {
        expect(isVisibleAtVerbosity({ eventType: "McpToolCall" }, "concise")).toBe(false);
      });
    });

    describe("SystemInput kinds", () => {
      it("keeps comms — the conversation is the whole premise of the mode", () => {
        for (const kind of [
          "assignment",
          "question",
          "blocker",
          "question_answered",
          "assignment_finished",
          "blocker_resolved",
          "blocker_cascade_ready",
        ]) {
          expect(
            isVisibleAtVerbosity({ eventType: "SystemInput", payloadKind: kind }, "concise"),
            kind,
          ).toBe(true);
        }
      });

      it("drops nudges", () => {
        for (const kind of [
          "incomplete_todos_nudge",
          "memory_review",
          "finish_task_nudge",
          "unknown_retired_kind",
        ]) {
          expect(
            isVisibleAtVerbosity({ eventType: "SystemInput", payloadKind: kind }, "concise"),
            kind,
          ).toBe(false);
        }
      });

      it("drops the Plan verdict machine input", () => {
        expect(
          isVisibleAtVerbosity(
            { eventType: "SystemInput", payloadKind: "plan_verdict" },
            "concise",
          ),
        ).toBe(false);
      });

      // The reader gets the same report first-class on the `ValidationCompleted`
      // row; the agent-facing text is for verbose only.
      it("drops the validation settlement notice", () => {
        expect(
          isVisibleAtVerbosity(
            { eventType: "SystemInput", payloadKind: "validation_settlement" },
            "concise",
          ),
        ).toBe(false);
        expect(
          isVisibleAtVerbosity(
            { eventType: "SystemInput", payloadKind: "validation_settlement" },
            "verbose",
          ),
        ).toBe(true);
      });

      // Lifecycle is not noise, but it is already said somewhere better: a dying
      // worker is carried by `AgentExited` and the status line, and every
      // `review_notice` call site has a surface of its own.
      it("drops lifecycle too", () => {
        for (const kind of [
          "worker_errored",
          "worker_exited",
          "worker_spawn_failed",
          "review_notice",
        ]) {
          expect(
            isVisibleAtVerbosity({ eventType: "SystemInput", payloadKind: kind }, "concise"),
            kind,
          ).toBe(false);
        }
      });

      it("hides an unrecognised input kind", () => {
        expect(
          isVisibleAtVerbosity(
            { eventType: "SystemInput", payloadKind: "some_new_kind" },
            "concise",
          ),
        ).toBe(false);
      });
    });

    it("keeps an unknown event type — a stranger beats a silent omission", () => {
      expect(isVisibleAtVerbosity({ eventType: "SomeFutureEventType" }, "concise")).toBe(true);
    });
  });
});

describe("user-act-body", () => {
  type UserActEvent = Extract<ChatTranscriptEvent, { kind: "user-act" }>;

  const base: UserActEvent = {
    id: "ev-1",
    kind: "user-act",
    variant: "plan-commented",
    planId: "plan-1",
    userId: "u1",
    createdAt: "2026-10-05T10:00:00.000Z",
    agentId: null,
  };

  describe("userActBody", () => {
    it("blockquotes every line of a plan quote and puts the comment under it", () => {
      expect(
        userActBody({
          ...base,
          planComments: [{ quote: "line one\n\nline two", body: "Why?" }],
        }),
      ).toBe("> line one\n>\n> line two\n\nWhy?");
    });

    it("skips the blockquote for a note bound to no region", () => {
      expect(userActBody({ ...base, planComments: [{ quote: "  ", body: "General." }] })).toBe(
        "General.",
      );
    });

    it("appends rejection feedback after the comments", () => {
      expect(
        userActBody({
          ...base,
          variant: "plan-rejected",
          planComments: [{ quote: "", body: "One." }],
          feedback: "Two.",
        }),
      ).toBe("One.\n\nTwo.");
    });

    it("labels diff comments with file:line and marks the old side", () => {
      expect(
        userActBody({
          ...base,
          variant: "diff-commented",
          diffComments: [{ file: "a`b.ts", line: 7, side: "old", body: "Hm." }],
          feedback: "Overall ok.",
        }),
      ).toBe("`` a`b.ts:7 `` (old)\n\nHm.\n\nOverall ok.");
    });

    it("quotes document diff text and marks fields other than the new body", () => {
      expect(
        userActBody({
          ...base,
          variant: "document-commented",
          documentComments: [
            { field: "body", side: "after", line: 2, quote: "Ship it.", body: "Which env?" },
            { field: "kind", side: "before", quote: "guide", body: "Keep it." },
          ],
        }),
      ).toBe("> Ship it.\n\nWhich env?\n\n`kind` (before)\n\n> guide\n\nKeep it.");
    });

    it("names the wireframe element, escaping markdown in the name", () => {
      expect(
        userActBody({
          ...base,
          variant: "wireframe-commented",
          wireframeComments: [{ elementId: "e1", elementName: "*Nav*", body: "Move it." }],
        }),
      ).toBe("**\\*Nav\\***\n\nMove it.");
    });

    it("is null when nothing was stored", () => {
      expect(userActBody({ ...base, commentCount: 3 })).toBeNull();
      expect(userActBody({ ...base, variant: "plan-approved" })).toBeNull();
    });
  });
});

describe("provider-event-receipts", () => {
  const mergedPayload = {
    providerPullRequestId: "gid://gitlab/MergeRequest/42",
    number: 42,
    headBranch: "unc/task-42/coordinator",
    terminalHeadSha: "0123456789abcdef0123456789abcdef01234567",
    mergeCommitSha: "abcdef0123456789abcdef0123456789abcdef01",
    occurredAt: "2026-09-04T10:00:00.000Z",
  };

  describe("provider event receipt payload contract", () => {
    it("parses a typed pull-request terminal payload", () => {
      expect(parseProviderEventPayload("pull_request_merged", mergedPayload)).toEqual(
        mergedPayload,
      );
    });

    it("selects the strict payload schema by receipt event kind", () => {
      const closedPayload = {
        providerPullRequestId: mergedPayload.providerPullRequestId,
        number: mergedPayload.number,
        headBranch: mergedPayload.headBranch,
        terminalHeadSha: mergedPayload.terminalHeadSha,
        occurredAt: mergedPayload.occurredAt,
      };
      expect(parseProviderEventPayload("pull_request_closed", closedPayload)).toEqual(
        closedPayload,
      );
    });

    it("rejects provider-specific fields outside the shared contract", () => {
      expect(
        providerEventPayloadSchemaByKind.pull_request_merged.safeParse({
          ...mergedPayload,
          githubInstallationId: 12,
        }).success,
      ).toBe(false);
    });

    it("rejects invalid pull-request evidence", () => {
      expect(
        providerEventPayloadSchemaByKind.pull_request_merged.safeParse({
          ...mergedPayload,
          number: 0,
          terminalHeadSha: "not-a-sha",
        }).success,
      ).toBe(false);
    });
  });
});

describe("codex-auth-events", () => {
  function authEvent(
    payload: UiEventWire["payload"],
    createdAt: string,
    agentId = 293,
  ): UiEventWire {
    return {
      id: `event-${createdAt}`,
      taskId: "task-1",
      agentId,
      eventType: payload.type,
      source: "runtime",
      payload,
      createdAt,
    };
  }

  describe("latestCodexAuthState", () => {
    it("returns the device verification URL and code", () => {
      const events = [
        authEvent(
          {
            type: "AuthRequired",
            adapterType: "codex",
            url: "https://auth.openai.com/codex/device",
            needsCode: true,
            code: "1H7X-KFLBX",
          },
          "2026-07-31T06:21:00.000Z",
        ),
      ];

      expect(latestCodexAuthState(events, 293)).toEqual({
        type: "required",
        url: "https://auth.openai.com/codex/device",
        code: "1H7X-KFLBX",
      });
    });

    it("lets a later completion replace the required prompt", () => {
      const events = [
        authEvent(
          {
            type: "AuthRequired",
            adapterType: "codex",
            url: "https://auth.openai.com/codex/device",
            needsCode: true,
            code: "1H7X-KFLBX",
          },
          "2026-07-31T06:21:00.000Z",
        ),
        authEvent({ type: "AuthComplete", adapterType: "codex" }, "2026-07-31T06:22:00.000Z"),
      ];

      expect(latestCodexAuthState(events, 293)).toEqual({ type: "complete" });
    });

    it("ignores authentication events for another agent", () => {
      const events = [
        authEvent(
          { type: "AuthFailed", adapterType: "codex", error: "cancelled" },
          "2026-07-31T06:21:00.000Z",
          294,
        ),
      ];

      expect(latestCodexAuthState(events, 293)).toBeNull();
    });

    it("does not reuse a completion from before a new auth failure", () => {
      const events = [
        authEvent({ type: "AuthComplete", adapterType: "codex" }, "2026-07-31T06:21:00.000Z"),
        authEvent(
          {
            type: "AgentStateChanged",
            agentId: "293",
            newState: "errored",
            errorType: "auth_failure",
          },
          "2026-07-31T07:21:00.000Z",
        ),
      ];

      expect(latestCodexAuthState(events, 293)).toBeNull();
    });
  });
});
