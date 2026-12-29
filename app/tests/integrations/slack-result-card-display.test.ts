import { RESULT_CARD_STATUS_LABELS } from "@/lib/result-card-labels";
import { createHmac } from "node:crypto";
import { serverEnv } from "@/env/server";
import { loadResultCardProjectionView } from "@/server/integrations/slack/result-card-projections";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { runCoreResultCardPass } from "../helpers/slack-review-capability";
import type { AppDb } from "@/server/db/client";
async function loadResultCardView(db: AppDb, cardId: string) {
  const [projection] = await db
    .select()
    .from(slackResultCardProjections)
    .where(eq(slackResultCardProjections.id, cardId));
  return projection ? loadResultCardProjectionView(db, projection) : null;
}
import { describe, expect, it, afterEach, vi } from "vitest";
import { slackWriteWarningCodes } from "@/lib/slack-write-warnings";
import { countDocumentLineChanges } from "@/server/engine/document-change-counts";
import {
  deriveResultValidationStatus,
  type ResultValidationRecords,
} from "@/server/engine/results/validation-status";
import { deriveResultCardStatus } from "@/server/integrations/slack/result-card-view";
import { WORK_OBJECT_ENTITY_MAX_BYTES } from "@/server/integrations/slack/block-text";
import { resultCardActions } from "@/server/integrations/slack/result-card-action-registry";
import {
  RESULT_PUBLISH_KIND,
  registerResultCardPublicationCapabilities,
} from "@/server/integrations/slack/result-card-publication";
import { slackCapabilityActionId } from "@/server/integrations/slack/press-normalize";
import { registerResultDisclosureActions } from "@/server/integrations/slack/result-card-disclosure";
import {
  renderSlackResultCard,
  RESULT_CARD_EXTERNAL_REF_TYPE,
} from "@/server/integrations/slack/result-card-render";
import {
  RESULT_CARD_TOKEN_PREFIX,
  signResultCardAction,
  verifyResultCardAction,
} from "@/server/integrations/slack/result-card-token";
import {
  resultCardStatuses,
  type ResultCardView,
} from "@/server/integrations/slack/result-card-types";
import { eq } from "drizzle-orm";
import {
  resultItems,
  slackResultCardProjections,
  taskChannels,
  taskStates,
  slackReviewCapabilities,
} from "@/server/db/schema";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  insertRevisionResultItem,
  revisionResultFixture,
  submitRevisionResult,
} from "../helpers/revision-result-fixtures";
import {
  bindTaskToSlackConversation,
  seedSlackTaskChannel,
  seedSlackIntegration,
} from "../helpers/slack";
import { isJsonObject, type JsonObject } from "@/lib/json-value";
import { type AccountIntegrationRow } from "@/server/integrations/slack/client";
import { dispatchSlackEntityDetails } from "@/server/integrations/slack/entity-details-registry";
import { obj } from "@/server/integrations/slack/interactivity-payload";
import { createFakeSlackClient } from "../helpers/fake-slack";
import {
  REVIEWER_SLACK_USER,
  REVIEW_PUBLIC_ORIGIN,
  seedSlackReviewFixture,
  type SlackReviewFixture,
} from "../helpers/slack-review-capability";

