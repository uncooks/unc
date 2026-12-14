import { isJsonObject, type JsonPrimitive, type JsonValue } from "@/lib/json-value";

/** One list row: values cannot inject columns or new rows. */
export function row(...fields: (JsonPrimitive | undefined)[]): string {
  return fields
    .filter((field) => field !== null && field !== undefined && field !== "")
    .map((field) => String(field).replace(/[\t\r\n\p{Zl}\p{Zp}]+/gu, " "))
    .join("\t");
}

function scalar(value: JsonPrimitive): string {
  return value === null ? "" : typeof value === "boolean" ? (value ? "yes" : "no") : String(value);
}

function listItem(value: JsonValue): string {
  if (Array.isArray(value)) return value.map(listItem).filter(Boolean).join(", ");
  if (isJsonObject(value)) return row(...Object.values(value).map(listItem)).replace(/\t/gu, "  ");
  return scalar(value);
}

/** Scalar/nested-object fallback; domain lists use registered renderers. */
export function renderGeneric(data: JsonValue): string {
  if (data === null) return "";
  if (typeof data !== "object") return scalar(data);
  if (Array.isArray(data)) return data.length ? data.map(listItem).join("\n") : "none";
  const entries = Object.entries(data).filter(([, value]) => value != null);
  if (entries.length === 1 && data.ok === true) return "ok";
  const lines: string[] = [];
  const bodies: string[] = [];
  const visit = (key: string, value: JsonValue | undefined): void => {
    if (value === null || value === undefined) return;
    if (typeof value === "string" && /[\r\n]/u.test(value)) {
      bodies.push(`${key}:\n${value}`);
    } else if (Array.isArray(value)) {
      if (value.some((item) => item !== null && typeof item === "object")) {
        lines.push(`${key}:`, ...value.map(listItem));
      } else {
        lines.push(`${key}: ${value.length ? value.map(listItem).join(", ") : "none"}`);
      }
    } else if (isJsonObject(value)) {
      for (const [childKey, child] of Object.entries(value)) visit(`${key}.${childKey}`, child);
    } else {
      lines.push(`${key}: ${scalar(value)}`);
    }
  };
  for (const [key, value] of entries) visit(key, value);
  return [...lines, ...bodies].join("\n");
}
