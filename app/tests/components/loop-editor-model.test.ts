import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LoopRuntimePicker } from "@/components/settings/loop-editor-controls";
import { loopRuntimeRoutingHelp } from "@/components/settings/loop-editor-model";
import { parseMatchJson, sampleSchemaErrors } from "@/lib/loop-match-sample";
import { insertPlaceholder } from "@/lib/milkdown-placeholder";
import { EditorState, TextSelection } from "@milkdown/kit/prose/state";
import { headlessMilkdown } from "../helpers/milkdown-headless";
import { placeholderPlugins } from "@/lib/milkdown-placeholder";
import type { JsonObject } from "@/lib/json-value";
import {
  EVENT_ENVELOPE_SCHEMA,
  eventEnvelopeSchemaForType,
} from "@/server/integrations/routing/template-language/schema";
import { describe, expect, it, vi } from "vitest";
import type { PayloadSchema } from "@/server/db/json-types";
import { createLoopInput } from "@/server/trpc/routers/loop-input";
import {
  DEFAULT_REPLY,
  DEFAULT_SCHEDULE_REPLY,
  commonOwnerResolvers,
  conditionOpsForType,
  connectionOptionKey,
  connectionOptionValue,
  clearFilterField,
  loopConnectionOptions,
  loopEventAvailability,
  filterFieldValue,
  newLoopEditorState,
  scheduleDraft,
  scheduleOverlapError,
  MAX_REPEATS_ERROR,
  loopDraftKey,
  withScheduleOverlap,
  parseAdvancedFilter,
  selectLoopProvider,
  selectedCatalogTypes,
  loopDefinitionFromState,
  loopSaveWorkflowsError,
  loopRequiredFieldErrors,
  templatePayloadSchema,
  templateEventSchema,
  loopRuntime,
  loopStateFromPublic,
  withFilterField,
  withLoopEventTypes,
  type CatalogType,
  type CreateDefinition,
  type FollowUpDefinition,
  type PublicLoop,
  type LoopEditorState,
  type TriggerCatalog,
} from "@/components/settings/loop-editor-model";

const payload: PayloadSchema = {
  type: "object",
  properties: { taskId: { type: "string" }, message: { type: "string" } },
};
function fixtureType(type: string): CatalogType {
  return {
    type,
    label: type,
    eventClass: "fresh",
    machineAuthenticated: false,
    carriesCommand: false,
    previewLimitations: null,
    authorityKind: "e2e_loop_fixture",
    hasConnections: true,
    requiresSamplePayload: false,
    catalogPayloadSchema: payload,
    eventEnvelopeSchema: EVENT_ENVELOPE_SCHEMA,
    testMatchSample: null,
    followUpSupported: true,
    ownerResolvers: [{ key: "payload_task", label: "Task in payload" }],
    followUpPayloadSchema: payload,
    hasTriggerChannel: true,
    supportsWorkOnTriggerHead: false,
    supportsRoutingKey: true,
    filterFields: [{ key: "subject.channel", label: "Channel", kind: "text", routingKey: true }],
  };
}
const catalog: TriggerCatalog = {
  providers: [
    {
      id: "webhook",
      label: "Webhook",
      eventLabels: {},
      types: [
        {
          ...fixtureType("request"),
          authorityKind: "webhook_subscription",
          hasConnections: false,
          requiresSamplePayload: true,
          catalogPayloadSchema: null,
          followUpSupported: false,
          ownerResolvers: [],
          followUpPayloadSchema: null,
          hasTriggerChannel: false,
          filterFields: null,
          supportsRoutingKey: false,
        },
      ],
    },
    {
      id: "e2e_loop_fixture",
      label: "Fixture",
      eventLabels: {},
      types: [fixtureType("request"), fixtureType("reply")],
    },
  ],
};
function draft(
  action: LoopEditorState["action"] = "create",
  provider = "e2e_loop_fixture",
): LoopEditorState {
  const choice = catalog.providers.find((p) => p.id === provider);
  if (!choice) throw new Error("Fixture provider missing");
  return {
    ...selectLoopProvider(newLoopEditorState(action, "user"), choice),
    name: "My loop",
    title: "Alert {payload.message}",
    workflowId: "workflow",
    runtimeId: "runtime",
    authorityConfig: { id: "fixture-key" },
  };
}
function publicFixture(
  definition: CreateDefinition | FollowUpDefinition,
): Pick<PublicLoop, "action" | "name" | "subscription" | "revision"> {
  const trigger = {
    provider: definition.trigger.provider,
    connectionKey: "fixture",
    eventTypes: definition.trigger.eventTypes,
    ...(definition.trigger.subtype ? { subtype: definition.trigger.subtype } : {}),
    filter: definition.trigger.filter,
    ...(definition.trigger.routingKey ? { routingKey: definition.trigger.routingKey } : {}),
    conditions: definition.trigger.conditions,
    payloadSchemas: Object.fromEntries(
      definition.trigger.eventTypes.map((type) => [type, payload]),
    ),
  };
  const config =
    definition.action === "create"
      ? { ...definition.config, action: definition.action, trigger }
      : { ...definition.config, action: definition.action, trigger };
  return {
    action: definition.action,
    name: definition.name,
    subscription: {
      id: "subscription",
      provider: definition.trigger.provider,
      eventTypes: definition.trigger.eventTypes,
      subtype: definition.trigger.subtype ?? null,
      filter: definition.trigger.filter,
      routingKey: definition.trigger.routingKey ?? null,
      conditions: definition.trigger.conditions,
      payloadSchemas: trigger.payloadSchemas,
      eventEnvelopeSchemas: {},
      samplePayload: definition.trigger.samplePayload ?? null,
      enabled: true,
      connectionKey: "fixture",
      authorityMetadata: null,
      authorityConfig: definition.trigger.authorityConfig,
    },
    revision: {
      id: "revision",
      loopId: "loop",
      projectId: definition.projectId,
      revisionNumber: 1,
      action: definition.action,
      workflowId: definition.action === "create" ? definition.workflowId : null,

      runtimeId: definition.action === "create" ? (definition.runtimeId ?? null) : null,
      runAsUserId: definition.runAsUserId ?? null,
      workflowKind: definition.action === "create" ? "regular" : null,
      runtimeRouting: definition.action === "create" ? definition.runtimeRouting : "runtime",
      labelId: definition.action === "create" ? (definition.labelId ?? null) : null,
      config,
      createdBy: "user",
      createdAt: new Date("2026-01-01"),
    },
  };
}

