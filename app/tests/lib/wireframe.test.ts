import { describe, expect, it } from "vitest";
import {
  absolute,
  createElement,
  createWireframe,
  createWireframeDocument,
  elementTypes,
  duplicateElement,
  dropdownValue,
  displayName,
  nudgeElement,
  headingHeight,
  node,
  placeElement,
  position,
  resizeNode,
  ROOT_ID,
  type WireframeElement,
  wireframeCopy,
} from "../../src/components/wireframe/model";
import {
  elementAppearance,
  RESOLVED_WIREFRAME_PAINT,
  elementControlPaint,
  requiredAppearanceTargets,
} from "../../src/components/wireframe/appearance";
import {
  WIREFRAME_APPEARANCE_TARGETS,
  wireframeDocumentSchema,
} from "../../src/components/wireframe/document-schema";

import { wireframeElementLocalOffset, wireframeNoteCanvasPoint } from "@/lib/wireframe/notes";
import {
  extractWireframeReferences,
  normalizeSlackWireframeRefText,
} from "@/lib/wireframe-ref-ingress";

describe("wireframe", () => {
  function fixture(): WireframeElement[] {
    return [
      ...createWireframe(),
      {
        ...createElement("container", ROOT_ID, "actions"),
        x: 24,
        y: 300,
        w: 592,
        h: 120,
        pin: "both",
        right: 24,
      },
      { ...createElement("button", "actions", "save"), text: "Save", w: 100, h: 40 },
    ];
  }
  describe("wireframe placement", () => {
    it.each([
      ["checkbox", { w: 160, h: 24, text: "Checkbox", checked: false, disabled: false }],
      ["radio", { w: 160, h: 24, text: "Radio option", checked: false, disabled: false }],
      ["toggle", { w: 180, h: 28, text: "Toggle", checked: false, disabled: false }],
      ["divider", { w: 240, h: 24, orientation: "horizontal" }],
      [
        "link",
        { w: 120, h: 24, text: "Learn more", href: "#", disabled: false, textAlign: "left" },
      ],
      ["badge", { w: 80, h: 24, text: "Badge", variant: "neutral" }],
    ] as const)("creates a resizable %s with canonical defaults", (type, defaults) => {
      expect(createElement(type, ROOT_ID, `new-${type}`)).toMatchObject({
        id: `new-${type}`,
        type,
        parent: ROOT_ID,
        x: 24,
        y: 24,
        ...defaults,
      });
    });

    it("snaps to both container centers, while nudging remains exact", () => {
      const before = [...createWireframe(), createElement("button", ROOT_ID, "button")];
      const placed = placeElement(before, "button", { x: 243, y: 218 }, { x: 317, y: 262 }, false);
      const button = node(placed.elements, "button");
      expect(position(placed.elements, button)).toEqual({ x: 270, y: 251 });
      expect(placed.matches.map((m) => [m.axis, m.other, m.line])).toEqual([
        ["x", ROOT_ID, 320],
        ["y", ROOT_ID, 265],
      ]);
      const nudged = nudgeElement(placed.elements, "button", 1, 0);
      expect(node(nudged, "button").x).toBe(271);
    });
    it("commits integer geometry after pointer placement and resizing", () => {
      const before = [...createWireframe(), createElement("button", ROOT_ID, "button")];
      const button = node(before, "button");
      button.x = 19.5;
      button.y = 21.25;
      const placed = placeElement(before, "button", { x: 123, y: 92 }, { x: 300, y: 180 }, false);
      expect(node(placed.elements, "button")).toMatchObject({ x: 143, y: 113 });
      const resized = placeElement(
        placed.elements,
        "button",
        { x: 14.6, y: 9.6 },
        { x: 300, y: 180 },
        true,
      );
      expect(node(resized.elements, "button")).toMatchObject({ w: 115, h: 38 });
    });
    it("nudges pinned elements by exact pixels without snapping or moving the source", () => {
      const before = fixture();
      const save = node(before, "save");
      save.pin = "right";
      save.right = 24;
      save.pinY = "bottom";
      save.bottom = 24;
      const next = nudgeElement(before, "save", -1, 0);
      expect(position(next, node(next, "save"))).toEqual({ x: 467, y: 56 });
      expect(node(next, "save").pin).toBeUndefined();
      expect(node(next, "save").pinY).toBe("bottom");
      const vertical = nudgeElement(next, "save", 0, 10);
      expect(position(vertical, node(vertical, "save"))).toEqual({ x: 467, y: 66 });
      expect(position(before, save)).toEqual({ x: 468, y: 56 });
    });
    it("sizes headings by level", () => {
      expect(headingHeight("h1", "Title")).toBe(33);
      expect(headingHeight("h2", "Title")).toBe(26);
      expect(headingHeight("h3", "Title")).toBe(24);
    });
    it("resolves dropdown selection after options change and allows a placeholder", () => {
      const n = {
        ...createElement("dropdown", ROOT_ID, "choice"),
        text: "First\nSecond",
        selectedOption: "Second",
      };
      expect(dropdownValue(n)).toBe("Second");
      n.text = "First\nThird";
      expect(dropdownValue(n)).toBe("First");
      n.selectedOption = "";
      expect(dropdownValue(n)).toBe("");
      expect(displayName({ ...n, placeholder: "Choose a role" })).toBe("Choose a role");
      expect(
        displayName({
          ...createElement("input", ROOT_ID, "input"),
          text: "",
          placeholder: "Full name",
        }),
      ).toBe("Full name");
    });
    it("duplicates a container subtree with independent IDs and preserves its pins", () => {
      const before = fixture();
      const copy = duplicateElement(before, "actions");
      const parent = node(copy.elements, copy.id);
      const child = copy.elements.find((n) => n.parent === copy.id);
      expect(parent).toMatchObject({ parent: ROOT_ID, pin: "both", right: 24 });
      expect(child).toMatchObject({ text: "Save", parent: copy.id });
      expect(child?.id).not.toBe("save");
      expect(new Set(copy.elements.map((n) => n.id)).size).toBe(copy.elements.length);
      resizeNode(copy.elements, parent, 400, 100);
      expect(node(before, "actions").w).toBe(592);
      expect(before).toHaveLength(3);
    });
    it("moves a duplicate without moving the original", () => {
      const before = fixture();
      const copy = duplicateElement(before, "save");
      const placed = placeElement(
        copy.elements,
        copy.id,
        { x: 443, y: 0 },
        { x: 500, y: 345 },
        false,
      );
      expect(node(placed.elements, "save")).toEqual(node(before, "save"));
      expect(position(placed.elements, node(placed.elements, copy.id)).x).toBe(468);
      expect(() => duplicateElement(before, ROOT_ID)).toThrow("Cannot duplicate");
    });
    it("pins a button to the right gutter and follows nested container resizing", () => {
      const before = fixture();
      const result = placeElement(before, "save", { x: 443, y: 0 }, { x: 500, y: 345 }, false);
      const save = node(result.elements, "save");
      expect(save.parent).toBe("actions");
      expect(save.pin).toBe("right");
      expect(position(result.elements, save).x).toBe(468);
      resizeNode(result.elements, node(result.elements, ROOT_ID), 480, 530);
      expect(node(result.elements, "actions").w).toBe(432);
      expect(position(result.elements, save).x).toBe(308);
      expect(node(before, "save").pin).toBeUndefined();
    });
    it("resizing to the right gutter stretches the child on future parent resize", () => {
      const before = fixture();
      const result = placeElement(before, "save", { x: 447, y: 0 }, { x: 580, y: 365 }, true);
      expect(node(result.elements, "save")).toMatchObject({ w: 544, pin: "both", right: 24 });
      resizeNode(result.elements, node(result.elements, "actions"), 500, 120);
      expect(node(result.elements, "save").w).toBe(452);
    });
    it.each(["right", "both"] as const)(
      "preserves %s horizontal pins during vertical resizing",
      (pin) => {
        const before = fixture();
        const save = node(before, "save");
        save.pin = pin;
        save.right = 24;
        if (pin === "both") save.x = 468;
        const result = placeElement(before, "save", { x: 0, y: 10 }, { x: 0, y: 0 }, true);
        expect(node(result.elements, "save").pin).toBe(pin);
        resizeNode(result.elements, node(result.elements, "actions"), 692, 120);
        expect(node(result.elements, "save").w).toBe(pin === "right" ? 100 : 200);
      },
    );
    it("preserves bottom pinning during horizontal resizing", () => {
      const before = fixture();
      const save = node(before, "save");
      save.pinY = "bottom";
      save.bottom = 24;
      const result = placeElement(before, "save", { x: 20, y: 0 }, { x: 0, y: 0 }, true);
      expect(node(result.elements, "save").pinY).toBe("bottom");
      resizeNode(result.elements, node(result.elements, "actions"), 592, 220);
      expect(position(result.elements, node(result.elements, "save")).y).toBe(156);
      expect(node(result.elements, "save").h).toBe(40);
    });
    it("snaps both axes to a corner", () => {
      const before = fixture();
      const result = placeElement(before, "save", { x: 438, y: 27 }, { x: 535, y: 378 }, false);
      expect(result.edges).toEqual(["right", "bottom"]);
      expect(position(result.elements, node(result.elements, "save"))).toEqual({ x: 468, y: 56 });
    });
    it("places a label above its nearby field with a 12px gap", () => {
      const before = [
        ...createWireframe(),
        { ...createElement("p", ROOT_ID, "label"), x: 100, y: 100, w: 120, h: 25 },
        { ...createElement("input", ROOT_ID, "field"), x: 100, y: 170, w: 300, h: 44 },
      ];
      const result = placeElement(before, "label", { x: 4, y: 29 }, { x: 160, y: 140 }, false);
      expect(node(result.elements, "label")).toMatchObject({ x: 100, y: 133 });
      expect(result.matches.map((m) => m.axis)).toEqual(["x", "y"]);
      expect(node(result.elements, "label").pinY).toBeUndefined();
    });
    it("reparents while preserving global position and excludes descendants as targets", () => {
      const before = fixture();
      const result = placeElement(before, "save", { x: 200, y: -150 }, { x: 270, y: 190 }, false);
      expect(node(result.elements, "save").parent).toBe(ROOT_ID);
      expect(absolute(result.elements, node(result.elements, "save"))).toEqual({ x: 248, y: 174 });
      const nested = placeElement(before, "actions", { x: 0, y: -30 }, { x: 70, y: 310 }, false);
      expect(node(nested.elements, "actions").parent).toBe(ROOT_ID);
    });
  });
});