describe("result card render", () => {
  const noRecords: ResultValidationRecords = {
    linkedValidations: [],
    validationUnavailable: false,
    validationCancelledByMember: false,
    goalRound: undefined,
  };

  function view(overrides: Partial<ResultCardView> = {}): ResultCardView {
    const { memberPublishAvailable, ...card } = {
      cardId: "01CARD",
      attemptId: "01ATTEMPT",
      attemptNumber: 2,
      taskRef: "#42",
      taskTitle: "Ship the thing",
      taskUrl: "https://unc.example/acme/p/tasks/42?result=1",
      status: "ready_for_review",
      hasDocumentProposals: false,
      memberAcceptAvailable: true,
      documents: [],
      refId: "01REF",
      summary: "",
      acceptedBy: null,
      ...overrides,
    } satisfies Partial<ResultCardView>;
    return {
      ...card,
      // What production derives: Publish rides on a ready card's Accept.
      memberPublishAvailable:
        memberPublishAvailable ??
        (card.status === "ready_for_review" &&
          !card.canMemberApprove &&
          card.memberAcceptAvailable &&
          card.hasDocumentProposals),
    };
  }

  /** The card as production renders it: with the action registry's buttons. */
  function render(card: ResultCardView) {
    registerResultCardPublicationCapabilities();
    return renderSlackResultCard(card, {
      actions: resultCardActions({
        view: card,
        taskId: "01TASK",
        generation: 1,
        expiresAt: new Date("2030-01-01T00:00:00Z"),
      }),
    });
  }

  it("shows member approval as waiting for integration, never Accepted", () => {
    const status = deriveResultCardStatus({
      attemptState: "submitted",
      validationStanding: null,
      validationStatus: "pending",
      documentApplicationActive: false,
      memberApproved: true,
    });
    expect(status).toBe("approved_awaiting_goal");
    expect(RESULT_CARD_STATUS_LABELS.approved_awaiting_goal).toBe(
      "Approved — awaiting goal integration",
    );
    const rendered = render(view({ status: "submitted", canMemberApprove: true }));
    expect(JSON.stringify(rendered)).toContain('"text":"Approve"');
    expect(JSON.stringify(rendered)).not.toContain('"text":"Accept"');
  });

  describe("Result card status", () => {
    it("tells a pre-round NULL standing from a passed-round NULL standing", () => {
      const preRound = deriveResultValidationStatus({
        validationRequired: true,
        attemptState: "submitted",
        records: noRecords,
        goalRequests: [],
        mayReadGoalValidationState: true,
      });
      const passed = deriveResultValidationStatus({
        validationRequired: true,
        attemptState: "submitted",
        records: {
          ...noRecords,
          linkedValidations: [{ id: "v1", number: 1, status: "completed" }],
        },
        goalRequests: [],
        mayReadGoalValidationState: true,
      });
      expect(preRound).toBe("pending");
      expect(passed).toBe("passed");
      const card = (validationStatus: typeof preRound) =>
        deriveResultCardStatus({
          attemptState: "submitted",
          validationStanding: null,
          validationStatus,
          documentApplicationActive: false,
        });
      expect(card(preRound)).toBe("submitted");
      expect(card(passed)).toBe("ready_for_review");
    });

    it("maps a submitted attempt through standing, then validation status", () => {
      const base = {
        attemptState: "submitted" as const,
        validationStatus: "pending" as const,
        documentApplicationActive: false,
      };
      expect(deriveResultCardStatus({ ...base, validationStanding: "running" })).toBe("validating");
      expect(deriveResultCardStatus({ ...base, validationStanding: "unavailable" })).toBe(
        "validation_unavailable",
      );
      expect(
        deriveResultCardStatus({
          ...base,
          validationStanding: null,
          validationStatus: "not_required",
        }),
      ).toBe("ready_for_review");
      expect(
        deriveResultCardStatus({
          ...base,
          validationStanding: null,
          documentApplicationActive: true,
        }),
      ).toBe("document_application_pending");
    });

    it("reads a member-cancelled round as ready for review with the unavailable card's actions", () => {
      const base = {
        attemptState: "submitted" as const,
        documentApplicationActive: false,
      };
      for (const unavailable of [
        { validationStanding: "unavailable" as const, validationStatus: "pending" as const },
        { validationStanding: null, validationStatus: "unavailable" as const },
      ]) {
        expect(deriveResultCardStatus({ ...base, ...unavailable })).toBe("validation_unavailable");
        expect(
          deriveResultCardStatus({ ...base, ...unavailable, validationCancelledByMember: true }),
        ).toBe("validation_cancelled");
      }
      expect(RESULT_CARD_STATUS_LABELS.validation_cancelled).toBe("Ready for review");
      expect(JSON.stringify(render(view({ status: "validation_cancelled" })))).toContain(
        "Ready for review",
      );

      // Same buttons as the unavailable card, for every card the registry
      // serves: no Accept or Publish, and Approve kept for a goal child.
      registerResultCardPublicationCapabilities();
      const expiresAt = new Date(Date.now() + 86_400_000);
      const labels = (actions: ReturnType<typeof resultCardActions> | undefined) =>
        [...(actions?.primary_actions ?? []), ...(actions?.overflow_actions ?? [])].map(
          (action) => action.text,
        );
      for (const canMemberApprove of [false, true]) {
        for (const hasDocumentProposals of [false, true]) {
          const card = (status: ResultCardView["status"]) =>
            view({ status, canMemberApprove, hasDocumentProposals });
          const registry = (status: ResultCardView["status"]) =>
            resultCardActions({ view: card(status), taskId: "01TASK", generation: 1, expiresAt });
          expect(registry("validation_cancelled")).toEqual(registry("validation_unavailable"));
          expect(labels(registry("validation_cancelled"))).toEqual(
            canMemberApprove ? ["Request changes", "Approve"] : ["Request changes"],
          );
        }
      }
    });

    it("withholds Accept and Publish from a ready card the member may not Accept yet", () => {
      const labels = (card: ResultCardView) => {
        const actions = render(card).entity.entity_payload.actions;
        return [...(actions?.primary_actions ?? []), ...(actions?.overflow_actions ?? [])].map(
          (action) => action.text,
        );
      };
      for (const hasDocumentProposals of [false, true]) {
        const card = (memberAcceptAvailable: boolean) =>
          view({ status: "ready_for_review", hasDocumentProposals, memberAcceptAvailable });
        expect(labels(card(false))).toEqual(["Request changes"]);
        expect(labels(card(true))).toEqual(
          hasDocumentProposals
            ? ["Request changes", "Publish", "Accept (library only)"]
            : ["Request changes", "Accept"],
        );
      }
    });

    it("maps terminal attempt states", () => {
      const base = {
        validationStanding: null,
        validationStatus: "passed" as const,
        documentApplicationActive: false,
      };
      expect(deriveResultCardStatus({ ...base, attemptState: "invalidated" })).toBeNull();
      expect(deriveResultCardStatus({ ...base, attemptState: "cancelled" })).toBe("cancelled");
      expect(deriveResultCardStatus({ ...base, attemptState: "accepted" })).toBe("accepted");
      expect(
        deriveResultCardStatus({
          ...base,
          attemptState: "accepted",
          documentApplicationActive: true,
        }),
      ).toBe("document_application_pending");
      expect(deriveResultCardStatus({ ...base, attemptState: "changes_requested" })).toBe(
        "changes_requested",
      );
      expect(
        deriveResultCardStatus({
          ...base,
          attemptState: "changes_requested",
          validationStanding: "failed",
        }),
      ).toBe("validation_failed");
    });

    it("reports validation unavailable from the lifecycle fact", () => {
      expect(
        deriveResultValidationStatus({
          validationRequired: true,
          attemptState: "submitted",
          records: { ...noRecords, validationUnavailable: true },
          goalRequests: [],
          mayReadGoalValidationState: true,
        }),
      ).toBe("unavailable");
    });
  });

  /** The rendered message with each signed action value replaced by its action id. */
  function snapshot(rendered: ReturnType<typeof renderSlackResultCard>) {
    const actions = rendered.entity.entity_payload.actions;
    const unsigned = (list: NonNullable<typeof actions>["primary_actions"]) =>
      list?.map((entry) => ({ ...entry, value: `<signed ${entry.action_id}>` }));
    return {
      ...rendered,
      entity: {
        ...rendered.entity,
        entity_payload: {
          ...rendered.entity.entity_payload,
          ...(actions
            ? {
                actions: {
                  ...(actions.primary_actions
                    ? { primary_actions: unsigned(actions.primary_actions) }
                    : {}),
                  ...(actions.overflow_actions
                    ? { overflow_actions: unsigned(actions.overflow_actions) }
                    : {}),
                },
              }
            : {}),
        },
      },
    };
  }

  /** The description field's markdown, or "" when the card has none. */
  function descriptionOf(rendered: ReturnType<typeof renderSlackResultCard>): string {
    const field = rendered.entity.entity_payload.fields?.description;
    return typeof field === "object" &&
      field !== null &&
      !Array.isArray(field) &&
      typeof field.value === "string"
      ? field.value
      : "";
  }

  function occurrences(haystack: string, needle: string): number {
    return haystack.split(needle).length - 1;
  }

  const proposal = {
    documentId: "d1",
    title: "Launch notes",
    change: "created" as const,
    added: 12,
    removed: 0,
    publishStatus: null,
  };

  describe("Result card render", () => {
    it("renders a proposal card with each fact once", () => {
      const rendered = render(view({ hasDocumentProposals: true, documents: [proposal] }));
      expect(snapshot(rendered)).toMatchInlineSnapshot(`
        {
          "entity": {
            "entity_payload": {
              "actions": {
                "overflow_actions": [
                  {
                    "action_id": "unc_capability:result.accept",
                    "text": "Accept (library only)",
                    "value": "<signed unc_capability:result.accept>",
                  },
                ],
                "primary_actions": [
                  {
                    "action_id": "unc_capability:result.request_changes_open",
                    "text": "Request changes",
                    "value": "<signed unc_capability:result.request_changes_open>",
                  },
                  {
                    "action_id": "unc_capability:result.publish",
                    "style": "primary",
                    "text": "Publish",
                    "value": "<signed unc_capability:result.publish>",
                  },
                ],
              },
              "attributes": {
                "full_size_preview": {
                  "is_supported": true,
                  "mime_type": "application/vnd.slack-embed",
                },
                "title": {
                  "text": "#42 Ship the thing",
                },
              },
              "fields": {
                "description": {
                  "format": "markdown",
                  "value": "- Launch notes: created, +12 -0",
                },
                "status": {
                  "tag_color": "blue",
                  "value": "Ready for review",
                },
              },
            },
            "entity_type": "slack#/entities/task",
            "external_ref": {
              "id": "01CARD",
              "type": "result_card",
            },
            "url": "https://unc.example/acme/p/tasks/42?result=1",
          },
          "text": "",
        }
      `);
    });

    it("renders an accepted card with the publish status on the document line", () => {
      const rendered = render(
        view({
          status: "accepted",
          hasDocumentProposals: true,
          documents: [{ ...proposal, publishStatus: "published" }],
        }),
      );
      expect(snapshot(rendered)).toMatchInlineSnapshot(`
      {
        "entity": {
          "entity_payload": {
            "attributes": {
              "full_size_preview": {
                "is_supported": true,
                "mime_type": "application/vnd.slack-embed",
              },
              "title": {
                "text": "#42 Ship the thing",
              },
            },
            "fields": {
              "description": {
                "format": "markdown",
                "value": "- Launch notes: created, +12 -0, Published to Canvas",
              },
              "status": {
                "tag_color": "green",
                "value": "Accepted",
              },
            },
          },
          "entity_type": "slack#/entities/task",
          "external_ref": {
            "id": "01CARD",
            "type": "result_card",
          },
          "url": "https://unc.example/acme/p/tasks/42?result=1",
        },
        "text": "",
      }
    `);
    });

    it.each(Object.entries(RESULT_CARD_STATUS_LABELS))(
      "shows %s as its label exactly once and no Result ref",
      (status, label) => {
        const rendered = render(
          view({
            status: status as ResultCardView["status"],
            hasDocumentProposals: true,
            documents: [proposal],
          }),
        );
        expect(rendered).not.toHaveProperty("blocks");
        const all = JSON.stringify(snapshot(rendered));
        expect(all).not.toContain("unc://");
        expect(all).not.toContain("result/");
        expect(occurrences(all, label)).toBe(1);
        expect(rendered.entity.entity_payload.fields?.status).toMatchObject({ value: label });
        expect(rendered.entity.entity_payload.attributes).not.toHaveProperty("display_id");
        expect(rendered.entity.entity_payload.attributes).not.toHaveProperty("display_type");
        expect(rendered.entity.entity_payload.attributes).not.toHaveProperty("product_name");
      },
    );

    it("posts the card with no message text and the raw title on the card", () => {
      for (const status of resultCardStatuses) {
        const rendered = render(
          view({
            status,
            taskTitle: "Fix <a> & b",
            acceptedBy: { slackUserId: "U0ACCEPT1", name: "joe" },
          }),
        );
        expect(rendered.text).toBe("");
        expect(rendered.entity.entity_payload.attributes.title).toEqual({
          text: "#42 Fix <a> & b",
        });
      }
    });

    it("carries no description without documents", () => {
      const { entity } = render(view());
      expect(entity.entity_payload.fields).toEqual({
        status: { value: RESULT_CARD_STATUS_LABELS.ready_for_review, tag_color: "blue" },
      });
    });

    it("builds a task entity with a stable external ref and an embed preview", () => {
      const { entity } = render(view());
      expect(entity.entity_type).toBe("slack#/entities/task");
      expect(entity.url).toBe("https://unc.example/acme/p/tasks/42?result=1");
      expect(entity.external_ref).toEqual({ id: "01CARD", type: "result_card" });
      expect(entity.entity_payload.attributes.full_size_preview).toEqual({
        is_supported: true,
        mime_type: "application/vnd.slack-embed",
      });
    });

    it("offers Publish, Reject and an Accept (library only) overflow with document proposals", () => {
      const { entity } = render(
        view({
          hasDocumentProposals: true,
          documents: [
            {
              documentId: "d1",
              title: "Spec",
              change: "updated",
              added: 3,
              removed: 1,
              publishStatus: null,
            },
          ],
        }),
      );
      const actions = entity.entity_payload.actions;
      expect(actions?.primary_actions?.map((a) => [a.text, a.action_id, a.style])).toEqual([
        ["Request changes", slackCapabilityActionId("result.request_changes_open"), undefined],
        ["Publish", slackCapabilityActionId(RESULT_PUBLISH_KIND), "primary"],
      ]);
      expect(actions?.overflow_actions?.map((a) => [a.text, a.action_id])).toEqual([
        ["Accept (library only)", slackCapabilityActionId("result.accept")],
      ]);
    });

    it("offers Accept and Reject without document proposals", () => {
      const { entity } = render(view());
      expect(entity.entity_payload.actions?.primary_actions?.map((a) => a.action_id)).toEqual([
        slackCapabilityActionId("result.request_changes_open"),
        slackCapabilityActionId("result.accept"),
      ]);
      expect(entity.entity_payload.actions?.overflow_actions).toBeUndefined();
    });

    it("renders created and updated document line counts", () => {
      const { entity } = render(
        view({
          documents: [
            { ...proposal, documentId: "created", title: "Created doc", added: 4 },
            {
              ...proposal,
              documentId: "updated",
              title: "Updated doc",
              change: "updated",
              added: 2,
              removed: 3,
            },
          ],
        }),
      );
      expect(entity.entity_payload.fields?.description).toEqual({
        value: "- Created doc: created, +4 -0\n- Updated doc: updated, +2 -3",
        format: "markdown",
      });
    });

    it("renders each document's Canvas publish status after its line counts", () => {
      const doc = (documentId: string, publishStatus: "publishing" | "published" | "failed") => ({
        ...proposal,
        documentId,
        title: `Doc ${documentId}`,
        added: 1,
        publishStatus,
      });
      const rendered = render(
        view({
          status: "accepted",
          documents: [doc("a", "publishing"), doc("b", "published"), doc("c", "failed")],
        }),
      );
      expect(descriptionOf(rendered)).toBe(
        [
          "- Doc a: created, +1 -0, Publishing to Canvas",
          "- Doc b: created, +1 -0, Published to Canvas",
          "- Doc c: created, +1 -0, Canvas publish failed",
        ].join("\n"),
      );
    });

    it("bounds a long document list to Slack's section limit, first documents first", () => {
      const documents = Array.from({ length: 100 }, (_, index) => ({
        documentId: `doc-${String(index)}`,
        title: `Document ${String(index).padStart(3, "0")} ${"long title words ".repeat(20)}`,
        change: "updated" as const,
        added: index,
        removed: 1,
        publishStatus: null,
      }));
      const rendered = render(view({ documents }));
      const text = descriptionOf(rendered);
      expect(text.length).toBeGreaterThan(0);
      expect(text.length).toBeLessThanOrEqual(3000);
      expect(text.startsWith("- Document 000")).toBe(true);
      const shown = text.split("\n").filter((line) => line.includes(": updated, +")).length;
      expect(shown).toBeGreaterThan(0);
      expect(shown).toBeLessThan(100);
      expect(text.split("\n").at(-1)).toBe(`and ${String(100 - shown)} more`);
      expect(render(view({ documents }))).toEqual(rendered);
    });

    it("puts the summary first in the description, within Slack's section limit", () => {
      const documents = Array.from({ length: 100 }, (_, index) => ({
        documentId: `doc-${String(index)}`,
        title: `Document ${String(index)}`,
        change: "created" as const,
        added: 1,
        removed: 0,
        publishStatus: null,
      }));
      const text = descriptionOf(render(view({ summary: "Shipped the **thing**.", documents })));
      expect(text.startsWith("Shipped the **thing**.\n\n- Document 0: created, +1 -0")).toBe(true);
      expect(text.length).toBeLessThanOrEqual(3000);

      const long = descriptionOf(render(view({ summary: "x".repeat(5000) })));
      expect(long.length).toBeLessThanOrEqual(3000);
      expect(long.endsWith("…")).toBe(true);
      expect(descriptionOf(render(view({ summary: "Only the summary" })))).toBe("Only the summary");
    });

    it("keeps the entity within Slack's metadata budget in bytes, cutting only the description", () => {
      registerResultCardPublicationCapabilities();
      registerResultDisclosureActions();
      const loneSurrogate =
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
      const documents = Array.from({ length: 100 }, (_, index) => ({
        documentId: `doc-${String(index)}`,
        title: `Document ${String(index)}`,
        change: "created" as const,
        added: 1,
        removed: 0,
        publishStatus: null,
      }));
      const stressed = {
        hasDocumentProposals: true,
        canMemberApprove: false,
        taskTitle: "t".repeat(200),
        disclosure: { ownerUserId: "01OWNER", state: "available" as const },
      };
      const expiresAt = new Date(Date.now() + 7 * 86_400_000);
      const render = (overrides: Partial<ResultCardView>) => {
        const card = view({ ...stressed, ...overrides });
        return renderSlackResultCard(card, {
          actions: resultCardActions({
            view: card,
            taskId: "01TASK",
            generation: 1,
            expiresAt,
          }),
        });
      };
      const labels = (card: ReturnType<typeof renderSlackResultCard>) => {
        const actions = card.entity.entity_payload.actions;
        return [...(actions?.primary_actions ?? []), ...(actions?.overflow_actions ?? [])].map(
          (action) => action.text,
        );
      };
      expect(labels(render({ status: "ready_for_review" }))).toEqual([
        "Request changes",
        "Publish",
        "Accept (library only)",
        "Share result",
      ]);
      for (const status of resultCardStatuses) {
        for (const overrides of [
          { summary: "漢".repeat(5000) },
          { summary: "🙂".repeat(3000) },
          { summary: "x".repeat(5000), documents },
          { summary: "漢".repeat(1500), documents },
        ]) {
          const rendered = render({ status, ...overrides });
          const text = descriptionOf(rendered);
          expect(Buffer.byteLength(JSON.stringify(rendered.entity))).toBeLessThanOrEqual(
            WORK_OBJECT_ENTITY_MAX_BYTES,
          );
          expect(loneSurrogate.test(text)).toBe(false);
          expect(rendered.entity.entity_payload.attributes.title.text).toBe(
            render({ status }).entity.entity_payload.attributes.title.text,
          );
          expect(rendered.entity.entity_payload.actions).toEqual(
            render({ status }).entity.entity_payload.actions,
          );
          if (overrides.documents) {
            // The summary is clipped first; the card still says how many documents it has.
            const [summary, tail] = text.split("\n\n");
            expect(summary?.endsWith("…")).toBe(true);
            expect(tail).toMatch(/^(- Document 0: created, \+1 -0\n(.+\n)*)?and \d+ more$/);
          } else {
            expect(text.length).toBeGreaterThan(0);
            expect(text.endsWith("…")).toBe(true);
          }
        }
      }
      expect(descriptionOf(render({ status: "ready_for_review", summary: "Short." }))).toBe(
        "Short.",
      );
    });

    it("names the acceptor of an accepted card in its status, by name and never as a mention", () => {
      const statusOf = (card: ReturnType<typeof renderSlackResultCard>) =>
        card.entity.entity_payload.fields?.status;
      const mapped = render(
        view({ status: "accepted", acceptedBy: { slackUserId: "U0ACCEPT1", name: "joe" } }),
      );
      expect(statusOf(mapped)).toEqual({ value: "Accepted by joe", tag_color: "green" });
      const named = render(
        view({
          status: "accepted",
          acceptedBy: { slackUserId: null, name: `  a<b>\n${"x".repeat(200)}` },
        }),
      );
      const value = (statusOf(named) as { value: string }).value;
      expect(value.startsWith("Accepted by a<b> xxx")).toBe(true);
      expect(value.length).toBe("Accepted by ".length + 80);
      expect(statusOf(render(view({ status: "accepted", acceptedBy: null })))).toMatchObject({
        value: "Accepted",
      });
      expect(
        statusOf(render(view({ acceptedBy: { slackUserId: "U0ACCEPT1", name: "joe" } }))),
      ).toMatchObject({ value: RESULT_CARD_STATUS_LABELS.ready_for_review });
    });

    it("offers only Reject before review and nothing after a decision", () => {
      for (const status of [
        "submitted",
        "validating",
        "validation_unavailable",
        "validation_failed",
      ] as const) {
        const { entity } = render(view({ status, hasDocumentProposals: true }));
        expect(entity.entity_payload.actions?.primary_actions?.map((a) => a.action_id)).toEqual([
          slackCapabilityActionId("result.request_changes_open"),
        ]);
      }
      for (const status of [
        "changes_requested",
        "document_application_pending",
        "accepted",
        "cancelled",
      ] as const) {
        expect(render(view({ status })).entity.entity_payload.actions).toBeUndefined();
      }
    });
  });

  describe("document line change counts", () => {
    it("counts every line as added for a created document", () => {
      expect(countDocumentLineChanges(null, "a\nb\nc")).toEqual({ added: 3, removed: 0 });
    });

    it("sums added and removed lines against the base", () => {
      expect(countDocumentLineChanges("a\nb\nc", "a\nB\nc\nd")).toEqual({ added: 2, removed: 1 });
      expect(countDocumentLineChanges("a\nb", "a\nb")).toEqual({ added: 0, removed: 0 });
    });

    it("does not count an appended line as an edit of the last line", () => {
      expect(countDocumentLineChanges("a\nb", "a\nb\nc")).toEqual({ added: 1, removed: 0 });
    });
  });

  describe("Result card action tokens", () => {
    const target = {
      cardId: "01CARD",
      attemptId: "01ATTEMPT",
      refId: "01REF",
      action: "link" as const,
    };

    it("round-trips a signed value", () => {
      const value = signResultCardAction(target);
      expect(value.startsWith(RESULT_CARD_TOKEN_PREFIX)).toBe(true);
      expect(value.length).toBeLessThanOrEqual(2000);
      expect(verifyResultCardAction(value)).toEqual(target);
    });

    it("refuses a retired decision value, even one signed with the current secret", () => {
      const historical = (action: string) => {
        const mac = createHmac("sha256", serverEnv().BETTER_AUTH_SECRET)
          .update(`${RESULT_CARD_TOKEN_PREFIX}01CARD:01ATTEMPT:01REF:${action}`)
          .digest("base64url");
        return `${RESULT_CARD_TOKEN_PREFIX}01CARD.01ATTEMPT.01REF.${action}.${mac}`;
      };
      // The hand-built value matches what the signer writes.
      expect(historical("link")).toBe(signResultCardAction(target));
      for (const action of ["accept", "publish", "approve", "reject"])
        expect(verifyResultCardAction(historical(action))).toBeNull();
    });

    it("refuses a tampered value", () => {
      const value = signResultCardAction(target);
      expect(verifyResultCardAction(value.replace(".link.", ".accept."))).toBeNull();
      expect(verifyResultCardAction(value.replace("01ATTEMPT", "01OTHER"))).toBeNull();
      const flipped = value.endsWith("A") ? "B" : "A";
      expect(verifyResultCardAction(`${value.slice(0, -1)}${flipped}`)).toBeNull();
      expect(verifyResultCardAction(value.slice(0, -2))).toBeNull();
      expect(verifyResultCardAction(value.slice(RESULT_CARD_TOKEN_PREFIX.length))).toBeNull();
      expect(verifyResultCardAction(`${value}x`.repeat(200))).toBeNull();
    });
  });
});

