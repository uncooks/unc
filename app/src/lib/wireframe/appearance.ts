import type { CSSProperties } from "react";
import type { WireframeAppearanceTarget, WireframeFontToken } from "./document-schema";
import type { WireframeElement } from "./model";
import { buttonColors, ROOT_ID } from "./model";

/** Colors are literal CSS colors or references to theme.colors, for example "$accent". */
export interface WireframeStyle {
  color?: string;
  backgroundColor?: string;
  borderColor?: string;
  borderWidth?: number;
  borderRadius?: number;
  fontFamily?: WireframeFontToken;
  fontSize?: number;
  fontWeight?: number;
  lineHeight?: number;
  letterSpacing?: number;
}
export type StyleTarget = WireframeAppearanceTarget;
export interface WireframeTheme {
  colors?: Record<string, string>;
  typography?: Pick<
    WireframeStyle,
    "fontFamily" | "fontSize" | "fontWeight" | "lineHeight" | "letterSpacing"
  >;
  components?: Partial<Record<StyleTarget, WireframeStyle>>;
}

export const WIREFRAME_FONT_FAMILIES: Readonly<Record<WireframeFontToken, string>> = Object.freeze({
  inter: '"Inter Wireframe", sans-serif',
});

export const RESOLVED_WIREFRAME_PAINT = Object.freeze({
  controlMark: Object.freeze({
    size: 16,
    uncheckedFill: "#ffffff",
    border: "#a3a3a3",
    checkedFill: "#404040",
    checkedGlyph: "#ffffff",
    labelGap: 8,
  }),
  checkbox: Object.freeze({ radius: 3 }),
  radio: Object.freeze({ radius: "50%" }),
  toggle: Object.freeze({
    trackWidth: 36,
    trackHeight: 20,
    thumbSize: 16,
    inset: 2,
    thumb: "#ffffff",
    off: "#d4d4d4",
    on: "#404040",
  }),
  divider: Object.freeze({ thickness: 1, color: "#d4d4d4" }),
  link: Object.freeze({ color: "#2563eb", textDecoration: "underline" }),
  badge: Object.freeze({
    borderWidth: 1,
    radius: 9999,
    neutral: Object.freeze({ background: "#f5f5f5", color: "#404040", border: "#d4d4d4" }),
    info: Object.freeze({ background: "#dbeafe", color: "#1d4ed8", border: "#bfdbfe" }),
    success: Object.freeze({ background: "#dcfce7", color: "#166534", border: "#bbf7d0" }),
    warning: Object.freeze({ background: "#ffedd5", color: "#9a3412", border: "#fed7aa" }),
    destructive: Object.freeze({ background: "#fee2e2", color: "#991b1b", border: "#fecaca" }),
  }),
  disabledOpacity: 0.45,
});

export const NEUTRAL_WIREFRAME_TYPOGRAPHY = Object.freeze({
  fontFamily: "inter" as const,
  fontSize: 13,
  color: "#262626",
  fontWeight: 400,
  lineHeight: 1.6,
  letterSpacing: 0,
});

export function requiredAppearanceTargets(elements: WireframeElement[]): StyleTarget[] {
  const types = new Set(elements.map((element) => element.type));
  const targets = new Set<StyleTarget>();
  if (types.has("container")) {
    targets.add("root");
    targets.add("container");
  }
  if (types.has("h")) {
    for (const target of ["h", "h1", "h2", "h3"] as const) targets.add(target);
  }
  if (types.has("p")) {
    targets.add("p");
    targets.add("p.secondary");
  }
  if (types.has("button")) {
    for (const target of [
      "button",
      "button.primary",
      "button.secondary",
      "button.text",
      "button.destructive",
      "button.warning",
      "button.success",
    ] as const) {
      targets.add(target);
    }
  }
  for (const type of ["input", "dropdown", "image", "divider", "link"] as const) {
    if (types.has(type)) targets.add(type);
  }
  if (types.has("table")) {
    targets.add("table");
    targets.add("table.header");
  }
  for (const type of ["checkbox", "radio", "toggle"] as const) {
    if (!types.has(type)) continue;
    targets.add(type);
    targets.add(`${type}.checked`);
  }
  if (types.has("badge")) {
    for (const target of [
      "badge",
      "badge.neutral",
      "badge.info",
      "badge.success",
      "badge.warning",
      "badge.destructive",
    ] as const) {
      targets.add(target);
    }
  }
  return [...targets];
}

export function elementControlPaint(
  n: WireframeElement,
  theme?: WireframeTheme,
): Pick<
  CSSProperties,
  "backgroundColor" | "borderColor" | "borderRadius" | "borderWidth" | "color"