describe("loop editor serialization", () => {
  it("passes non-webhook authorityConfig verbatim and maps nested descriptors without dropping other filters", () => {
    let state = draft();
    state.authorityConfig = { id: "fixture-key", scope: { project: "p" } };
    state.filterJson = JSON.stringify({ actor: { machine: true }, subject: { other: "keep" } });
    const field = fixtureType("request").filterFields?.[0];
    if (!field) throw new Error("Missing descriptor");
    state = withFilterField(state, field, "alerts");
    const input = loopDefinitionFromState("project", state, catalog);
    expect(input.trigger.authorityConfig).toBe(state.authorityConfig);
    expect(input.trigger.filter).toEqual({
      actor: { machine: true },
      subject: { other: "keep", channel: "alerts" },
    });
    expect(input.trigger.routingKey).toBe("alerts");
    expect(filterFieldValue(input.trigger.filter, "subject.channel")).toBe("alerts");
  });
  it("clears optional filters and prunes empty parent objects", () => {
    const field = fixtureType("request").filterFields?.[0];
    if (!field) throw new Error("Missing descriptor");
    let state = withFilterField(draft(), field, "incoming");
    state = withFilterField(state, field, "");
    const definition = loopDefinitionFromState("project", state, catalog);
    expect(definition.trigger.filter).toEqual({});
    expect(definition.trigger.routingKey).toBeUndefined();
    state.filterJson = JSON.stringify({
      subject: { channel: "incoming", other: "keep" },
      actor: { machine: false },
    });
    state = clearFilterField(state, "subject.channel");
    expect(JSON.parse(state.filterJson)).toEqual({
      subject: { other: "keep" },
      actor: { machine: false },
    });
    state = clearFilterField(state, "subject.other");
    expect(JSON.parse(state.filterJson)).toEqual({ actor: { machine: false } });
    state = clearFilterField(state, "actor.machine");
    expect(JSON.parse(state.filterJson)).toEqual({});
    expect(() => clearFilterField(state, "subject.__proto__")).toThrow("Invalid filter field path");
  });
  it("round-trips create execution options, overrides, channels, Result and origin policy", () => {
    const state = draft();
    state.runtimeRouting = "initiator";
    state.labelId = "label";
    state.baseBranch = " main ";
    state.coordinatorAgentOverride = { type: "claude", model: "opus" };
    state.workerAgentOverrides = { worker: { type: "codex", model: "gpt-5.4" } };
    state.requirePlanApproval = true;
    state.validationEffort = "medium";
    state.runDevServer = true;
    state.dedupeKey = "alert:{payload.taskId}";
    state.repeats = { enabled: true, message: "Again: {payload.message}", max: 5 };
    state.replies = { enabled: true, message: DEFAULT_REPLY };
    state.afterClose = { mode: "reopen", ttlDays: 8 };
    state.channels = [
      { triggerOrigin: true, result: false },
      {
        provider: "outgoing_webhook",
        kind: "http_webhook",
        destination: { destinationId: "destination" },
        result: true,
        triggerOrigin: false,
      },
    ];
    state.content = "Preserved extra instructions";
    const input = loopDefinitionFromState("project", state, catalog);
    expect(input.action).toBe("create");
    if (input.action !== "create") throw new Error("Expected create");
    expect(input.config.baseBranch).toBe("main");
    expect(input.config.followups.repeats.max).toBe(5);
    const restored = loopStateFromPublic(publicFixture(input));
    expect(restored.repeats.max).toBe(5);
    expect(loopDefinitionFromState("project", restored, catalog)).toEqual(input);
    expect(createLoopInput.parse(input)).toEqual(input);
  });
  it("defaults Repeats max to 3, round-trips unlimited and refuses non-positive or fractional maxima", () => {
    const state = draft();
    expect(state.repeats.max).toBe(3);
    state.dedupeKey = "alert:{payload.taskId}";
    state.repeats = { enabled: true, message: "Again", max: null };
    const input = loopDefinitionFromState("project", state, catalog);
    if (input.action !== "create") throw new Error("Expected create");
    expect(input.config.followups.repeats.max).toBeNull();
    expect(createLoopInput.parse(input)).toEqual(input);
    expect(loopStateFromPublic(publicFixture(input)).repeats.max).toBeNull();
    for (const max of [0, -1, 1.5, Number.NaN, 2147483648])
      expect(() =>
        loopDefinitionFromState(
          "project",
          { ...state, repeats: { ...state.repeats, max } },
          catalog,
        ),
      ).toThrow(MAX_REPEATS_ERROR);
    // A hidden invalid max on disabled Repeats falls back to the default.
    const disabled = loopDefinitionFromState(
      "project",
      { ...state, repeats: { enabled: false, message: "Again", max: 2147483648 } },
      catalog,
    );
    if (disabled.action !== "create") throw new Error("Expected create");
    expect(disabled.config.followups.repeats).toMatchObject({ enabled: false, max: 3 });
    // Incomplete text (NaN) is an unsaved edit over unlimited (null).
    expect(loopDraftKey({ ...state, repeats: { ...state.repeats, max: Number.NaN } })).not.toBe(
      loopDraftKey(state),
    );
  });
  it.each(["hmac_sha256", "static_header"] as const)(
    "round-trips webhook %s authentication and sample JSON",
    (mode) => {
      const state = draft("create", "webhook");
      state.authMode = mode;
      state.authHeaderName = mode === "hmac_sha256" ? "x-signature" : "authorization";
      state.timestampHeaderName = "x-timestamp";
      state.occurrenceKind = "template";
      state.occurrenceValue = "{payload.id}";
      state.sampleJson = '{"id":"occurrence","message":"alert"}';
      const input = loopDefinitionFromState("project", state, catalog);
      expect(input.trigger.authorityConfig).toEqual({
        authMode: mode,
        authHeaderName: state.authHeaderName,
        ...(mode === "hmac_sha256" ? { timestampHeaderName: "x-timestamp" } : {}),
        occurrenceIdSource: { kind: "template", value: "{payload.id}" },
      });
      expect(
        loopDefinitionFromState("project", loopStateFromPublic(publicFixture(input)), catalog),
      ).toEqual(input);
    },
  );
  it("serializes the follow-up message, channel replies, resolver, attach and after-close without create fields", () => {
    const state = draft("follow_up");
    state.eventTypes = ["reply"];
    state.messages = {
      reply: "Reply: {payload.message}",
      stale: "not accepted",
    };
    state.channelReplies = "";
    state.attachAsChannel = true;
    state.afterClose = { mode: "stop", ttlDays: 0 };
    const input = loopDefinitionFromState("project", state, catalog);
    expect(input.action).toBe("follow_up");
    if (input.action !== "follow_up") throw new Error("Expected follow-up");
    expect(input.config).toEqual({
      ownerResolver: "payload_task",
      messages: { reply: "Reply: {payload.message}" },
      channelReplies: "",
      attachAsChannel: true,
      afterClose: { mode: "stop", ttlDays: 0 },
    });
    expect(input).not.toHaveProperty("workflowId");
    expect(input.config).not.toHaveProperty("message");
    expect(
      loopDefinitionFromState("project", loopStateFromPublic(publicFixture(input)), catalog),
    ).toEqual(input);
    expect(createLoopInput.parse(input)).toEqual(input);
  });
  it("pre-fills reply text and keeps the message keyed only by the chosen type", () => {
    let state = draft("follow_up");
    expect(state.channelReplies).toBe(DEFAULT_REPLY);
    state = withLoopEventTypes(state, ["reply"], catalog);
    expect(state.messages).toEqual({ reply: DEFAULT_REPLY });
    state.messages.reply = "Edited reply";
    state = withLoopEventTypes(state, ["request"], catalog);
    expect(state.messages).toEqual({ request: DEFAULT_REPLY });
  });
  it("validates advanced JSON and preserves arbitrary provider filters", () => {
    const state = draft();
    state.filterJson = '{"actor":{"machine":false},"custom":["a","b"]}';
    expect(loopDefinitionFromState("project", state, catalog).trigger.filter).toEqual({
      actor: { machine: false },
      custom: ["a", "b"],
    });
    expect(() => parseAdvancedFilter("{bad")).toThrow("Advanced filter must be valid JSON");
    state.filterJson = "no";
    expect(() => loopDefinitionFromState("project", state, catalog)).toThrow("Advanced filter");
  });
  it("preserves typed condition values across a load/save round trip", () => {
    const state = draft();
    state.conditions = [
      { id: "eq", path: "payload.taskId", op: "eq", value: '"123"' },
      { id: "in", path: "payload.message", op: "in", value: "production, staging" },
    ];
    const input = loopDefinitionFromState("project", state, catalog);
    input.trigger.conditions = [
      { path: "payload.taskId", op: "eq", value: "123" },
      { path: "payload.message", op: "in", value: [1, "2", true] },
    ];
    expect(
      loopDefinitionFromState("project", loopStateFromPublic(publicFixture(input)), catalog).trigger
        .conditions,
    ).toEqual(input.trigger.conditions);
  });
  it.each([
    {
      path: "payload.code",
      sample: { code: 500 },
      value: "500, 502",
      expected: [500, 502],
      edited: "503, 504",
      after: [503, 504],
    },
    {
      path: "payload.active",
      sample: { active: true },
      value: "true, false",
      expected: [true, false],
      edited: "false",
      after: [false],
    },
    {
      path: "event.actor.isBot",
      sample: {},
      value: "true, false",
      expected: [true, false],
      edited: "false",
      after: [false],
    },
    {
      path: "payload.code",
      sample: { code: "500" },
      value: "500, 502",
      expected: ["500", "502"],
      edited: "503",
      after: ["503"],
    },
  ])(
    "serializes and edits scalar in lists for $path / $value",
    ({ path, sample, value, expected, edited, after }) => {
      const state = draft("create", "webhook");
      state.sampleJson = JSON.stringify(sample);
      state.conditions = [{ id: "in", path, op: "in", value }];
      const definition = loopDefinitionFromState("project", state, catalog);
      expect(definition.trigger.conditions[0]?.value).toEqual(expected);
      const loaded = loopStateFromPublic(publicFixture(definition));
      expect(loopDefinitionFromState("project", loaded, catalog)).toEqual(definition);
      const row = loaded.conditions[0];
      if (!row) throw new Error("Missing condition");
      row.value = edited;
      expect(
        loopDefinitionFromState("project", loaded, catalog).trigger.conditions[0]?.value,
      ).toEqual(after);
      row.value = "not-valid";
      if (typeof expected[0] !== "string")
        expect(() => loopDefinitionFromState("project", loaded, catalog)).toThrow(
          "each in value must be",
        );
    },
  );
  it("disables repeats without dedupe and code-only settings for Other, keeping its validation", () => {
    const state = draft();
    state.repeats.enabled = true;
    state.product = "other";
    state.requirePlanApproval = true;
    state.validationEffort = "full";
    state.runDevServer = true;
    const input = loopDefinitionFromState("project", state, catalog);
    if (input.action !== "create") throw new Error("Expected create");
    expect(input.config.followups.repeats.enabled).toBe(false);
    expect(input.config.requirePlanApproval).toBe(false);
    expect(input.config.validationEffort).toBe("full");
    expect(input.config.runDevServer).toBe(false);
  });
  it("waits for workflows before saving a create loop but never a follow-up loop", () => {
    expect(loopSaveWorkflowsError({ action: "create" }, false)).toBe("Workflows are still loading");
    expect(loopSaveWorkflowsError({ action: "create" }, true)).toBeNull();
    expect(loopSaveWorkflowsError({ action: "follow_up" }, false)).toBeNull();
  });
  it.each(["code", "other"] as const)(
    "keeps plan approval on a collab-workflow %s loop",
    (product) => {
      const state = draft();
      state.product = product;
      state.requirePlanApproval = true;
      const approval = (collabWorkflow: boolean) => {
        const input = loopDefinitionFromState("project", state, catalog, { collabWorkflow });
        if (input.action !== "create") throw new Error("Expected create");
        return input.config.requirePlanApproval;
      };
      expect(approval(true)).toBe(true);
      expect(approval(false)).toBe(product === "code");
      state.requirePlanApproval = false;
      expect(approval(true)).toBe(false);
    },
  );
  it("refuses missing sample, missing connection, invalid branch and unsupported resolver", () => {
    expect(() => loopDefinitionFromState("project", draft("create", "webhook"), catalog)).toThrow(
      "Sample payload is required",
    );
    const missing = draft();
    missing.authorityConfig = {};
    expect(() => loopDefinitionFromState("project", missing, catalog)).toThrow(
      "Choose a connection",
    );
    const branch = draft();
    branch.baseBranch = "main..bad";
    expect(() => loopDefinitionFromState("project", branch, catalog)).toThrow(
      "Invalid base branch",
    );
    const follow = draft("follow_up");
    follow.ownerResolver = "arbitrary";
    expect(() => loopDefinitionFromState("project", follow, catalog)).toThrow(
      "supported owning-task resolver",
    );
  });
  it("matches connections by deep config rather than key order", () => {
    expect(
      connectionOptionKey({ nested: { b: 2, a: 1 }, id: "key" }, [
        {
          key: "option",
          label: "Key",
          provider: "fixture",
          eventAvailability: {},
          authorityConfig: { id: "key", nested: { a: 1, b: 2 } },
        },
      ]),
    ).toBe("option");
  });
  it("offers only common owner resolvers", () => {
    const first = fixtureType("request");
    const second = { ...fixtureType("reply"), ownerResolvers: [] };
    expect(commonOwnerResolvers([first, second])).toEqual([]);
  });
  it("infers sample payload suggestions and unions selected static and saved schemas", () => {
    const state = draft("create", "webhook");
    state.sampleJson = '{"a_b":[{"c_d":"text"}]}';
    expect(
      templatePayloadSchema(state, selectedCatalogTypes(state, catalog)).properties?.a_b?.items
        ?.properties?.c_d?.type,
    ).toBe("string");
    state.sampleJson = '{"retained":"sample"}';
    const types = [
      {
        ...fixtureType("request"),
        catalogPayloadSchema: {
          type: "object" as const,
          properties: { first: { type: "string" as const } },
        },
      },
      { ...fixtureType("reply"), catalogPayloadSchema: null },
    ];
    const combined = templatePayloadSchema(state, types, {
      reply: { type: "object", properties: { second: { type: "boolean" } } },
    });
    expect(Object.keys(combined.properties ?? {}).sort()).toEqual(["first", "second"]);
    expect(state.sampleJson).toBe('{"retained":"sample"}');
  });
});

