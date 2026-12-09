import { maxRecordKeys } from "@/lib/record-key-count";
import { z } from "zod";
import type { WireframeDocument } from "./model";

export const WIREFRAME_LIMITS = Object.freeze({
  canonicalJsonBytes: 1024 * 1024,
  elements: 1000,
  rootWidth: 2048,
  rootHeight: 2048,
  identitiesPerProject: 500,
  revisionsPerIdentity: 100,
  titleCharacters: 1000,
  textCharacters: 1000,
  hrefCharacters: 2048,
});

export const WIREFRAME_FONT_TOKENS = ["inter"] as const;
export type WireframeFontToken = (typeof WIREFRAME_FONT_TOKENS)[number];
export const wireframeFontTokenSchema = z.enum(WIREFRAME_FONT_TOKENS);

const literalColor = z
  .string()
  .regex(/^(#[\da-f]{3}|#[\da-f]{4}|#[\da-f]{6}|#[\da-f]{8}|transparent|currentColor)$/i);
const color = z.union([literalColor, z.string().regex(/^\$[a-zA-Z][\w-]*$/)]);
const typography = {
  fontFamily: wireframeFontTokenSchema.optional(),
  fontSize: z.number().min(8).max(96).optional(),
  fontWeight: z.number().int().min(100).max(900).optional(),
  lineHeight: z.number().min(0.8).max(3).optional(),
  letterSpacing: z.number().min(-5).max(20).optional(),
};

export const wireframeStyleSchema = z.strictObject({
  ...typography,
  color: color.optional(),
  backgroundColor: color.optional(),
  borderColor: color.optional(),
  borderWidth: z.number().min(0).max(12).optional(),
  borderRadius: z.number().min(0).max(100).optional(),
});

export const WIREFRAME_APPEARANCE_TARGETS = [
  "root",
  "container",
  "h",
  "h1",
  "h2",
  "h3",
  "p",
  "p.secondary",
  "button",
  "button.primary",
  "button.secondary",
  "button.text",
  "button.destructive",
  "button.warning",
  "button.success",
  "input",
  "dropdown",
  "image",
  "table",
  "table.header",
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
] as const;
export type WireframeAppearanceTarget = (typeof WIREFRAME_APPEARANCE_TARGETS)[number];

export const wireframeThemeSchema = z.strictObject({
  colors: z.record(z.string().regex(/^[a-zA-Z][\w-]*$/), literalColor).optional(),
  typography: z.strictObject(typography).optional(),
  components: z
    .partialRecord(z.enum(WIREFRAME_APPEARANCE_TARGETS), wireframeStyleSchema)
    .optional(),
});

const baseElementFields = {
  id: z.string().min(1).max(100),
  parent: z.string().min(1).max(100).nullable(),
  name: z.string().max(WIREFRAME_LIMITS.textCharacters).optional(),
  x: z.number().int().min(-10000).max(10000),
  y: z.number().int().min(-10000).max(10000),
  w: z.number().int().min(30).max(10000),
  h: z.number().int().min(24).max(10000),
  pin: z.enum(["left", "right", "both"]).optional(),
  right: z.number().int().min(-10000).max(10000).optional(),
  pinY: z.enum(["top", "bottom", "both"]).optional(),
  bottom: z.number().int().min(-10000).max(10000).optional(),
  style: wireframeStyleSchema.optional(),
};
const text = (fallback: string) =>
  z.string().max(WIREFRAME_LIMITS.textCharacters).default(fallback);
const longText = (fallback: string) => z.string().max(20000).default(fallback);
const disabled = z.boolean().default(false);
const textAlign = z.enum(["left", "center", "right"]);
const labelPosition = z.enum(["left", "right"]).default("right");

export const containerElementSchema = z.strictObject({
  ...baseElementFields,
  type: z.literal("container"),
});
export const headingElementSchema = z.strictObject({
  ...baseElementFields,
  type: z.literal("h"),
  text: text("New heading"),
  headingLevel: z.enum(["h1", "h2", "h3"]).default("h1"),
  textAlign: textAlign.default("left"),
});
export const paragraphElementSchema = z.strictObject({
  ...baseElementFields,
  type: z.literal("p"),
  text: longText("Add your text here."),
  tone: z.enum(["main", "secondary"]).default("main"),
  textAlign: textAlign.default("left"),
});
export const buttonElementSchema = z.strictObject({
  ...baseElementFields,
  type: z.literal("button"),
  text: text("Button"),
  disabled,
  variant: z
    .enum(["primary", "secondary", "text", "destructive", "warning", "success"])
    .default("primary"),
  textAlign: textAlign.default("center"),
});
export const inputElementSchema = z.strictObject({
  ...baseElementFields,
  type: z.literal("input"),
  text: text(""),
  placeholder: text("Enter text"),
  disabled,
  textAlign: textAlign.default("left"),
});
export const dropdownElementSchema = z.strictObject({
  ...baseElementFields,
  type: z.literal("dropdown"),
  text: longText("Option one\nOption two"),
  placeholder: text(""),
  selectedOption: text(""),
  disabled,
  textAlign: textAlign.default("left"),
});
export const imageElementSchema = z.strictObject({
  ...baseElementFields,
  type: z.literal("image"),
  text: text("Image"),
});
export const tableElementSchema = z.strictObject({
  ...baseElementFields,
  type: z.literal("table"),
  columns: z.array(z.string().max(WIREFRAME_LIMITS.textCharacters)).min(1).max(12),
  rows: z.array(z.array(z.string().max(2000)).min(1).max(12)).max(100),
  showHeader: z.boolean().default(true),
});
export const checkboxElementSchema = z.strictObject({
  ...baseElementFields,
  type: z.literal("checkbox"),
  text: text("Checkbox"),
  checked: z.boolean().default(false),
  disabled,
  labelPosition,
});
export const radioElementSchema = z.strictObject({
  ...baseElementFields,
  type: z.literal("radio"),
  text: text("Radio option"),
  checked: z.boolean().default(false),
  disabled,
  labelPosition,
});
export const toggleElementSchema = z.strictObject({
  ...baseElementFields,
  type: z.literal("toggle"),
  text: text("Toggle"),
  checked: z.boolean().default(false),
  disabled,
  labelPosition,
});
export const dividerElementSchema = z.strictObject({
  ...baseElementFields,
  type: z.literal("divider"),
  orientation: z.enum(["horizontal", "vertical"]).default("horizontal"),
});

function isSafeWireframeHref(value: string): boolean {
  if (/[\u0000-\u001f\u007f]/.test(value) || value.startsWith("//")) return false;
  if (/^https?:/i.test(value)) {
    try {
      const url = new URL(value);
      return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0;
    } catch {
      return false;
    }
  }
  if (/^mailto:/i.test(value)) return value.length > "mailto:".length;
  if (/^[a-z][a-z\d+.-]*:/i.test(value)) return false;
  return /^(?:[/?#]|\.{1,2}\/|[^/?:#][^:]*$)/.test(value);
}

export const linkElementSchema = z.strictObject({
  ...baseElementFields,
  type: z.literal("link"),
  text: text("Learn more"),
  href: z
    .string()
    .max(WIREFRAME_LIMITS.hrefCharacters)
    .refine(isSafeWireframeHref, "Use an HTTP(S), mailto, relative, query, or fragment target")
    .default("#"),
  disabled,
  textAlign: textAlign.default("left"),
});
export const badgeElementSchema = z.strictObject({
  ...baseElementFields,
  type: z.literal("badge"),
  text: text("Badge"),
  variant: z.enum(["neutral", "info", "success", "warning", "destructive"]).default("neutral"),
});

export const wireframeElementSchema = z.discriminatedUnion("type", [
  containerElementSchema,
  headingElementSchema,
  paragraphElementSchema,
  buttonElementSchema,
  inputElementSchema,
  dropdownElementSchema,
  imageElementSchema,
  tableElementSchema,
  checkboxElementSchema,
  radioElementSchema,
  toggleElementSchema,
  dividerElementSchema,
  linkElementSchema,
  badgeElementSchema,
]);

export const wireframeDocumentSchema = z
  .strictObject({
    version: z.literal(1),
    title: z
      .string()
      .max(WIREFRAME_LIMITS.titleCharacters)
      .refine((value) => value.trim().length > 0, "Title must not be blank"),
    rootId: z.literal("form"),
    theme: wireframeThemeSchema.optional(),
    elements: z.array(wireframeElementSchema).min(1).max(WIREFRAME_LIMITS.elements),
  })
  .superRefine((doc, ctx) => {
    const ids = new Map(doc.elements.map((element) => [element.id, element]));
    const root = ids.get(doc.rootId);
    if (
      root?.type !== "container" ||
      root.parent !== null ||
      root.x !== 0 ||
      root.y !== 0 ||
      root.w > WIREFRAME_LIMITS.rootWidth ||
      root.h > WIREFRAME_LIMITS.rootHeight
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["rootId"],
        message: "Root must be a container at 0,0, no larger than 2048 by 2048, with no parent.",
      });
    }
    if (root?.name !== doc.title) {
      ctx.addIssue({
        code: "custom",
        path: ["title"],
        message: "Title must exactly match the root container name.",
      });
    }
    if (ids.size !== doc.elements.length) {
      ctx.addIssue({ code: "custom", path: ["elements"], message: "Element IDs must be unique." });
    }
    for (const [index, element] of doc.elements.entries()) {
      if (
        element.type === "table" &&
        element.rows.some((row) => row.length !== element.columns.length)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["elements", index, "rows"],
          message: "Tables need columns and rows with matching cell counts.",
        });
      }
      if (
        element.id !== doc.rootId &&
        (!element.parent || ids.get(element.parent)?.type !== "container")
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["elements", index, "parent"],
          message: "Parent must reference a container.",
        });
      }
      if ((element.pin === "right" || element.pin === "both") !== (element.right !== undefined)) {
        ctx.addIssue({
          code: "custom",
          path: ["elements", index, "right"],
          message: "right is required exactly when horizontal pinning uses the right edge.",
        });
      }
      if (
        (element.pinY === "bottom" || element.pinY === "both") !==
        (element.bottom !== undefined)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["elements", index, "bottom"],
          message: "bottom is required exactly when vertical pinning uses the bottom edge.",
        });
      }
      const seen = new Set<string>([element.id]);
      let parent = element.parent;
      while (parent) {
        if (seen.has(parent)) {
          ctx.addIssue({
            code: "custom",
            path: ["elements", index, "parent"],
            message: "Nesting must not contain cycles.",
          });
          break;
        }
        seen.add(parent);
        parent = ids.get(parent)?.parent ?? null;
      }
    }
    const styles = [
      ...doc.elements.map((element, index) => ({
        style: element.style,
        path: ["elements", index, "style"] as (string | number)[],
      })),
      ...Object.entries(doc.theme?.components ?? {}).map(([key, style]) => ({
        style,
        path: ["theme", "components", key] as (string | number)[],
      })),
    ];
    for (const { style, path } of styles) {
      for (const key of ["color", "backgroundColor", "borderColor"] as const) {
        const value = style?.[key];
        if (value?.startsWith("$") && !doc.theme?.colors?.[value.slice(1)]) {
          ctx.addIssue({
            code: "custom",
            path: [...path, key],
            message: `Unknown color token: ${value}`,
          });
        }
      }
    }
  });

const MAX_INPUT_COLOR_TOKENS = 256;

// Canonical documents remain readable even if authored with a larger palette.
export const wireframeDocumentInputSchema = wireframeDocumentSchema.safeExtend({
  theme: wireframeThemeSchema
    .extend({
      colors: wireframeThemeSchema.shape.colors
        .unwrap()
        .check(maxRecordKeys(MAX_INPUT_COLOR_TOKENS))
        .optional(),
    })
    .optional(),
});

export function parseWireframeDocument(value: object): WireframeDocument {
  return wireframeDocumentSchema.parse(value);
}