describe("wireframe-appearance", () => {
  const example = {
    version: 1,
    rootId: "form",
    title: "Account settings",
    theme: {
      colors: { accent: "#2563eb", muted: "#64748b", canvas: "#f8fafc" },
      typography: { fontFamily: "inter" },
      components: {
        root: { backgroundColor: "$canvas" },
        h1: { fontSize: 28 },
        "p.secondary": { color: "$muted" },
        "button.primary": { backgroundColor: "$accent", color: "#ffffff" },
        button: { borderRadius: 8, fontWeight: 600 },
        image: { backgroundColor: "#eff6ff" },
        table: { backgroundColor: "#ffffff" },
        "table.header": { backgroundColor: "#eef2ff" },
      },
    },
    elements: [
      {
        id: "form",
        type: "container",
        name: "Account settings",
        parent: null,
        x: 0,
        y: 0,
        w: 640,
        h: 760,
      },
      {
        id: "details",
        type: "container",
        name: "Details",
        parent: "form",
        x: 24,
        y: 100,
        w: 592,
        h: 200,
      },
      {
        id: "description",
        type: "p",
        text: "Description",
        tone: "secondary",
        parent: "form",
        x: 24,
        y: 60,
        w: 300,
        h: 24,
      },
      {
        id: "hint",
        type: "p",
        text: "Hint",
        style: { color: "$accent" },
        parent: "form",
        x: 24,
        y: 320,
        w: 300,
        h: 24,
      },
      { id: "photo", type: "image", text: "Photo", parent: "form", x: 500, y: 24, w: 100, h: 72 },
      {
        id: "members",
        type: "table",
        name: "Members",
        columns: ["Name", "Role"],
        rows: [["Alex Morgan", "Designer"]],
        showHeader: true,
        parent: "form",
        x: 24,
        y: 360,
        w: 592,
        h: 120,
      },
      {
        id: "save",
        type: "button",
        text: "Save",
        variant: "primary",
        parent: "form",
        x: 500,
        y: 700,
        w: 100,
        h: 36,
      },
    ],
  };

  describe("agent-authored wireframe styling", () => {
    it("resolves state paint separately from neutral control typography", () => {
      const checkbox = { ...createElement("checkbox", ROOT_ID, "check"), checked: true };
      expect(elementControlPaint(checkbox)).toEqual({
        backgroundColor: undefined,
        borderColor: undefined,
        borderRadius: undefined,
        borderWidth: undefined,
        color: undefined,
      });
      expect(
        elementControlPaint(checkbox, {
          colors: { accent: "#123456" },
          components: { "checkbox.checked": { backgroundColor: "$accent", color: "#ffffff" } },
        }),
      ).toMatchObject({ backgroundColor: "#123456", color: "#ffffff" });
    });

    it("selects the checked and variant appearance states for the six added controls", () => {
      const elements = [
        ...createWireframe(),
        { ...createElement("checkbox", ROOT_ID, "checkbox"), checked: true },
        { ...createElement("radio", ROOT_ID, "radio"), checked: true },
        { ...createElement("toggle", ROOT_ID, "toggle"), checked: true },
        createElement("divider", ROOT_ID, "divider"),
        createElement("link", ROOT_ID, "link"),
        { ...createElement("badge", ROOT_ID, "badge"), variant: "warning" as const },
      ];
      expect(requiredAppearanceTargets(elements)).toEqual([
        "root",
        "container",
        "divider",
        "link",
        "checkbox",
        "checkbox.checked",
        "radio",
        "radio.checked",
        "toggle",
        "toggle.checked",
        "badge",
        "badge.neutral",
        "badge.info",
        "badge.success",
        "badge.warning",
        "badge.destructive",
      ]);
      const theme = {
        components: {
          checkbox: { color: "#110000" },
          "checkbox.checked": { color: "#11ff00" },
          radio: { color: "#220000" },
          "radio.checked": { color: "#22ff00" },
          toggle: { color: "#330000" },
          "toggle.checked": { color: "#33ff00" },
          divider: { backgroundColor: "#440000" },
          link: { color: "#550000" },
          badge: { color: "#660000" },
          "badge.warning": { color: "#66ff00" },
        },
      } as const;
      expect(elementAppearance(node(elements, "checkbox"), theme).color).toBe("#11ff00");
      expect(elementAppearance(node(elements, "radio"), theme).color).toBe("#22ff00");
      expect(elementAppearance(node(elements, "toggle"), theme).color).toBe("#33ff00");
      expect(elementAppearance(node(elements, "divider"), theme).backgroundColor).toBe("#440000");
      expect(elementAppearance(node(elements, "link"), theme).color).toBe("#550000");
      expect(elementAppearance(node(elements, "badge"), theme).color).toBe("#66ff00");
    });

    it("validates image and table documents and rejects uneven table rows", () => {
      const doc = wireframeDocumentSchema.parse(example);
      expect(elementAppearance(node(doc.elements, "photo"), doc.theme).backgroundColor).toBe(
        "#eff6ff",
      );
      expect(
        elementAppearance(node(doc.elements, "members"), doc.theme, "table.header").backgroundColor,
      ).toBe("#eef2ff");
      const copy = duplicateElement(doc.elements, "members");
      const copiedTable = node(copy.elements, copy.id);
      copiedTable.rows?.[0]?.splice(0, 1, "Changed");
      expect(node(doc.elements, "members").rows?.[0]?.[0]).toBe("Alex Morgan");
      expect(() =>
        wireframeDocumentSchema.parse({
          ...example,
          elements: example.elements.map((n) =>
            n.id === "members" ? { ...n, rows: [["Missing cells"]] } : n,
          ),
        }),
      ).toThrow("matching cell counts");
    });
    it("resolves component variants, tokens and element overrides", () => {
      const doc = wireframeDocumentSchema.parse(example);
      expect(elementAppearance(node(doc.elements, "save"), doc.theme)).toMatchObject({
        backgroundColor: "#2563eb",
        color: "#ffffff",
        borderRadius: 8,
        fontWeight: 600,
      });
      expect(elementAppearance(node(doc.elements, "hint"), doc.theme).color).toBe("#2563eb");
      expect(elementAppearance(node(doc.elements, "description"), doc.theme).color).toBe("#64748b");
      expect(
        elementAppearance(
          { ...node(doc.elements, "save"), style: { backgroundColor: "#123456" } },
          doc.theme,
        ).backgroundColor,
      ).toBe("#123456");
    });
    it("preserves styles through edits, duplication and document round trips", () => {
      const doc = wireframeDocumentSchema.parse(example);
      const moved = nudgeElement(doc.elements, "hint", 1, 0);
      const copy = duplicateElement(moved, "hint");
      const roundTrip = wireframeDocumentSchema.parse(
        structuredClone(wireframeCopy(copy.elements, doc.theme)),
      );
      expect(roundTrip.theme).toEqual(doc.theme);
      expect(node(roundTrip.elements, copy.id).style).toEqual({ color: "$accent" });
      node(roundTrip.elements, copy.id).style = { color: "#ffffff" };
      expect(node(doc.elements, "hint").style).toEqual({ color: "$accent" });
    });
    it("rejects unsupported style keys, missing tokens and invalid nesting", () => {
      expect(() =>
        wireframeDocumentSchema.parse({
          ...example,
          theme: { components: { input: { position: "fixed" } } },
        }),
      ).toThrow();
      expect(() =>
        wireframeDocumentSchema.parse({
          ...example,
          theme: { components: { input: { color: "$missing" } } },
        }),
      ).toThrow("Unknown color token");
      expect(() =>
        wireframeDocumentSchema.parse({
          ...example,
          elements: example.elements.map((n) =>
            n.id === "details" ? { ...n, parent: "details" } : n,
          ),
        }),
      ).toThrow("cycles");
    });
  });
});