it("round-trips a per-event base branch without new controls", () => {
  const definition = createLoopInput.parse({
    ...loopDefinitionFromState("project", draft(), catalog),
    config: { title: "Build", product: "code", baseBranch: "{payload.branch}" },
  });
  const republished = loopDefinitionFromState(
    "project",
    loopStateFromPublic(publicFixture(definition)),
    catalog,
  );
  if (republished.action !== "create") throw new Error("Expected create loop");
  expect(republished.config.baseBranch).toBe("{payload.branch}");
});

describe("provider connections", () => {
  const options = ["slack", "github_app", "mcp", "e2e_loop_fixture"].map((provider) => ({
    key: provider,
    label: provider,
    provider,
    eventAvailability: {},
    authorityConfig: { connectionId: provider },
  }));
  it("excludes connections for other providers from shared source controls", () => {
    expect(loopConnectionOptions("slack", options).map((option) => option.provider)).toEqual([
      "slack",
    ]);
    expect(
      loopConnectionOptions("e2e_loop_fixture", options).map((option) => option.provider),
    ).toEqual(["e2e_loop_fixture"]);
    expect(loopConnectionOptions("", options)).toEqual([]);
  });
  it("matches GitHub catalog ids through the installation provider alias", () => {
    expect(loopConnectionOptions("github", options).map((option) => option.provider)).toEqual([
      "github_app",
    ]);
    expect(loopConnectionOptions("github_app", options).map((option) => option.provider)).toEqual([
      "github_app",
    ]);
  });
});

