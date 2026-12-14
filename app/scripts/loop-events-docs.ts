import type { PayloadSchema } from "@/server/db/json-types";
import {
  getIntegrationProvider,
  listIntegrationProviders,
  loopEventTypes,
  type EventTypeSpec,
} from "@/server/integrations/routing/registry";
import {
  EVENT_ENVELOPE_SCHEMA,
  TASK_SNAPSHOT_SCHEMA,
  eventEnvelopeSchemaForType,
} from "@/server/integrations/routing/template-language/schema";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Sources in page order, each with the integration page that sets it up. */
const SOURCES: Record<string, [title: string, link: string]> = {
  webhook: ["Webhooks", "/integrations/webhooks"],
  schedule: ["Schedules", "/integrations/schedules"],
  slack: ["Slack", "/integrations/slack"],
  github: ["GitHub App", "/integrations/github-app"],
  gitlab: ["GitLab bot", "/integrations/gitlab-bot"],
};
/** Loop sources the docs leave out on purpose. Any other unlisted source fails the run. */
const UNDOCUMENTED = new Set(["api"]);

type Row = [field: string, description: string];

function rows(schema: PayloadSchema, prefix: string): Row[] {
  const out: Row[] = [];
  for (const [name, field] of Object.entries(schema.properties ?? {})) {
    const key = `${prefix}.${name}`;
    // An object without its own description is only a heading for its fields.
    if (field.description || field.type !== "object") out.push([key, field.description ?? ""]);
    if (field.type === "object") out.push(...rows(field, key));
    if (field.type === "array" && field.items?.type === "object")
      out.push(...rows(field.items, `${key}[]`));
  }
  return out;
}

const baseRows = rows(EVENT_ENVELOPE_SCHEMA, "event").filter(([key]) => key !== "event.command");
const baseKeys = new Set(baseRows.map(([key]) => key));

function table(cells: string[][]): string[] {
  const widths = (cells[0] ?? []).map((_, column) =>
    Math.max(...cells.map((row) => row[column]?.length ?? 0)),
  );
  const all = [cells[0] ?? [], widths.map((width) => "-".repeat(width)), ...cells.slice(1)];
  return all.map(
    (row) => `| ${widths.map((width, column) => (row[column] ?? "").padEnd(width)).join(" | ")} |`,
  );
}

function fieldTable(body: Row[]): string[] {
  return table([["Field", "Description"], ...body.map(([key, text]) => [`\`${key}\``, text])]);
}

function list(items: string[], conjunction = "and"): string {
  return items.length < 3
    ? items.join(` ${conjunction} `)
    : `${items.slice(0, -1).join(", ")}, ${conjunction} ${items.at(-1)}`;
}

/** Fields that only some of a source's events carry get a note naming the others. */
function eventRows(types: EventTypeSpec[]): Row[] {
  const perType = types.map((type) => {
    const envelope = rows(eventEnvelopeSchemaForType(type), "event").filter(
      ([key]) => !baseKeys.has(key) && key !== "event.command",
    );
    const payload = type.catalogPayloadSchema ? rows(type.catalogPayloadSchema, "payload") : [];
    return new Map([...envelope, ...payload]);
  });
  const union = new Map(perType.flatMap((fields) => [...fields]));
  return [...union].map(([key, text]) => {
    const missing = types.filter((_, index) => !perType[index]?.has(key));
    if (!missing.length) return [key, text];
    return [
      key,
      `${text}. Not on ${list(
        missing.map((type) => type.label),
        "or",
      )}`,
    ];
  });
}

function absentFields(types: EventTypeSpec[]): string[] {
  const absent = baseRows
    .map(([key]) => key)
    .filter((key) => {
      const missing = types.filter(
        (type) => !rows(eventEnvelopeSchemaForType(type), "event").some(([k]) => k === key),
      );
      if (missing.length && missing.length !== types.length)
        throw new Error(`${key} is missing from only some events of one source`);
      return missing.length > 0;
    });
  return absent.map((key) => `\`${key}\``);
}