describe("result card view", () => {
  describe("Slack Result revision document counts", () => {
    let cleanup: (() => Promise<void>) | undefined;
    const originalOrigin = process.env.UNC_PUBLIC_URL;
    afterEach(async () => {
      await cleanup?.();
      if (originalOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
      else process.env.UNC_PUBLIC_URL = originalOrigin;
    });
    async function setup() {
      process.env.UNC_PUBLIC_URL = "https://unc.example";
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const f = await revisionResultFixture(db);
      const slack = await seedSlackIntegration(db, f.task);
      await bindTaskToSlackConversation(db, f.task, slack.binding);
      await seedSlackTaskChannel(db, f.task, { channel: "C_BASE_COUNTS", ts: "1700000000.000001" });
      await db.insert(taskChannels).values({
        taskId: f.task.taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: "slack:base-counts",
        coordinates: {
          installationId: slack.integration.id,
          channel: "C_BASE_COUNTS",
          thread_ts: "1700000000.000001",
        },
        accessRevision: slack.integration.accessRevision,
        bindingRevision: slack.binding.bindingRevision,
      });
      const submitted = await submitRevisionResult(db, f);
      const [card] = await db
        .select()
        .from(slackResultCardProjections)
        .where(eq(slackResultCardProjections.attemptId, submitted.attemptId));
      if (!card) throw new Error("Result card was not armed");
      return { db, f, submitted, card };
    }

    it("counts against the non-adjacent frozen base and keeps submitted content after a live edit", async () => {
      const { db, f, card, submitted } = await setup();
      expect(countDocumentLineChanges(f.second.body, f.current.body)).toEqual({
        added: 2,
        removed: 2,
      });
      const view = await loadResultCardView(db, card.id);
      expect(view?.documents).toEqual([
        {
          documentId: f.first.id,
          title: f.current.title,
          change: "updated",
          added: 2,
          removed: 1,
          publishStatus: null,
          publishFailureReason: null,
        },
      ]);
      const [state] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, f.task.taskId));
      if (!state) throw new Error("Task state missing");
      await acceptResultAttempt(db, {
        taskId: f.task.taskId,
        resultId: submitted.resultId,
        attemptId: card.attemptId,
        actor: { kind: "user", id: f.task.userId },
        decision: "accept",
        commandId: "accept-frozen-counts",
        expectedRevision: state.lifecycleVersion,
        expectedCycle: state.cycle,
      });
      await saveDocumentAsHuman(db, f.actor, {
        documentId: f.first.id,
        version: f.current.version,
        title: "Later live title",
        kind: "general",
        body: "Entirely different live content",
        rationale: "Move live content beyond the frozen Result.",
      });
      expect((await loadResultCardView(db, card.id))?.documents).toEqual(view?.documents);
    });

    it("counts a null-base item from empty even when its submitted revision is later than v1", async () => {
      const { db, f, card, submitted } = await setup();
      await db.delete(resultItems).where(eq(resultItems.attemptId, submitted.attemptId));
      const created = await createDocumentAsHuman(db, f.actor, {
        placement: "task",
        taskId: f.task.taskId,
        title: "Created output",
        kind: "general",
        body: "Draft",
        rationale: "Create task output.",
      });
      const updated = await saveDocumentAsHuman(db, f.actor, {
        documentId: created.id,
        version: created.version,
        title: created.title,
        kind: "general",
        body: "One\nTwo\nThree",
        rationale: "Finish task output.",
      });
      await insertRevisionResultItem(db, {
        projectId: f.task.projectId,
        attemptId: submitted.attemptId,
        documentId: created.id,
        revisionId: updated.revision.id,
      });
      expect((await loadResultCardView(db, card.id))?.documents).toEqual([
        {
          documentId: created.id,
          title: updated.title,
          change: "created",
          added: 3,
          removed: 0,
          publishStatus: null,
          publishFailureReason: null,
        },
      ]);
    });

    it("refuses to count a base belonging to another document", async () => {
      const { db, f, card, submitted } = await setup();
      const unrelated = await createDocumentAsHuman(db, f.actor, {
        placement: "library",
        title: "Unrelated",
        kind: "general",
        body: "Secret unrelated text",
        rationale: "Create unrelated base.",
      });
      await db
        .update(resultItems)
        .set({ baseDocumentRevisionId: unrelated.revision.id })
        .where(eq(resultItems.attemptId, submitted.attemptId));
      expect((await loadResultCardView(db, card.id))?.documents).toEqual([]);
    });
  });
});