describe("effective execution runtime", () => {
  const runtimes = [
    { id: "organization", kind: "shared" as const, socketConnected: true },
    { id: "personal-offline", kind: "dedicated" as const, socketConnected: false },
    { id: "personal-online", kind: "dedicated" as const, socketConnected: true },
  ];
  it("uses the selected runtime in fixed mode", () => {
    expect(loopRuntime({ runtimeId: "organization", runtimeRouting: "runtime" }, runtimes)).toBe(
      runtimes[0],
    );
  });
  it("does not substitute another runtime when the fixed choice is missing", () => {
    for (const runtimeId of ["", "missing"]) {
      expect(loopRuntime({ runtimeId, runtimeRouting: "runtime" }, runtimes)).toBeUndefined();
    }
  });
  it("prefers the viewer's connected Dedicated runtime for initiator model previews", () => {
    expect(loopRuntime({ runtimeId: "organization", runtimeRouting: "initiator" }, runtimes)).toBe(
      runtimes[2],
    );
  });
  it("uses the first Dedicated runtime when none is connected", () => {
    expect(loopRuntime({ runtimeId: "", runtimeRouting: "initiator" }, runtimes.slice(0, 2))).toBe(
      runtimes[1],
    );
  });
  it("never previews an organization runtime in initiator mode", () => {
    expect(
      loopRuntime({ runtimeId: "organization", runtimeRouting: "initiator" }, runtimes.slice(0, 1)),
    ).toBeUndefined();
  });
});

