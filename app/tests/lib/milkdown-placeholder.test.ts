import { slackCommandSchema } from "@/server/integrations/slack/routing-types";
import { eventEnvelopeSchemaForType } from "@/server/integrations/routing/template-language/schema";
import type { PayloadSchema } from "@/server/db/json-types";
import { beforeAll, describe, expect, it } from "vitest";
import { defaultValueCtx, EditorStateReady } from "@milkdown/kit/core";
import { listener } from "@milkdown/kit/plugin/listener";
import { EditorState, TextSelection } from "@milkdown/kit/prose/state";
import { customProtocolLinkSchema } from "@/lib/milkdown-link-schema";
import { refPillPlugins } from "@/lib/milkdown-ref-pill";
import {
  placeholderPathDecorations,
  fixedTemplatePlugins,
  FixedTemplateReady,
  PLACEHOLDER,
  PLACEHOLDER_LITERAL,
  placeholderPlugins,
  placeholderInputTransaction,
  placeholderQueryRange,
  validPlaceholderPath,
  listTemplatePathOptions,
  placeholderAutocomplete,
  PlaceholderBridge,
} from "@/lib/milkdown-placeholder";
import { headlessMilkdown, type HeadlessMilkdown } from "../helpers/milkdown-headless";

let milkdown: HeadlessMilkdown;
beforeAll(async () => {
  milkdown = await headlessMilkdown(
    [
      customProtocolLinkSchema,
      ...refPillPlugins,
      ...placeholderPlugins,
      ...placeholderAutocomplete(new PlaceholderBridge()),
    ].flat(),
  );
});
const roundTrip = (value: string) => milkdown.serialize(milkdown.parse(value)).replace(/\n$/, "");
describe("template placeholder Markdown", () => {
  it.each([
    "{a_b}",
    "{payload.a_b.c_d}",
    "{payload.a_b[0].c_d}",
    "{payload._name_}",
    "\\{payload.a_b\\}",
    "*{payload.a_b}*",
    "{payload.a*b}",
    "{payload.__name__}",
    "hello {payload.a_b.c_d} world",
    "{payload.a_b} {payload.c_d}",
    "before \\{payload._name_\\} after",
    "**{payload.a_b[0].c_d}**",
  ])("preserves exact source on repeated passes: %s", (source) => {
    expect(roundTrip(source)).toBe(source);
    expect(roundTrip(roundTrip(source))).toBe(source);
  });
  it("keeps invalid brace tokens as visible invalid atoms", () => {
    for (const source of ["{a_b}", "{payload.a*b}"]) {
      const node = milkdown.parse(source).firstChild?.firstChild;
      expect(node?.type.name).toBe(PLACEHOLDER);
      expect(node?.attrs.valid).toBe(false);
    }
    expect(milkdown.parse("{payload._name_}").firstChild?.firstChild?.attrs.valid).toBe(true);
  });
  it("marks unknown paths invalid and refreshes validity as sample paths change without replacing the document", () => {
    const doc = milkdown.parse("{payload.title} {payload.missing} {event.type}");
    const properties: Record<string, PayloadSchema> = { title: { type: "string" } };
    const schema: PayloadSchema = { type: "object", properties };
    const initial = placeholderPathDecorations(doc, schema)
      .find()
      .map((decoration) => decoration.spec as { path: string; valid: boolean; title: string });
    expect(initial).toEqual([
      { path: "payload.title", valid: true, title: "payload.title" },
      { path: "payload.missing", valid: false, title: "Unknown path" },
      { path: "event.type", valid: true, title: "event.type" },
    ]);
    const before = milkdown.serialize(doc);
    properties.missing = { type: "string" };
    expect(placeholderPathDecorations(doc, schema).find()[1]?.spec).toMatchObject({
      valid: true,
      title: "payload.missing",
    });
    delete properties.title;
    expect(placeholderPathDecorations(doc, schema).find()[0]?.spec).toMatchObject({
      valid: false,
      title: "Unknown path",
    });
    expect(milkdown.serialize(doc)).toBe(before);
  });
  it("recognizes the seeded Slack command condition and offers its declared command paths", () => {
    const eventSchema = eventEnvelopeSchemaForType({ commandSchema: slackCommandSchema });
    const payload: PayloadSchema = { type: "object" };
    const doc = milkdown.parse("{event.command.addressed} {event.command.unknown}");
    const decorations = placeholderPathDecorations(doc, payload, eventSchema).find();
    expect(decorations.map((item) => item.spec as { path: string; valid: boolean })).toMatchObject([
      { path: "event.command.addressed", valid: true },
      { path: "event.command.unknown", valid: false },
    ]);
    expect(listTemplatePathOptions(payload, eventSchema).map(({ path }) => path)).toContain(
      "event.command.addressed",
    );
    expect(listTemplatePathOptions(payload, eventSchema).map(({ path }) => path)).toContain(
      "event.command.verb",
    );
    expect(
      (placeholderPathDecorations(doc, payload).find()[0]?.spec as { valid: boolean } | undefined)
        ?.valid,
    ).toBe(false);
  });
  it("stores escaped braces as a raw literal, not a placeholder", () => {
    const node = milkdown.parse("\\{payload.a_b\\}").firstChild?.firstChild;
    expect(node?.type.name).toBe(PLACEHOLDER_LITERAL);
    expect(node?.attrs.raw).toBe("\\{payload.a_b\\}");
  });
  it("does not tokenize inside code or across whitespace", () => {
    expect(milkdown.parse("`{payload.a_b}`").firstChild?.firstChild?.isText).toBe(true);
    expect(milkdown.parse("{payload. a}").firstChild?.firstChild?.isText).toBe(true);
    expect(roundTrip("\\\\{payload.a_b}")).toBe("\\\\{payload.a_b}");
  });
  it("converts typed braces at closing brace, including invalid paths", () => {
    for (const path of ["payload.a_b[0].c_d", "payload._name_", "payload.a*b"]) {
      const source = `{${path}}`;
      const doc = milkdown.schema.node("doc", null, [
        milkdown.schema.node("paragraph", null, [milkdown.schema.text(source.slice(0, -1))]),
      ]);
      const state = EditorState.create({ doc, schema: milkdown.schema });
      const match = /\{([^{}\s\\]+)\}$/.exec(source);
      if (!match) throw new Error("Expected brace match");
      const tr = placeholderInputTransaction(state, match, 1, source.length);
      expect(tr).not.toBeNull();
      if (!tr) throw new Error("Expected input transaction");
      expect(milkdown.serialize(tr.doc).replace(/\n$/, "")).toBe(source);
      expect(tr.doc.firstChild?.firstChild?.attrs.valid).toBe(validPlaceholderPath(path));
    }
  });
  it("keeps typed and pasted placeholders beside text and existing atoms serializable", () => {
    const doc = milkdown.parse("Brief {payload.first} and {payload.a_b.c_d");
    const state = EditorState.create({
      doc,
      schema: milkdown.schema,
      selection: TextSelection.create(doc, doc.content.size - 1),
    });
    const match = /\{([^{}\s\\]+)\}$/.exec("{payload.a_b.c_d}");
    if (!match) throw new Error("Expected brace match");
    const end = state.selection.from;
    const typed = placeholderInputTransaction(state, match, end - match[0].length + 1, end);
    if (!typed) throw new Error("Expected typed placeholder transaction");
    typed.doc.check();
    expect(milkdown.serialize(typed.doc).trimEnd()).toBe(
      "Brief {payload.first} and {payload.a_b.c_d}",
    );

    const pasted = milkdown.parse("Handle {payload.message}\n".replace(/[\r\n]+/g, " ")).firstChild;
    if (!pasted) throw new Error("Expected pasted paragraph");
    const replaced = EditorState.create({ doc: typed.doc }).tr.replaceWith(
      1,
      typed.doc.content.size - 1,
      pasted.content,
    );
    replaced.doc.check();
    expect(milkdown.serialize(replaced.doc).trimEnd()).toBe("Handle {payload.message}");
    expect(replaced.doc.firstChild?.lastChild?.type.name).toBe(PLACEHOLDER);
  });
  it("tracks autocomplete ranges after atomic pills and refuses escaped triggers", () => {
    const doc = milkdown.parse("{payload.a_b} {event.act");
    const state = EditorState.create({
      doc,
      schema: milkdown.schema,
      selection: TextSelection.create(doc, doc.content.size - 1),
    });
    expect(placeholderQueryRange(state)).toEqual({ from: 3, to: 13, query: "event.act" });
    const escaped = milkdown.schema.node("doc", null, [
      milkdown.schema.node("paragraph", null, [milkdown.schema.text("\\{event.act")]),
    ]);
    expect(
      placeholderQueryRange(
        EditorState.create({
          doc: escaped,
          selection: TextSelection.create(escaped, escaped.content.size - 1),
        }),
      ),
    ).toBeNull();
  });
});

