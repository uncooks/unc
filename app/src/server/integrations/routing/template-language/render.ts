import type { JsonValue } from "@/lib/json-value";
import type { RenderedField, RenderedSegment } from "@/server/db/json-types";

export type { RenderedSegment } from "@/server/db/json-types";
import { fenceUntrusted, withUntrustedNotice } from "@/server/engine/messages/untrusted-input";
import { resolvePath, type TemplateEnvironment } from "./paths";
import { parsePlaceholders } from "./placeholders";
import { isComposedMarkdownValue, isTrustedTemplateValue } from "./trusted-values";

export const TEMPLATE_FIELD_LIMITS = {
  title: 200,
  dedupe: 512,
  occurrenceId: 512,
  content: 20_000,
  brief: 20_000,
  message: 20_000,
} as const;
export const MAX_INSERTED_JSON_LENGTH = 2_000;
/** Characters markdown mode escapes in an untrusted value, each with one backslash. */
const MARKDOWN_ESCAPED = /[\\`*_\[\]<>#|]/g;

/** `text` as markdown mode inserts an untrusted value: every markdown-active character backslash-escaped. */
export function escapeMarkdown(text: string): string {
  return text.replace(MARKDOWN_ESCAPED, "\\$&");
}

export type RenderedTemplate = RenderedField & {
  /** Complete source text when this render clips its event.text placeholder. */
  overflowEventText?: string;
};

export interface RenderOptions {
  mode: "markdown" | "plain";
  /** Core authorization only; never populated from event or payload data. */
  trustedEventText?: boolean;
  singleLine?: boolean;
  maxLength?: number;
}

function cleanText(text: string, singleLine: boolean): string {
  const cleaned = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
  return singleLine ? cleaned.replace(/[\r\n\u2028\u2029]/g, "") : cleaned;
}

function valueText(value: JsonValue | undefined): string {
  if (value == null) return "";
  return typeof value === "object"
    ? JSON.stringify(value).slice(0, MAX_INSERTED_JSON_LENGTH)
    : String(value);
}

export function render(
  tpl: string,
  env: TemplateEnvironment,
  opts: RenderOptions,
): RenderedTemplate {
  const maxLength = Math.min(opts.maxLength ?? 20_000, 20_000);
  if (!Number.isSafeInteger(maxLength) || maxLength < 0)
    throw new Error("Invalid render length cap");
  const segments: RenderedSegment[] = [];
  let remaining = maxLength;
  let overflowEventText: string | undefined;
  const provider = resolvePath("event.provider", env);
  for (const part of parsePlaceholders(tpl)) {
    const value = part.kind === "literal" ? undefined : resolvePath(part.path, env);
    const trusted =
      part.kind === "literal" ||
      (part.path === "event.text"
        ? opts.trustedEventText === true
        : isTrustedTemplateValue(provider, part.path, value));
    let text = cleanText(
      part.kind === "literal" ? part.text : valueText(value),
      opts.singleLine ?? false,
    );
    if (
      !trusted &&
      opts.mode === "markdown" &&
      !isComposedMarkdownValue(provider, part.path, value, env)
    )
      text = escapeMarkdown(text);
    if (part.kind !== "literal" && part.path === "event.text" && text.length > remaining) {
      const source = resolvePath("event.text", env);
      if (typeof source === "string") overflowEventText = source;
    }
    text = text.slice(0, remaining);
    if (text) {
      const previous = segments.at(-1);
      if (previous?.trusted === trusted) previous.text += text;
      else segments.push({ text, trusted });
      remaining -= text.length;
    }
  }
  return {
    text: segments.map((segment) => segment.text).join(""),
    segments,
    ...(overflowEventText === undefined ? {} : { overflowEventText }),
  };
}

/** Apply provenance framing at the agent boundary, not to display markdown. */
export function formatForAgent(segments: readonly RenderedSegment[]): string {
  const framed = segments
    .map((segment) =>
      segment.trusted ? segment.text : `\n${fenceUntrusted(segment.text, "external-data")}\n`,
    )
    .join("");
  return segments.some((segment) => !segment.trusted)
    ? withUntrustedNotice(framed.replace(/^\n/, ""))
    : framed;
}
