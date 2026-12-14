import { createHash } from "node:crypto";
import type { JsonValue } from "@/lib/json-value";
import type { NormalizedEnvelope } from "@/server/db/json-types";
import { render, TEMPLATE_FIELD_LIMITS } from "../routing/template-language/render";
import { parsePlaceholders } from "../routing/template-language/placeholders";
import { validateTemplate } from "../routing/template-language/schema";
import type { PlaceholderContext } from "../routing/registry";
import { parsePath } from "../routing/template-language/paths";
import { webhookHeaderNameSchema, type WebhookConfig } from "./auth";

export function validateOccurrenceIdSource(
  source: WebhookConfig["occurrenceIdSource"],
  schemas: PlaceholderContext,
): void {
  if (!source) return;
  if (source.kind === "header") {
    webhookHeaderNameSchema.parse(source.value);
    return;
  }
  const parts = parsePlaceholders(source.value, { singleLine: true });
  if (
    parts.length !== 1 ||
    parts[0]?.kind !== "placeholder" ||
    parsePath(parts[0].path).root !== "payload" ||
    parsePath(parts[0].path).segments.length === 0
  )
    throw new Error("Occurrence id must be one payload placeholder");
  if (validateTemplate(source.value, schemas, { singleLine: true }).length)
    throw new Error("Unknown occurrence-id path");
}

export function webhookOccurrenceId(input: {
  subscriptionId: string;
  source: WebhookConfig["occurrenceIdSource"];
  headers: Headers;
  payload: JsonValue;
  event: NormalizedEnvelope;
  rawBody: string;
}): string {
  if (!input.source)
    return createHash("sha256").update(input.subscriptionId).update(input.rawBody).digest("hex");
  const value =
    input.source.kind === "header"
      ? input.headers.get(input.source.value)
      : render(
          input.source.value,
          { payload: input.payload, event: input.event },
          // Renders one character past the limit so the length check sees an over-long id.
          { mode: "plain", singleLine: true, maxLength: TEMPLATE_FIELD_LIMITS.occurrenceId + 1 },
        ).text;
  if (
    !value ||
    value.length > TEMPLATE_FIELD_LIMITS.occurrenceId ||
    /[\u0000-\u001f\u007f-\u009f]/.test(value)
  )
    throw new Error("Invalid occurrence id");
  return value;
}