it("completes a numeric placeholder in a paragraph", async () => {
  const editor = await headlessMilkdown(placeholderPlugins);
  const doc = editor.parse("{");
  let state = EditorState.create({
    doc,
    schema: editor.schema,
    selection: TextSelection.create(doc, 2),
  });
  const view = {
    get state() {
      return state;
    },
    dispatch: (tr: Parameters<typeof state.apply>[0]) => {
      state = state.apply(tr);
    },
    focus: () => undefined,
  };
  expect(insertPlaceholder(view, "payload.number")).toBe(true);
  state.doc.check();
  expect(state.doc.childCount).toBe(1);
  expect(editor.serialize(state.doc).trimEnd()).toBe("{payload.number}");
});

it("defaults Schedule drafts to browser timezone and preserves saved Schedule authority configuration", () => {
  const provider = {
    id: "schedule",
    label: "Schedule",
    eventLabels: {},
    types: [
      {
        ...fixtureType("tick"),
        authorityKind: "schedule",
        hasConnections: false,
        followUpSupported: false,
        supportsRoutingKey: false,
        filterFields: null,
      },
    ],
  };
  const scheduleCatalog: TriggerCatalog = { providers: [provider] };
  const state = selectLoopProvider(draft(), provider);
  expect(state.repeats.message).toBe(DEFAULT_SCHEDULE_REPLY);
  const webhook = catalog.providers.find((entry) => entry.id === "webhook");
  if (!webhook) throw new Error("Missing webhook catalog fixture");
  expect(selectLoopProvider(state, webhook).repeats.message).toBe(DEFAULT_REPLY);
  for (const enabled of [true, false]) {
    const authored = {
      ...state,
      repeats: { enabled, message: "Authored report {event.text}", max: 3 },
    };
    expect(selectLoopProvider(authored, webhook).repeats).toEqual(authored.repeats);
    expect(selectLoopProvider({ ...authored, provider: "webhook" }, provider).repeats).toEqual(
      authored.repeats,
    );
  }
  expect(scheduleDraft(state)).toEqual({
    cron: "0 9 * * *",
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    overlapPolicy: "skip",
  });
  expect(
    loopDefinitionFromState("project", state, scheduleCatalog).trigger.authorityConfig,
  ).toEqual(state.authorityConfig);
  const authorityConfig = { cron: "0 9 * * 1", timezone: "UTC", overlapPolicy: "skip" };
  const definition = loopDefinitionFromState(
    "project",
    { ...state, authorityConfig },
    scheduleCatalog,
  );
  const restored = loopStateFromPublic(publicFixture(definition));
  expect(scheduleDraft(restored)).toEqual(authorityConfig);
  expect(
    loopDefinitionFromState("project", restored, scheduleCatalog).trigger.authorityConfig,
  ).toEqual(authorityConfig);
});

describe("selected event envelope schemas", () => {
  it("merges command suggestions and types newly authored conditions from the selected catalog", () => {
    const eventEnvelopeSchema = eventEnvelopeSchemaForType({
      commandSchema: {
        type: "object",
        properties: { addressed: { type: "boolean" } },
      },
    });
    const type = { ...fixtureType("request"), eventEnvelopeSchema };
    const selectedCatalog: TriggerCatalog = {
      providers: [{ id: "e2e_loop_fixture", label: "Fixture", eventLabels: {}, types: [type] }],
    };
    const state = draft();
    state.conditions = [
      { id: "addressed", path: "event.command.addressed", op: "in", value: "true, false" },
    ];
    expect(templateEventSchema([type]).properties?.command).toEqual(
      eventEnvelopeSchema.properties?.command,
    );
    expect(loopDefinitionFromState("project", state, selectedCatalog).trigger.conditions).toEqual([
      { path: "event.command.addressed", op: "in", value: [true, false] },
    ]);
  });
});