describe("wireframe-schema", () => {
  function documentWith(element: Record<string, string | number | boolean | null>) {
    return {
      version: 1,
      title: "Controls",
      rootId: "form",
      elements: [
        {
          id: "form",
          type: "container",
          name: "Controls",
          parent: null,
          x: 0,
          y: 0,
          w: 640,
          h: 480,
        },
        { id: "control", parent: "form", x: 24, y: 24, w: 160, h: 24, ...element },
      ],
    };
  }

  describe("wireframe schema contracts", () => {
    it("creates schema-valid elements without irrelevant fields", () => {
      for (const type of Object.keys(elementTypes) as (keyof typeof elementTypes)[]) {
        const document = createWireframeDocument();
        document.elements.push(createElement(type, ROOT_ID, type));
        expect(() => wireframeDocumentSchema.parse(document), type).not.toThrow();
      }
      expect(createElement("divider", ROOT_ID, "divider")).not.toHaveProperty("text");
      expect(createElement("table", ROOT_ID, "table")).not.toHaveProperty("text");
      expect(createElement("container", ROOT_ID, "container")).not.toHaveProperty("text");
    });

    it.each([
      ["checkbox", { text: "Checkbox", checked: false, disabled: false, labelPosition: "right" }],
      ["radio", { text: "Radio option", checked: false, disabled: false, labelPosition: "right" }],
      ["toggle", { text: "Toggle", checked: false, disabled: false, labelPosition: "right" }],
      ["divider", { orientation: "horizontal" }],
      ["link", { text: "Learn more", href: "#", disabled: false, textAlign: "left" }],
      ["badge", { text: "Badge", variant: "neutral" }],
    ] as const)("persists %s defaults", (type, defaults) => {
      const parsed = wireframeDocumentSchema.parse(documentWith({ type }));
      expect(parsed.elements[1]).toMatchObject(defaults);
    });

    it.each(["checkbox", "radio", "toggle", "divider", "link", "badge"] as const)(
      "round-trips a newly created %s through the strict saved-document schema",
      (type) => {
        const elements = [...createWireframe(), createElement(type, ROOT_ID, `new-${type}`)];
        const parsed = wireframeDocumentSchema.parse(wireframeCopy(elements));
        expect(parsed.elements[1]?.type).toBe(type);
      },
    );

    it("rejects fields that do not belong to the discriminated element type", () => {
      expect(() =>
        wireframeDocumentSchema.parse(documentWith({ type: "checkbox", href: "/settings" })),
      ).toThrow();
      expect(() =>
        wireframeDocumentSchema.parse(documentWith({ type: "divider", text: "no label" })),
      ).toThrow();
    });

    it.each([
      "https://example.com/path",
      "http://example.com",
      "mailto:hello@example.com",
      "/settings",
      "settings/profile",
      "../settings",
      "?tab=profile",
      "#profile",
    ])("accepts safe link target %s", (href) => {
      expect(() =>
        wireframeDocumentSchema.parse(documentWith({ type: "link", href })),
      ).not.toThrow();
    });

    it.each([
      "javascript:alert(1)",
      "http:",
      "mailto:",
      "data:text/html,test",
      "file:///tmp/x",
      "//example.com",
      "bad\npath",
    ])("rejects unsafe link target %s", (href) => {
      expect(() => wireframeDocumentSchema.parse(documentWith({ type: "link", href }))).toThrow();
    });

    it("enforces canonical title, integer geometry, and root bounds", () => {
      expect(() =>
        wireframeDocumentSchema.parse({ ...documentWith({ type: "badge" }), title: "Other" }),
      ).toThrow("exactly match");
      const tooWide = documentWith({ type: "badge" });
      if (tooWide.elements[0]) tooWide.elements[0].w = 2049;
      expect(() => wireframeDocumentSchema.parse(tooWide)).toThrow("2048");
      expect(() =>
        wireframeDocumentSchema.parse(documentWith({ type: "badge", x: 1.25 })),
      ).toThrow();
    });

    it("publishes every required state target and resolved neutral paint", () => {
      const parsed = wireframeDocumentSchema.parse({
        ...documentWith({ type: "checkbox" }),
        elements: [
          ...documentWith({ type: "checkbox" }).elements,
          {
            id: "radio",
            type: "radio",
            parent: "form",
            x: 24,
            y: 60,
            w: 160,
            h: 24,
          },
          {
            id: "toggle",
            type: "toggle",
            parent: "form",
            x: 24,
            y: 96,
            w: 180,
            h: 28,
          },
          {
            id: "badge",
            type: "badge",
            parent: "form",
            x: 24,
            y: 132,
            w: 80,
            h: 24,
          },
        ],
      });
      const targets = requiredAppearanceTargets(parsed.elements);
      expect(targets).toEqual([
        "root",
        "container",
        "checkbox",
        "checkbox.checked",
        "radio",
        "radio.checked",
        "toggle",
        "toggle.checked",
        "badge",
        "badge.neutral",
        "badge.info",
        "badge.success",
        "badge.warning",
        "badge.destructive",
      ]);
      expect(WIREFRAME_APPEARANCE_TARGETS).toEqual(
        expect.arrayContaining([
          "checkbox",
          "checkbox.checked",
          "radio",
          "radio.checked",
          "toggle",
          "toggle.checked",
          "divider",
          "link",
          "badge",
          "badge.neutral",
          "badge.info",
          "badge.success",
          "badge.warning",
          "badge.destructive",
        ]),
      );
      expect(RESOLVED_WIREFRAME_PAINT.toggle).toMatchObject({
        trackWidth: 36,
        trackHeight: 20,
        thumbSize: 16,
        inset: 2,
        off: "#d4d4d4",
        on: "#404040",
      });
      expect(RESOLVED_WIREFRAME_PAINT.badge.destructive).toEqual({
        background: "#fee2e2",
        color: "#991b1b",
        border: "#fecaca",
      });
    });

    it("allows only the bundled font token", () => {
      const base = documentWith({ type: "badge" });
      expect(() =>
        wireframeDocumentSchema.parse({ ...base, theme: { typography: { fontFamily: "inter" } } }),
      ).not.toThrow();
      expect(() =>
        wireframeDocumentSchema.parse({ ...base, theme: { typography: { fontFamily: "Arial" } } }),
      ).toThrow();
    });
  });
});