describe("result card details", () => {
  const originalOrigin = process.env.UNC_PUBLIC_URL;
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
    if (originalOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
    else process.env.UNC_PUBLIC_URL = originalOrigin;
  });

  async function setup(options: { presentDetailsWarnings?: string[] } = {}) {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const fixture = await seedSlackReviewFixture(db);
    const fake = createFakeSlackClient({ trackPostedMessages: true, ...options });
    setSlackRoutingClientFactory(() => fake);
    for (let i = 0; i < 3; i += 1) await runCoreResultCardPass(db);
    const [posted] = await db
      .select()
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.id, fixture.card.id));
    fixture.card.messageTs = posted?.messageTs ?? null;
    const open = (user: string, integration: AccountIntegrationRow = fixture.slack.integration) => {
      const event = detailsEvent(fixture, user).event;
      if (!event || !isJsonObject(event)) throw new Error("details event missing");
      return dispatchSlackEntityDetails(db, integration, event, () => fake);
    };
    const presented = (): JsonObject[] =>
      fake.callsTo("entity.presentDetails").map((call) => {
        if (!isJsonObject(call.args)) throw new Error("presentDetails args missing");
        return call.args;
      });
    const capabilityCount = async () =>
      (await db.select({ id: slackReviewCapabilities.id }).from(slackReviewCapabilities)).length;
    return { db, fixture, open, presented, capabilityCount };
  }

  function detailsEvent(fixture: SlackReviewFixture, user: string): JsonObject {
    return {
      type: "event_callback",
      event_id: `Ev-${user}`,
      event: {
        type: "entity_details_requested",
        user,
        trigger_id: "1234.5678.details",
        external_ref: { id: fixture.card.id, type: RESULT_CARD_EXTERNAL_REF_TYPE },
        entity_url: `${REVIEW_PUBLIC_ORIGIN}/task`,
        channel: "C_REVIEW",
        message_ts: fixture.card.messageTs,
        thread_ts: "1700000000.000001",
      },
    };
  }

  describe("Slack Result card details panel", () => {
    it("presents the card with the minted embed URL to a linked member", async () => {
      const { fixture, open, presented, capabilityCount } = await setup();
      await open(REVIEWER_SLACK_USER);

      const [call] = presented();
      const metadata = obj(call?.metadata);
      if (!call || !metadata) throw new Error("metadata missing");
      expect(call.trigger_id).toBe("1234.5678.details");
      expect(metadata.external_ref).toEqual({
        id: fixture.card.id,
        type: RESULT_CARD_EXTERNAL_REF_TYPE,
      });
      const attributes = obj(obj(metadata.entity_payload)?.attributes);
      const preview = obj(attributes?.full_size_preview);
      if (!preview) throw new Error("full_size_preview missing");
      expect(preview.is_supported).toBe(true);
      expect(preview.mime_type).toBe("application/vnd.slack-embed");
      expect(preview.preview_url).toEqual(
        expect.stringMatching(
          new RegExp(`^${REVIEW_PUBLIC_ORIGIN}/embed/slack/result/[A-Za-z0-9_-]{43}$`),
        ),
      );
      expect(call.error).toBeUndefined();
      expect(await capabilityCount()).toBe(1);
    });

    it("logs codes beside Slack's bounded raw details warnings on both answers", async () => {
      const raw = "[WARN] App does not support rich preview type slack#/entities/task";
      const long = `[WARN] ${"y".repeat(600)}`;
      const many = Array.from({ length: 12 }, (_, index) => `[WARN] extra ${String(index)}`);
      const { fixture, open } = await setup({
        presentDetailsWarnings: [raw, "other", raw, long, ...many],
      });
      const warn = vi.spyOn(console, "warn");
      await open(REVIEWER_SLACK_USER);
      await open("UOUTSIDER");
      const logged = warn.mock.calls.filter(
        ([label]) => label === "[slack-work-object] write warnings",
      );
      // Deduped, at most 10, each cut to 500 characters.
      const rawWarnings = [raw, "other", long.slice(0, 500), ...many.slice(0, 7)];
      expect(logged).toEqual([
        [
          "[slack-work-object] write warnings",
          {
            surface: "details_panel",
            method: "entity.presentDetails",
            projectionId: fixture.card.id,
            warnings: ["provider_warning", "rich_preview_type_unsupported"],
            rawWarnings,
          },
        ],
        [
          "[slack-work-object] write warnings",
          {
            surface: "details_panel",
            method: "entity.presentDetails",
            warnings: ["provider_warning", "rich_preview_type_unsupported"],
            rawWarnings,
          },
        ],
      ]);
      warn.mockRestore();
    });

    it("gives an unlinked user the signed identity-only bridge control and mints nothing", async () => {
      const { fixture, open, presented, capabilityCount } = await setup();
      await open("UOUTSIDER");
      const [call] = presented();
      expect(call?.metadata).toBeUndefined();
      const error = obj(call?.error);
      expect(error).toMatchObject({ status: "custom", custom_title: "Link your Slack account" });
      const action = Array.isArray(error?.actions) ? obj(error.actions[0]) : null;
      if (!action || typeof action.value !== "string")
        throw new Error("identity link action missing");
      expect(action.action_id).toBe("result_card_link");
      expect(verifyResultCardAction(action.value)).toEqual({
        cardId: fixture.card.id,
        attemptId: fixture.card.attemptId,
        refId: fixture.card.channelId,
        action: "link",
      });
      expect(await capabilityCount()).toBe(0);
    });

    it("drops the link action when self-serve linking is off", async () => {
      const { fixture, open, presented, capabilityCount } = await setup();
      await open("UOUTSIDER", { ...fixture.slack.integration, selfServeClaimEnabled: false });

      const [call] = presented();
      const error = call?.error;
      if (!error || !isJsonObject(error)) throw new Error("link prompt missing");
      expect(error.status).toBe("custom");
      expect(error.custom_message).toEqual(expect.stringContaining("Ask an unc admin"));
      expect(error.actions).toBeUndefined();
      expect(await capabilityCount()).toBe(0);
    });

    it("answers not_found for a malformed or retired Result card identifier", async () => {
      const { fixture, open, presented, capabilityCount } = await setup();
      fixture.card.id = "01LEGACYRESULTCARD";
      await open(REVIEWER_SLACK_USER);
      expect(presented()).toEqual([
        { trigger_id: "1234.5678.details", error: { status: "not_found" } },
      ]);
      expect(await capabilityCount()).toBe(0);
    });

    it("answers not_found for a card whose deletion is requested", async () => {
      const { db, fixture, open, presented, capabilityCount } = await setup();
      await db
        .update(slackResultCardProjections)
        .set({ desiredDeleted: true })
        .where(eq(slackResultCardProjections.id, fixture.card.id));
      await open(REVIEWER_SLACK_USER);

      expect(presented()).toEqual([
        { trigger_id: "1234.5678.details", error: { status: "not_found" } },
      ]);
      expect(await capabilityCount()).toBe(0);
    });
  });
});

describe("Slack write warning codes", () => {
  it("normalizes Slack's warning text to stable, sorted, deduped codes", () => {
    expect(
      slackWriteWarningCodes([
        "[WARN] App does not support rich preview type slack#/entities/item",
      ]),
    ).toEqual(["rich_preview_type_unsupported"]);
    expect(slackWriteWarningCodes(["missing_charset", "superfluous_charset"])).toEqual([
      "provider_warning",
    ]);
    expect(slackWriteWarningCodes([])).toEqual([]);
    expect(slackWriteWarningCodes(undefined)).toEqual([]);
  });
});