function sourceSection(ids: string[]): string[] {
  const providers = ids.map((id) => getIntegrationProvider(id));
  const typesBy = ids.map((id) => loopEventTypes(id));
  const types = typesBy[0] ?? [];
  const heading = list(providers.map((provider) => provider.label ?? provider.id));
  const links = list(
    ids.map((id) => {
      const [title, link] = SOURCES[id] ?? [id, ""];
      return `[${title}](${link})`;
    }),
  );
  const code = (values: string[]) =>
    list(
      values.map((value) => `\`${value}\``),
      "or",
    );
  // One label column per source, since GitHub and GitLab name pull requests differently.
  const events = table([
    [...(ids.length === 1 ? ["Event"] : providers.map((p) => p.label ?? p.id)), "`event.type`"],
    ...types.map((_, index) => [
      ...typesBy.map((group) => `**${group[index]?.label}**`),
      code(typesBy.map((group) => group[index]?.type ?? "")),
    ]),
  ]);
  const fromSample = types.some((type) => type.payloadSchemaFromSample);
  const fields = eventRows(types);
  const absent = absentFields(types);
  return [
    `## ${heading}`,
    "",
    `Set up in ${links}. \`event.provider\` is ${list(
      ids.map((id) => `\`${id}\``),
      "or",
    )}.`,
    "",
    ...events,
    "",
    ...(absent.length ? [`These events have no ${list(absent, "or")}.`, ""] : []),
    ...(fromSample
      ? [
          "The payload is the request's JSON body. The editor reads its fields from the loop's **Sample payload**.",
          "",
        ]
      : []),
    ...(fields.length ? [...fieldTable(fields), ""] : []),
  ];
}

/** Sources whose events and fields match are documented together. */
function groups(): string[][] {
  const signature = (id: string) =>
    JSON.stringify(eventRows(loopEventTypes(id))) +
    JSON.stringify(loopEventTypes(id).map((type) => type.type.slice(id.length)));
  const out: string[][] = [];
  for (const id of Object.keys(SOURCES)) {
    const match = out.find((group) => group[0] && signature(group[0]) === signature(id));
    if (match) match.push(id);
    else out.push([id]);
  }
  return out;
}

export function renderLoopEventsDocs(): string {
  for (const provider of listIntegrationProviders()) {
    if (!loopEventTypes(provider.id).length) continue;
    if (!(provider.id in SOURCES) && !UNDOCUMENTED.has(provider.id))
      throw new Error(`Loop source ${provider.id} is neither documented nor excluded`);
  }
  return [
    // Frontmatter has to open the file, so it goes above the generated notice.
    "---",
    'description: "Reference for the fields of each unc loop event source, for task placeholders and loop conditions."',
    "---",
    "",
    "<!-- Generated by app/scripts/loop-events-docs.ts. Run pnpm loop-events:docs from app/. -->",
    "",
    "# Loop events",
    "",
    "A [loop](/concepts/loops) starts on an event from one source. Placeholders in the loop's task, such as `{event.text}` or `{payload.title}`, read the event's fields. Conditions use the same paths without braces.",
    "",
    "## Fields on every event",
    "",
    ...fieldTable(baseRows),
    "",
    "`event.command` holds the parsed command on sources that read one. Its fields are listed under each source.",
    "",
    "## Fields on the resolved destination task",
    "",
    "Use these read-only fields only in follow-up loop conditions and per-event messages, and repeat or channel-reply messages to existing tasks. They describe the destination before applying the incoming event, not its source or a prospective new task. Missing fields match `exists: false` and interpolate as empty text. Only the listed leaves are valid.",
    "",
    ...table([
      ["Field", "Type", "Description"],
      ...Object.entries(TASK_SNAPSHOT_SCHEMA.properties ?? {}).map(([key, field]) => [
        `\`task.${key}\``,
        field.type,
        field.description ?? "",
      ]),
    ]),
    "",
    "A message containing only these placeholders does not satisfy the follow-up message content requirement. Add literal text or a field carrying event content.",
    "",
    ...groups().flatMap(sourceSection),
  ]
    .join("\n")
    .replace(/\n+$/, "\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  writeFileSync(
    new URL("../../docs/reference/loop-events.md", import.meta.url),
    renderLoopEventsDocs(),
  );
}