describe("wireframe-notes", () => {
  const elements: WireframeElement[] = [
    { id: "form", type: "container", name: "Page", parent: null, x: 0, y: 0, w: 640, h: 480 },
    {
      id: "panel",
      type: "container",
      name: "Panel",
      parent: "form",
      x: 20,
      y: 30,
      w: 300,
      h: 200,
    },
    {
      id: "save",
      type: "button",
      parent: "panel",
      x: 0,
      y: 0,
      pin: "right",
      right: 12,
      pinY: "bottom",
      bottom: 8,
      w: 80,
      h: 32,
      text: "Save",
    },
  ];

  describe("wireframe note coordinates", () => {
    it("stores integer offsets local to the clicked nested element", () => {
      const offset = wireframeElementLocalOffset(
        { w: 80, h: 32 },
        { left: 228, top: 190, width: 80, height: 32 },
        { x: 248.4, y: 200.6 },
      );
      expect(offset).toEqual({ offsetX: 20, offsetY: 11 });
      expect(wireframeNoteCanvasPoint(elements, { elementId: "save", ...offset })).toEqual({
        x: 248,
        y: 201,
      });
    });

    it("maps browser scaling back to document pixels and clamps the edges", () => {
      expect(
        wireframeElementLocalOffset(
          { w: 80, h: 32 },
          { left: 100, top: 100, width: 160, height: 64 },
          { x: 180, y: 132 },
        ),
      ).toEqual({ offsetX: 40, offsetY: 16 });
      expect(
        wireframeElementLocalOffset(
          { w: 80, h: 32 },
          { left: 100, top: 100, width: 80, height: 32 },
          { x: 300, y: 50 },
        ),
      ).toEqual({ offsetX: 79, offsetY: 0 });
    });
  });
});

