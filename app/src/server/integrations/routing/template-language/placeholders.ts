import { parsePath } from "./paths";

export type TemplatePart =
  | { kind: "literal"; text: string }
  | { kind: "placeholder"; path: string };

export interface ParseTemplateOptions {
  singleLine?: boolean;
}

/** Braces are syntax unless escaped with a backslash. */
export function parsePlaceholders(tpl: string, opts: ParseTemplateOptions = {}): TemplatePart[] {
  if (opts.singleLine && /[\r\n\u2028\u2029]/.test(tpl)) {
    throw new Error("Single-line templates cannot contain newlines");
  }
  const parts: TemplatePart[] = [];
  let literal = "";
  for (let i = 0; i < tpl.length; i++) {
    const char = tpl[i];
    if (char === "\\" && (tpl[i + 1] === "{" || tpl[i + 1] === "}")) {
      literal += tpl[++i];
    } else if (char === "{") {
      if (literal) parts.push({ kind: "literal", text: literal });
      literal = "";
      const end = tpl.indexOf("}", i + 1);
      if (end < 0) throw new Error("Unclosed template placeholder");
      const path = tpl.slice(i + 1, end);
      parsePath(path);
      parts.push({ kind: "placeholder", path });
      i = end;
    } else if (char === "}") {
      throw new Error("Unescaped closing template brace");
    } else {
      literal += char;
    }
  }
  if (literal) parts.push({ kind: "literal", text: literal });
  return parts;
}