it("lists payload and envelope leaf paths, including nested arrays and grammar filtering", () => {
  const paths = listTemplatePathOptions({
    type: "object",
    properties: {
      a_b: { type: "array", items: { type: "object", properties: { c_d: { type: "string" } } } },
      _name_: { type: "string" },
      "not-valid": { type: "number" },
      constructor: { type: "string" as const },
    },
  }).map(({ path }) => path);
  expect(paths).toContain("payload.a_b[0].c_d");
  expect(paths).toContain("payload._name_");
  expect(paths).toContain("event.actor.providerUserId");
  expect(paths).not.toContain("payload.not-valid");
  expect(paths).not.toContain("payload.constructor");
});

it("lists condition paths with type and hint, stopping at a list", () => {
  const schema: PayloadSchema = {
    type: "object",
    properties: {
      labels: { type: "array", items: { type: "string" }, description: "All labels" },
      jobs: { type: "array", items: { type: "object", properties: { id: { type: "string" } } } },
      flag: { type: "boolean" },
    },
  };
  const options = listTemplatePathOptions(schema, undefined, { arrays: "whole" });
  expect(options).toContainEqual({
    path: "payload.labels",
    type: "array",
    description: "All labels",
  });
  expect(options).toContainEqual({ path: "payload.jobs", type: "array", description: undefined });
  expect(options.map((option) => option.path)).not.toContain("payload.jobs[0].id");
  expect(options).toContainEqual({
    path: "event.actor.isBot",
    type: "boolean",
    description: "Sender is a bot",
  });
  expect(listTemplatePathOptions(schema).map(({ path }) => path)).toContain("payload.jobs[0].id");
});