describe("condition paths and operators", () => {
  it("publishes a picked path as-is and unwraps a legacy braced path", () => {
    const state = draft();
    for (const path of ["{payload.message}", "payload.message"]) {
      state.conditions = [{ id: "picked", path, op: "eq", value: "bug" }];
      expect(loopDefinitionFromState("project", state, catalog).trigger.conditions).toEqual([
        { path: "payload.message", op: "eq", value: "bug" },
      ]);
    }
  });
  it("round-trips numeric task ids and string user/workflow conditions for follow-up only", () => {
    const state = draft("follow_up");
    state.eventTypes = ["reply"];
    state.messages = { reply: "Continue {task.ref}: {task.title}" };
    state.conditions = [
      { id: "ids", path: "task.id", op: "in", value: "42, 43" },
      { id: "user", path: "task.user", op: "eq", value: "user_alice" },
      { id: "workflow", path: "task.workflow", op: "eq", value: "123" },
    ];
    const input = loopDefinitionFromState("project", state, catalog);
    expect(input.trigger.conditions).toEqual([
      { path: "task.id", op: "in", value: [42, 43] },
      { path: "task.user", op: "eq", value: "user_alice" },
      { path: "task.workflow", op: "eq", value: "123" },
    ]);
    expect(
      loopDefinitionFromState("project", loopStateFromPublic(publicFixture(input)), catalog),
    ).toEqual(input);
    expect(() =>
      loopDefinitionFromState("project", { ...state, action: "create" }, catalog),
    ).toThrow();
  });
  it("offers operators by path type, list contains first", () => {
    expect(conditionOpsForType("array")).toEqual(["contains", "exists"]);
    expect(conditionOpsForType("boolean")).toEqual(["eq", "neq", "exists"]);
    expect(conditionOpsForType("number")).toEqual(["eq", "neq", "exists", "in"]);
    expect(conditionOpsForType("string")).toContain("matches");
    expect(conditionOpsForType("object")).toEqual(["exists"]);
    expect(conditionOpsForType(undefined)).toEqual(["exists"]);
  });
  it("keeps a numeric-looking value a string on a string path", () => {
    const state = draft();
    state.conditions = [{ id: "n", path: "payload.message", op: "eq", value: "123" }];
    expect(loopDefinitionFromState("project", state, catalog).trigger.conditions).toEqual([
      { path: "payload.message", op: "eq", value: "123" },
    ]);
  });
  it("refuses a state carrying more than one event", () => {
    const state = { ...draft(), eventTypes: ["request", "reply"] };
    expect(() => loopDefinitionFromState("project", state, catalog)).toThrow(
      "A loop fires on exactly one event",
    );
  });
});

describe("normalized sample feedback", () => {
  it("names the failing JSON input and missing, wrong and unknown command fields", () => {
    expect(() => parseMatchJson("{", "Payload")).toThrow("Payload: enter valid JSON");
    expect(() => parseMatchJson("{", "Command")).toThrow("Command: enter valid JSON");
    const schema: PayloadSchema = {
      type: "object",
      required: ["addressed", "roles"],
      properties: {
        addressed: { type: "boolean" },
        roles: { type: "array", items: { type: "string" } },
      },
    };
    expect(sampleSchemaErrors({ addressed: "yes", wrong: true }, schema)).toEqual([
      "event.command.roles: required",
      "event.command.addressed: expected boolean",
      "event.command.wrong: unknown field",
    ]);
    expect(sampleSchemaErrors({ addressed: true, roles: [] }, schema)).toEqual([]);
  });
});

it("enables Repeats when choosing follow-up overlap and refuses invalid combinations without repairing them", () => {
  const state = {
    ...draft(),
    provider: "schedule",
    authorityConfig: { cron: "0 9 * * *", timezone: "UTC", overlapPolicy: "skip" },
  };
  const follow = withScheduleOverlap(state, "follow_up");
  expect(follow.repeats.enabled).toBe(true);
  expect(follow.repeats.message).toBe(state.repeats.message);
  expect(scheduleOverlapError(follow)).toContain("dedupe key");
  const keyed = { ...follow, dedupeKey: "report" };
  expect(scheduleOverlapError(keyed)).toBeNull();
  for (const repeats of [
    { enabled: false, message: "run again", max: 3 },
    { enabled: true, message: "  ", max: 3 },
  ]) {
    const invalid = { ...keyed, repeats };
    expect(scheduleOverlapError(invalid)).toMatch(/Follow-up overlap requires Repeats/);
    expect(() => loopDefinitionFromState("project", invalid, catalog)).toThrow(
      /Follow-up overlap requires Repeats/,
    );
    expect(invalid.repeats).toEqual(repeats);
  }
  for (const policy of ["skip", "parallel"] as const) {
    expect(scheduleOverlapError(withScheduleOverlap(keyed, policy))).toContain(
      "refuse a dedupe key",
    );
    expect(scheduleOverlapError(withScheduleOverlap(state, policy))).toBeNull();
  }
});

it("uses catalog labels for hidden events and never falls back to raw type keys", async () => {
  const { loopEventTypeLabel } = await import("@/lib/loop-labels");
  expect(
    loopEventTypeLabel(
      { eventLabels: { "slack.thread_reply": "Thread reply" } },
      "slack.thread_reply",
    ),
  ).toBe("Thread reply");
  expect(loopEventTypeLabel(undefined, "slack.mention")).toBe("Unknown event");
});