describe("wireframe-ref-ingress", () => {
  function extract(markdown: string, selectedWireframeRefs?: readonly string[]) {
    return extractWireframeReferences({
      kind: "author_controlled_wireframe_text",
      markdown,
      selectedWireframeRefs,
    });
  }

  describe("wireframe ref extraction", () => {
    it("keeps selected, prose, and Markdown destination refs in source order", () => {
      expect(
        extract(
          [
            "Use unc://alpha/wireframe/8 and unc://alpha/wireframe/8-3.",
            "See [the sketch](unc://beta/wireframe/2-4).",
            "![preview](unc://beta/wireframe/5)",
          ].join("\n"),
          ["unc://alpha/wireframe/1-2"],
        ),
      ).toEqual([
        {
          projectSlug: "alpha",
          wireframeSequence: 1,
          revision: 2,
          source: "selected",
          value: "unc://alpha/wireframe/1-2",
        },
        {
          projectSlug: "alpha",
          wireframeSequence: 8,
          revision: null,
          source: "prose",
          value: "unc://alpha/wireframe/8",
        },
        {
          projectSlug: "alpha",
          wireframeSequence: 8,
          revision: 3,
          source: "prose",
          value: "unc://alpha/wireframe/8-3",
        },
        {
          projectSlug: "beta",
          wireframeSequence: 2,
          revision: 4,
          source: "markdown_destination",
          value: "unc://beta/wireframe/2-4",
        },
        {
          projectSlug: "beta",
          wireframeSequence: 5,
          revision: null,
          source: "markdown_destination",
          value: "unc://beta/wireframe/5",
        },
      ]);
    });

    it("does not double count a destination repeated as its link label", () => {
      expect(extract("[unc://alpha/wireframe/3](unc://alpha/wireframe/3)")).toHaveLength(1);
    });

    it("excludes code, blockquotes, and generated context fences", () => {
      expect(
        extract(
          [
            "> unc://alpha/wireframe/1",
            "`unc://alpha/wireframe/2`",
            "    unc://alpha/wireframe/3",
            "```text",
            "unc://alpha/wireframe/4",
            "```",
            "<<<slack-thread",
            "unc://alpha/wireframe/5",
            "slack-thread>>>",
            "<<<unc-generated-packet",
            "[hidden](unc://alpha/wireframe/6)",
            "unc-generated-packet>>>",
            "Use unc://alpha/wireframe/7.",
          ].join("\n"),
        ),
      ).toEqual([
        {
          projectSlug: "alpha",
          wireframeSequence: 7,
          revision: null,
          source: "prose",
          value: "unc://alpha/wireframe/7",
        },
      ]);
    });

    it("rejects substrings, other entity kinds, and noncanonical spellings", () => {
      expect(
        extract(
          [
            "prefixunc://alpha/wireframe/1",
            "unc://alpha/document/1",
            "unc://alpha/task/1",
            "unc://alpha/wireframe/01",
            "unc://alpha/wireframe/1-0",
            "unc://alpha/wireframe/1/2",
          ].join("\n"),
        ),
      ).toEqual([]);
    });

    it("normalizes Slack flat links before parsing", () => {
      expect(
        extract(normalizeSlackWireframeRefText("<unc://alpha/wireframe/9-2|revised sketch>")),
      ).toMatchObject([
        {
          projectSlug: "alpha",
          wireframeSequence: 9,
          revision: 2,
        },
      ]);
    });
  });
});