it("validates object, array and indexed paths independently of leaf suggestions", () => {
  const schema: PayloadSchema = {
    type: "object",
    properties: {
      inputs: {
        type: "object",
        properties: { pullRequest: { type: "object", properties: { number: { type: "number" } } } },
      },
      rows: { type: "array", items: { type: "object", properties: { id: { type: "string" } } } },
    },
  };
  const paths = [
    "payload.inputs",
    "payload.inputs.pullRequest",
    "payload.rows",
    "payload.rows[7]",
    "payload.rows[7].id",
    "event.actor",
    "payload.missing",
  ];
  const doc = milkdown.parse(paths.map((path) => `{${path}}`).join(" "));
  expect(
    placeholderPathDecorations(doc, schema)
      .find()
      .map((d) => (d.spec as { valid: boolean }).valid),
  ).toEqual([true, true, true, true, true, true, false]);
  expect(listTemplatePathOptions(schema).map(({ path }) => path)).not.toContain("payload.inputs");
});

describe("fixed template tokens", () => {
  const validPath = (path: string) => ["label", "channel", "number", "slug"].includes(path);
  let fixed: HeadlessMilkdown;
  beforeAll(async () => {
    fixed = await headlessMilkdown(fixedTemplatePlugins(validPath), FixedTemplateReady);
  });
  it("initializes a persisted fixed template with the Milkdown listener installed", async () => {
    const persisted = "{label}/v_1.0-{number}";
    const withListener = await headlessMilkdown(
      [
        listener,
        ...fixedTemplatePlugins(validPath),
        (ctx) => {
          ctx.set(defaultValueCtx, persisted);
          return () => undefined;
        },
      ],
      EditorStateReady,
    );
    expect(withListener.serialize(withListener.parse(persisted))).toBe(persisted);
  });
  it.each([
    "{label}/{number}-v_1.0-{slug}",
    "_raw_/{channel}-{number}",
    "prefix__/{number}",
    "{unknown}/{number}",
    "draft {",
    "\\{number}",
  ])("round trips plain text: %s", (source) => {
    expect(fixed.serialize(fixed.parse(source))).toBe(source);
  });
  it("marks bare known tokens and rejects other paths in atoms and decorations", () => {
    const doc = fixed.parse("{label}/{number}/{x}/{event.type}");
    const atoms: { path: string; valid: boolean }[] = [];
    doc.descendants((node) => {
      if (node.type.name === PLACEHOLDER) {
        atoms.push({ path: String(node.attrs.path), valid: Boolean(node.attrs.valid) });
      }
    });
    expect(atoms).toEqual([
      { path: "label", valid: true },
      { path: "number", valid: true },
      { path: "x", valid: false },
      { path: "event.type", valid: false },
    ]);
    const decorations = placeholderPathDecorations(
      doc,
      { type: "object" },
      undefined,
      undefined,
      validPath,
    );
    expect(decorations.find().map(({ spec }) => (spec as { valid: boolean }).valid)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });
  it.each(["number", "x"])("chips typed closing braces using fixed validity: %s", (path) => {
    const doc = fixed.parse(`{${path}`);
    const match = /\{([^{}\s\\]+)\}$/.exec(`{${path}}`);
    if (!match) throw new Error("Expected token match");
    const tr = placeholderInputTransaction(
      EditorState.create({ doc }),
      match,
      1,
      doc.content.size - 1,
      validPath,
    );
    expect(tr?.doc.firstChild?.firstChild?.attrs.valid).toBe(validPath(path));
    expect(tr && fixed.serialize(tr.doc)).toBe(`{${path}}`);
  });
});