> {
  const stateTarget: StyleTarget =
    (n.type === "checkbox" || n.type === "radio" || n.type === "toggle") && n.checked
      ? `${n.type}.checked`
      : n.type;
  const resolved = {
    ...theme?.components?.[n.type],
    ...theme?.components?.[stateTarget],
    ...n.style,
  };
  const resolveColor = (value: string | undefined) =>
    value?.startsWith("$") ? theme?.colors?.[value.slice(1)] : value;
  return {
    color: resolveColor(resolved.color),
    backgroundColor: resolveColor(resolved.backgroundColor),
    borderColor: resolveColor(resolved.borderColor),
    borderWidth: resolved.borderWidth,
    borderRadius: resolved.borderRadius,
  };
}

function resolveFontFamily(token: WireframeFontToken | undefined): string {
  return WIREFRAME_FONT_FAMILIES[token ?? "inter"];
}

/** Appearance only. Never spread agent data onto the positioned editor wrapper. */
export function elementAppearance(
  n: WireframeElement,
  theme?: WireframeTheme,
  part?: "table.header",
): CSSProperties {
  const defaults: WireframeStyle = { ...NEUTRAL_WIREFRAME_TYPOGRAPHY };
  let target: StyleTarget = n.type;
  if (n.type === "container") {
    Object.assign(defaults, {
      backgroundColor: "#fafafa",
      borderColor: "#dedede",
      borderWidth: 1,
      borderRadius: 7,
    });
    if (n.id === ROOT_ID) {
      target = "root";
      Object.assign(defaults, { backgroundColor: "#ffffff", borderRadius: 0 });
    }
  } else if (n.type === "h") {
    target = n.headingLevel ?? "h1";
    Object.assign(defaults, {
      fontSize: { h1: 25, h2: 20, h3: 16 }[target],
      fontWeight: 600,
      lineHeight: 1.3,
      letterSpacing: -0.6,
    });
  } else if (n.type === "p" && n.tone === "secondary") {
    target = "p.secondary";
    defaults.color = "#737373";
  } else if (n.type === "button") {
    const variant =
      n.variant === "secondary" ||
      n.variant === "text" ||
      n.variant === "destructive" ||
      n.variant === "warning" ||
      n.variant === "success"
        ? n.variant
        : "primary";
    target = `button.${variant}`;
    Object.assign(defaults, {
      color: buttonColors[variant].color,
      backgroundColor: buttonColors[variant].background,
      borderRadius: 5,
      borderWidth: variant === "secondary" ? 1 : 0,
      borderColor: "#a3a3a3",
    });
  } else if (n.type === "input" || n.type === "dropdown") {
    Object.assign(defaults, {
      backgroundColor: "#ffffff",
      color: "#737373",
      borderRadius: 5,
      borderWidth: 1,
      borderColor: "#d4d4d4",
    });
  } else if (n.type === "checkbox" || n.type === "radio" || n.type === "toggle") {
    target = n.checked ? `${n.type}.checked` : n.type;
  } else if (n.type === "link") {
    defaults.color = RESOLVED_WIREFRAME_PAINT.link.color;
  } else if (n.type === "badge") {
    const variant =
      n.variant === "info" ||
      n.variant === "success" ||
      n.variant === "warning" ||
      n.variant === "destructive"
        ? n.variant
        : "neutral";
    target = `badge.${variant}`;
    const paint = RESOLVED_WIREFRAME_PAINT.badge[variant];
    Object.assign(defaults, {
      backgroundColor: paint.background,
      color: paint.color,
      borderColor: paint.border,
      borderWidth: RESOLVED_WIREFRAME_PAINT.badge.borderWidth,
      borderRadius: RESOLVED_WIREFRAME_PAINT.badge.radius,
    });
  }
  if (n.type === "image" || n.type === "table") {
    Object.assign(defaults, {
      backgroundColor: n.type === "image" ? "#f5f5f5" : "#ffffff",
      color: "#737373",
      borderColor: "#d4d4d4",
      borderWidth: 1,
      borderRadius: 5,
    });
  }
  const resolved = {
    ...defaults,
    ...theme?.typography,
    ...theme?.components?.[n.type],
    ...theme?.components?.[target],
    ...n.style,
    ...(part ? { fontWeight: 600, backgroundColor: "#f5f5f5", ...theme?.components?.[part] } : {}),
  };
  const resolveColor = (value: string | undefined) =>
    value?.startsWith("$") ? theme?.colors?.[value.slice(1)] : value;
  return {
    color: resolveColor(resolved.color),
    backgroundColor: resolveColor(resolved.backgroundColor),
    borderColor: resolveColor(resolved.borderColor),
    borderWidth: resolved.borderWidth,
    borderStyle: resolved.borderWidth ? "solid" : undefined,
    borderRadius: resolved.borderRadius,
    fontFamily: resolveFontFamily(resolved.fontFamily),
    fontSize: resolved.fontSize,
    fontWeight: resolved.fontWeight,
    lineHeight: resolved.lineHeight,
    letterSpacing: resolved.letterSpacing,
    textAlign: n.textAlign ?? (n.type === "button" || n.type === "badge" ? "center" : "left"),
    opacity: n.disabled ? RESOLVED_WIREFRAME_PAINT.disabledOpacity : undefined,
  };
}