describe("connection-scoped event availability", () => {
  const available = {
    state: "available" as const,
    reasonCode: null,
    message: null,
    checkedAt: null,
  };
  const unavailable = {
    state: "unavailable" as const,
    reasonCode: "permission_missing",
    message: "The selected connection cannot receive replies",
    checkedAt: "2026-10-23T20:00:00Z",
  };
  const unknown = {
    state: "unknown" as const,
    reasonCode: "runtime_offline",
    message: "Reconnect the runtime to check this event",
    checkedAt: null,
  };
  const options: Parameters<typeof loopEventAvailability>[2] = [
    {
      key: "first",
      provider: "fixture",
      label: "First",
      authorityConfig: { id: "first", nested: { a: 1, b: 2 } },
      eventAvailability: { request: available, reply: unavailable },
    },
    {
      key: "second",
      provider: "fixture",
      label: "Second",
      authorityConfig: { id: "second" },
      eventAvailability: { request: unknown, reply: available },
    },
  ];
  it("uses the selected connection and exact event diagnostic with structural config equality", () => {
    expect(
      loopEventAvailability(
        fixtureType("request"),
        { nested: { b: 2, a: 1 }, id: "first" },
        options,
      ),
    ).toEqual(available);
    expect(
      loopEventAvailability(fixtureType("reply"), { id: "first", nested: { a: 1, b: 2 } }, options),
    ).toEqual(unavailable);
    expect(loopEventAvailability(fixtureType("request"), { id: "second" }, options)).toEqual(
      unknown,
    );
    expect(loopEventAvailability(fixtureType("reply"), { id: "second" }, options)).toEqual(
      available,
    );
  });
  const unmatchedConfigs: JsonObject[] = [
    {},
    { id: "missing" },
    { id: "first", nested: { a: 1, b: 3 } },
  ];
  it.each(unmatchedConfigs)(
    "does not borrow diagnostics from another connection for %j",
    (config) => {
      expect(loopEventAvailability(fixtureType("request"), config, options)).toEqual({
        state: "unknown",
        reasonCode: "connection_unselected",
        message: "Choose a connection to check event availability",
        checkedAt: null,
      });
    },
  );
  it("reports absent per-event diagnostics and loading connections as explicit unknown", () => {
    expect(loopEventAvailability(fixtureType("unreported"), { id: "second" }, options)).toEqual({
      state: "unknown",
      reasonCode: "availability_unknown",
      message: "Event availability is not known",
      checkedAt: null,
    });
    expect(loopEventAvailability(fixtureType("reply"), { id: "second" }, [])).toMatchObject({
      state: "unknown",
      reasonCode: "connection_unselected",
    });
  });
  it("leaves event kinds without connection selection ungated", () => {
    expect(
      loopEventAvailability({ ...fixtureType("request"), hasConnections: false }, {}, []),
    ).toBeNull();
  });
  it("accepts exact routing provider choices and installation aliases without unrelated providers", () => {
    const choices = ["github", "github_app", "gitlab", "gitlab_bot", "slack", "mcp"].map(
      (provider) => ({
        provider,
        key: provider,
        label: provider,
        authorityConfig: { id: provider },
        eventAvailability: {},
      }),
    );
    expect(loopConnectionOptions("github", choices).map((option) => option.provider)).toEqual([
      "github",
      "github_app",
    ]);
    expect(loopConnectionOptions("gitlab", choices).map((option) => option.provider)).toEqual([
      "gitlab",
    ]);
    expect(loopConnectionOptions("slack", choices).map((option) => option.provider)).toEqual([
      "slack",
    ]);
  });
  it.each(["first", "second"])(
    "preserves a selected unavailable/unknown event while publishing unrelated edits on %s",
    (connection) => {
      const eventType = connection === "first" ? "reply" : "request";
      const state: LoopEditorState = {
        ...draft(),
        name: "Renamed while unavailable",
        authorityConfig:
          connection === "first" ? { id: "first", nested: { a: 1, b: 2 } } : { id: "second" },
        eventTypes: [eventType],
        messages: { [eventType]: "One" },
      };
      const before = structuredClone(state);
      expect(loopEventAvailability(fixtureType(eventType), state.authorityConfig, options)).toEqual(
        connection === "first" ? unavailable : unknown,
      );
      expect(loopDefinitionFromState("project", state, catalog).trigger.eventTypes).toEqual([
        eventType,
      ]);
      expect(state).toEqual(before);
      const removed = withLoopEventTypes(state, [], catalog);
      expect(removed.eventTypes).toEqual([]);
      expect(removed.authorityConfig).toEqual(state.authorityConfig);
    },
  );
});

describe("machine follow-up editor regressions", () => {
  const machineCatalog: TriggerCatalog = {
    providers: [
      {
        id: "e2e_loop_fixture",
        label: "Fixture",
        eventLabels: {},
        types: [{ ...fixtureType("request"), machineAuthenticated: true }, fixtureType("reply")],
      },
    ],
  };
  it("preserves the selected Run-as through a seeded load, name/message edit and save", () => {
    const state = { ...draft("follow_up"), runAsUserId: "eligible-principal" };
    const definition = loopDefinitionFromState("project", state, machineCatalog);
    expect(definition).toMatchObject({ action: "follow_up", runAsUserId: "eligible-principal" });
    const loaded = loopStateFromPublic(publicFixture(definition));
    expect(loaded.runAsUserId).toBe("eligible-principal");
    const saved = loopDefinitionFromState(
      "project",
      {
        ...loaded,
        name: "Edited machine follow-up",
        messages: { request: "Edited {payload.message}" },
      },
      machineCatalog,
    );
    expect(saved).toMatchObject({
      name: "Edited machine follow-up",
      runAsUserId: "eligible-principal",
      config: { messages: { request: "Edited {payload.message}" } },
    });
    expect(createLoopInput.parse(saved)).toEqual(saved);
  });
  it.each([{ eventTypes: ["request"] }])(
    "requires Run-as whenever the selected event is machine-authenticated: %s",
    ({ eventTypes }) => {
      const state = withLoopEventTypes(
        { ...draft("follow_up"), runAsUserId: "" },
        eventTypes,
        machineCatalog,
      );
      expect(() => loopDefinitionFromState("project", state, machineCatalog)).toThrow(
        "Machine follow-up loops require a Run-as user",
      );
      expect(
        loopDefinitionFromState("project", { ...state, runAsUserId: "chosen" }, machineCatalog),
      ).toMatchObject({ runAsUserId: "chosen" });
    },
  );
  it("does not require or serialize a Run-as principal for human-only follow-ups", () => {
    const state = withLoopEventTypes(
      { ...draft("follow_up"), runAsUserId: "" },
      ["reply"],
      machineCatalog,
    );
    expect(loopDefinitionFromState("project", state, machineCatalog)).not.toHaveProperty(
      "runAsUserId",
    );
  });
});

describe("required execution fields", () => {
  it("reports only the empty fields independently", () => {
    const state = {
      ...newLoopEditorState("create", ""),
      runAsUserId: "",
      workflowId: "",
      runtimeId: "",
    };
    expect(loopRequiredFieldErrors(state)).toEqual({
      runAsUserId: "Choose a Run as member",
      workflowId: "Choose a workflow",
      runtimeId: "Choose a runtime",
    });
    expect(
      loopRequiredFieldErrors({ ...state, workflowId: "workflow", runtimeId: "runtime" }),
    ).toEqual({ runAsUserId: "Choose a Run as member" });
    expect(
      loopRequiredFieldErrors({ ...state, runAsUserId: "member", runtimeId: "runtime" }),
    ).toEqual({
      workflowId: "Choose a workflow",
    });
    expect(
      loopRequiredFieldErrors({ ...state, runAsUserId: "member", workflowId: "workflow" }),
    ).toEqual({ runtimeId: "Choose a runtime" });
  });
});

describe("runtime routing form contract", () => {
  it("defaults to fixed runtime routing", () => {
    expect(newLoopEditorState("create", "member")).toMatchObject({
      runtimeRouting: "runtime",
      runtimeId: "",
    });
  });
  it("does not require a fixed runtime for initiator routing", () => {
    const state = { ...draft(), runtimeRouting: "initiator" as const, runtimeId: "" };
    expect(loopRequiredFieldErrors(state)).toEqual({});
    const definition = loopDefinitionFromState("project", state, catalog);
    expect(definition).toMatchObject({ runtimeRouting: "initiator", runtimeId: null });
    expect(definition).not.toHaveProperty("queueId");
  });
  it("preserves a missing fixed runtime so the editor can repair it", () => {
    const definition = loopDefinitionFromState("project", draft(), catalog);
    const loop = publicFixture(definition);
    if (!loop.revision) throw new Error("Missing revision");
    loop.revision.runtimeId = null;
    const state = loopStateFromPublic(loop);
    expect(state.runtimeId).toBe("");
    expect(loopRequiredFieldErrors(state)).toEqual({ runtimeId: "Choose a runtime" });
  });
});

describe("loop runtime picker guidance", () => {
  it("explains only the selected routing mode", () => {
    expect(loopRuntimeRoutingHelp("runtime")).toBe("Runs on the selected runtime.");
    expect(loopRuntimeRoutingHelp("initiator")).toBe(
      "Runs on the triggering person's Dedicated runtime; refused when they have no eligible one.",
    );
  });
  it("offers setup guidance rather than an empty listbox", () => {
    const html = renderToStaticMarkup(
      createElement(LoopRuntimePicker, {
        value: "",
        runtimes: [],
        pending: false,
        error: "Choose a runtime",
        disabled: false,
        onChange: vi.fn(),
      }),
    );
    expect(html).toContain("No runtime available");
    // The refusal, then what to do about it, in the text its tooltip shows.
    expect(html).toMatch(
      /role="alert"[^>]*><span[^>]*>Choose a runtime<\/span> <span[^>]*>Ask an admin to add a Shared runtime/,
    );
    expect(html).toContain('data-testid="loop-no-runtime"');
    expect(html).not.toContain('role="combobox"');
    expect(loopRequiredFieldErrors({ ...draft(), runtimeId: "" })).toEqual({
      runtimeId: "Choose a runtime",
    });
  });
  it("says why a chosen runtime was refused on its picker", () => {
    const html = renderToStaticMarkup(
      createElement(LoopRuntimePicker, {
        value: "gone",
        runtimes: [{ id: "org", name: "Shared", kind: "shared" as const, assignee: null }],
        pending: false,
        error: "Runtime unavailable",
        disabled: false,
        onChange: vi.fn(),
      }),
    );
    const [, describedBy] = /<button[^>]*aria-describedby="([^"]+)"/.exec(html) ?? [];
    expect(html).toMatch(/<button[^>]*aria-invalid="true"/);
    expect(html).toContain(`id="${describedBy ?? ""}" role="alert"`);
    expect(html).toContain(">Runtime unavailable</span>");
  });
  it("disambiguates the selected runtime owner", () => {
    const runtimes = [
      { id: "org", name: "Shared name", kind: "shared" as const, assignee: null },
      {
        id: "personal",
        name: "Shared name",
        kind: "dedicated" as const,
        assignee: null,
      },
    ];
    for (const runtime of runtimes) {
      const html = renderToStaticMarkup(
        createElement(LoopRuntimePicker, {
          value: runtime.id,
          runtimes,
          pending: false,
          error: null,
          disabled: false,
          onChange: vi.fn(),
        }),
      );
      expect(html).toContain(`Shared name (${runtime.kind === "shared" ? "Shared" : "Dedicated"})`);
    }
  });
});

it("selects different repositories served by the same installation", () => {
  const authorityConfig = { via: "installation", integrationId: "app" };
  const makeOption = (
    id: string,
    available: boolean,
  ): Parameters<typeof loopEventAvailability>[2][number] => ({
    key: "github_app:app",
    provider: "github",
    label: id,
    authorityConfig: { ...authorityConfig, repository: { host: "github.com", id } },
    eventAvailability: {
      request: {
        state: available ? "available" : "unavailable",
        reasonCode: available ? null : "connection_inactive",
        message: available ? null : "Repository unavailable",
        checkedAt: null,
      },
    },
  });
  const a = makeOption("101", true);
  const b = makeOption("102", false);
  const type = { type: "request", hasConnections: true };
  expect(connectionOptionValue(a)).not.toBe(connectionOptionValue(b));
  expect(connectionOptionKey(b.authorityConfig, [a, b])).toBe(connectionOptionValue(b));
  expect(loopEventAvailability(type, b.authorityConfig, [a, b])?.state).toBe("unavailable");
});
