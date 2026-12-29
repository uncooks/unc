// Renders the "MCP tools" catalogue: every tool an agent connection lists,
// per session archetype, with its production description and its advertised
// input schema as a parameter table.
//
//   pnpm docs:mcp-tools                 # to stdout
//   pnpm docs:mcp-tools --out FILE      # to a file
//
// The body it prints is what goes into the `MCP tools` document. Run it again
// after changing a tool and republish.
//
// Nothing here describes a tool by hand. For each archetype in
// `mcp-tools/sessions.ts` the generator builds the production MCP server,
// registers the production tool families on it and reads the raw `tools/list`
// reply through the SDK's in-memory transport, exactly the listing
// `handleMcpRequest` serves for that session. Registration gets a database
// handle that throws on use: what a session lists must follow from the session.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as z from "zod";
import { DOCUMENT_LIMITS, documentBodyHasAttachments } from "@/lib/document-markdown";
import { isJsonObject, type JsonObject, jsonValueSchema } from "@/lib/json-value";
import { markdownEntityRefs, renderMarkdownToHtml } from "@/lib/markdown-render";
import type { AppDb } from "@/server/db/client";
import { createMcpServer } from "@/server/mcp/handler";
import { registerMcpTools } from "@/server/mcp/register-tools";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import {
  assertDocumentBody,
  block,
  chrome,
  compactBlankLines,
  jsonBytes,
} from "./agent-messages/document";
import { CLI_ONLY_TOOLS, FAMILY_TITLES } from "./mcp-tools/families";
import { registeredToolModules } from "./mcp-tools/registrations";
import {
  assertTableCells,
  markdownTable,
  parameterTable,
  rowCells,
} from "./mcp-tools/schema-table";
import {
  SESSION_ARCHETYPES,
  SESSION_TOGGLES,
  type SessionArchetype,
  type SessionToggle,
} from "./mcp-tools/sessions";

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

const REGISTRATION_DB = new Proxy(
  {},
  {
    get(_target, property) {
      throw new Error(
        `MCP tool registration read the database (db.${String(property)}); what a session lists must follow from its session fields`,
      );
    },
  },
) as AppDb;

/** The reply as sent: a passthrough schema keeps fields the SDK's own parser strips. */
const RAW_TOOLS_LIST = z.looseObject({ tools: z.array(z.looseObject({})) });
/**
 * The tools as they cross the wire. The in-memory transport hands over the
 * server's objects, `undefined` members included; JSON drops those.
 */
const WIRE_TOOLS = z.array(z.record(z.string(), jsonValueSchema));

export interface SessionListing {
  tools: JsonObject[];
  instructions: string | undefined;
}

/** The raw `tools/list` reply and server instructions of `server` over an in-memory client. */
export async function listServerTools(
  server: ReturnType<typeof createMcpServer>,
): Promise<SessionListing> {
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mcp-tool-catalogue", version: "1.0.0" });
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const reply = await client.request({ method: "tools/list", params: {} }, RAW_TOOLS_LIST);
    return {
      tools: WIRE_TOOLS.parse(JSON.parse(JSON.stringify(reply.tools))),
      instructions: client.getInstructions(),
    };
  } finally {
    await client.close();
    await server.close();
  }
}

/** What an agent connection of `session` lists, as `handleMcpRequest` serves it. */
export async function listSessionTools(session: ResolvedMcpSession): Promise<SessionListing> {
  const server = createMcpServer(session);
  await registerMcpTools(server, REGISTRATION_DB, session, undefined, { presentation: "text" });
  return listServerTools(server);
}

export interface CatalogueTool {
  name: string;
  /** Absent when the tool registers none; agents then see only its name and schema. */
  description: string | undefined;
  inputSchema: JsonObject;
}

const SDK_EXECUTION = JSON.stringify({ taskSupport: "forbidden" });

/** Every listed field is one the catalogue renders, or the SDK's constant default. */
export function assertToolFields(tools: readonly JsonObject[]): CatalogueTool[] {
  return tools.map((tool) => {
    const { name, description, inputSchema, execution, ...rest } = tool;
    const label = typeof name === "string" ? name : JSON.stringify(name ?? null);
    const unrendered = Object.keys(rest);
    if (unrendered.length > 0)
      throw new Error(`tool ${label}: unrendered field(s) ${unrendered.join(", ")}`);
    if (typeof name !== "string") throw new Error(`tool ${label}: name is not a string`);
    if (description !== undefined && typeof description !== "string")
      throw new Error(`tool ${label}: description is not a string`);
    if (inputSchema === undefined || !isJsonObject(inputSchema))
      throw new Error(`tool ${label}: no input schema`);
    if (JSON.stringify(execution) !== SDK_EXECUTION)
      throw new Error(
        `tool ${label}: execution ${JSON.stringify(execution ?? null)} is not rendered`,
      );
    return { name, description, inputSchema };
  });
}

function toolKey(tool: CatalogueTool): string {
  return JSON.stringify([tool.description ?? null, tool.inputSchema]);
}

/** A toggle may only hide tools: what stays listed is byte-identical. */
export function assertToggleHidesOnly(
  base: readonly CatalogueTool[],
  toggled: readonly CatalogueTool[],
  label: string,
): string[] {
  const before = new Map(base.map((tool) => [tool.name, toolKey(tool)]));
  for (const tool of toggled) {
    const previous = before.get(tool.name);
    if (previous === undefined) throw new Error(`${label} adds ${tool.name}`);
    if (previous !== toolKey(tool)) throw new Error(`${label} changes ${tool.name}`);
  }
  const kept = new Set(toggled.map((tool) => tool.name));
  return base.map((tool) => tool.name).filter((name) => !kept.has(name));
}

// ---------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------

/** Listed names and registered names cover each other, up to reasoned CLI-only exclusions. */
export function assertSourceCoverage(
  listed: ReadonlySet<string>,
  modules: ReadonlyMap<string, readonly string[]>,
  cliOnly: Readonly<Record<string, string>> = CLI_ONLY_TOOLS,
): void {
  const problems: string[] = [];
  for (const name of [...listed].sort()) {
    if (!modules.has(name)) problems.push(`${name} is listed but no scanned module registers it`);
    if (name in cliOnly) problems.push(`${name} is listed, so CLI_ONLY_TOOLS must not exclude it`);
  }
  for (const name of [...modules.keys()].sort()) {
    if (!listed.has(name) && !(name in cliOnly))
      problems.push(`${name} is registered but no session archetype lists it`);
  }
  for (const name of Object.keys(cliOnly).sort()) {
    if (!modules.has(name)) problems.push(`CLI_ONLY_TOOLS names ${name}, which nothing registers`);
  }
  if (problems.length > 0) throw new Error(`source coverage:\n  ${problems.join("\n  ")}`);
}

/** Every registering module has a family title and every title a registering module. */
export function assertFamilyTitles(
  modules: ReadonlyMap<string, readonly string[]>,
  titles: readonly (readonly [string, string])[] = FAMILY_TITLES,
): void {
  const registering = new Set([...modules.values()].flat());
  const titled = new Set(titles.map(([module]) => module));
  const problems = [
    ...[...registering]
      .filter((module) => !titled.has(module))
      .map((module) => `${module} registers tools but has no family title`),
    ...[...titled]
      .filter((module) => !registering.has(module))
      .map((module) => `family title for ${module}, which registers no tool`),
  ];
  if (problems.length > 0) throw new Error(`family titles:\n  ${problems.sort().join("\n  ")}`);
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

/** Archetypes whose complete listings are identical share one column. */
interface SessionColumn {
  code: string;
  archetypes: SessionArchetype[];
  tools: CatalogueTool[];
}

interface ToggleEffect {
  toggle: SessionToggle;
  /** Tool → codes of the archetypes it disappears from. */
  hidden: Map<string, string[]>;
}

interface Catalogue {
  columns: SessionColumn[];
  effects: ToggleEffect[];
  instructions: { codes: string[]; text: string }[];
  modules: Map<string, string[]>;
}

async function buildCatalogue(): Promise<Catalogue> {
  const columns: SessionColumn[] = [];
  const effects: ToggleEffect[] = SESSION_TOGGLES.map((toggle) => ({ toggle, hidden: new Map() }));
  const instructions: { codes: string[]; text: string }[] = [];
  for (const archetype of SESSION_ARCHETYPES) {
    const listing = await listSessionTools(archetype.session);
    const tools = assertToolFields(listing.tools);
    const key = JSON.stringify(tools);
    const column = columns.find((existing) => JSON.stringify(existing.tools) === key);
    if (column) column.archetypes.push(archetype);
    else columns.push({ code: archetype.code, archetypes: [archetype], tools });
    if (listing.instructions !== undefined) {
      const same = instructions.find((entry) => entry.text === listing.instructions);
      if (same) same.codes.push(archetype.code);
      else instructions.push({ codes: [archetype.code], text: listing.instructions });
    }
    for (const effect of effects) {
      const toggled = effect.toggle.apply(archetype.session);
      const hidden = assertToggleHidesOnly(
        tools,
        assertToolFields((await listSessionTools(toggled)).tools),
        `toggle ${effect.toggle.id} on ${archetype.id}`,
      );
      for (const name of hidden)
        effect.hidden.set(name, [...(effect.hidden.get(name) ?? []), archetype.code]);
    }
  }
  for (const column of columns) column.code = column.archetypes.map((a) => a.code).join(" = ");
  const modules = registeredToolModules();
  const listed = new Set(columns.flatMap((column) => column.tools.map((tool) => tool.name)));
  assertSourceCoverage(listed, modules);
  assertFamilyTitles(modules);
  return { columns, effects, instructions, modules };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** A table from intended cells, verified to parse back to exactly those cells. */
function table(cells: readonly (readonly string[])[]): string {
  const markdown = markdownTable(cells);
  assertTableCells(markdown, cells);
  return markdown;
}

/**
 * Production text, quoted line for line. Text the quote cannot hold exactly
 * is fenced instead: unc refs (document writes refuse them outside samples)
 * literally, and attachment refs or trailing whitespace as JSON bytes.
 */
function exactText(text: string): string[] {
  if (documentBodyHasAttachments(text) || text.split("\n").some((line) => line !== line.trimEnd()))
    return ["JSON-encoded exact bytes:", "", ...block(jsonBytes(text))];
  const quote = text
    .split("\n")
    .map((line) => (line === "" ? ">" : `> ${line}`))
    .join("\n");
  if (!quotableLines(text) || markdownEntityRefs(quote).length > 0 || hidesLinkSyntax(quote))
    return block(text);
  return [quote];
}

/** A line that starts a markdown block construct instead of continuing a paragraph. */
const BLOCK_START =
  /^(?:#{1,6}(?:\s|$)|>|[-*+](?:\s|$)|\d{1,9}[.)](?:\s|$)|`{3}|~{3}|\||=+\s*$|-+\s*$)/;

/**
 * Whether a quote renders every line as written. Leading indentation, tabs
 * and space runs collapse in a paragraph, and a block marker turns a line into
 * a list, heading or fence, so text with any of them is fenced instead.
 */
function quotableLines(text: string): boolean {
  return text.split("\n").every((line) => !/^\s|\t| {2}/.test(line) && !BLOCK_START.test(line));
}

const ANCHOR = /<a\s[^>]*?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g;

function htmlText(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
}

/**
 * Whether the production renderer turns link syntax into a link whose label
 * is not its target, as a memory ref link becomes a pill showing only its label.
 * Text teaching that syntax would lose it, so such text is fenced instead.
 */
export function hidesLinkSyntax(markdown: string): boolean {
  for (const [, href = "", label = ""] of renderMarkdownToHtml(markdown).matchAll(ANCHOR)) {
    if (htmlText(label) !== htmlText(href)) return true;
  }
  return false;
}

function parameters(tool: CatalogueTool): string[] {
  const { open, rows } = parameterTable(tool.inputSchema);
  const out: string[] = [];
  if (open) out.push("Accepts unknown keys.", "");
  if (rows.length === 0) return [...out, "No parameters."];
  const cells = [["Parameter", "Type", "Description"], ...rows.map(rowCells)];
  const markdown = table(cells);
  if (markdownEntityRefs(markdown).length === 0 && !hidesLinkSyntax(markdown))
    return [...out, markdown];
  // A table carrying refs or link syntax is shown as plain text, literally.
  return [...out, ...block(cells.map((row) => row.join(" | ")).join("\n"))];
}

function codesOf(columns: readonly SessionColumn[]): string {
  return columns.map((column) => column.code).join(", ");
}

function renderTool(
  tool: string,
  columns: readonly SessionColumn[],
  sources: readonly string[],
): string[] {
  const listing = columns.filter((column) => column.tools.some((entry) => entry.name === tool));
  const variants: { columns: SessionColumn[]; tool: CatalogueTool }[] = [];
  for (const column of listing) {
    const entry = column.tools.find((candidate) => candidate.name === tool);
    if (!entry) continue;
    const variant = variants.find((existing) => toolKey(existing.tool) === toolKey(entry));
    if (variant) variant.columns.push(column);
    else variants.push({ columns: [column], tool: entry });
  }
  const out: string[] = [chrome(`### ${tool}`), ""];
  out.push(
    chrome(
      `*Sessions:* ${codesOf(listing)} · *Source:* ${sources.map((source) => `\`${source}\``).join(", ")}`,
    ),
    "",
  );
  const single = variants.length === 1;
  const described = new Map<string | null, string>();
  const tabled = new Map<string, string>();
  for (const variant of variants) {
    const label = codesOf(variant.columns);
    if (!single) out.push(chrome(`**${label}**`), "");
    const description = variant.tool.description;
    const previousText = described.get(description ?? null);
    if (description === undefined) out.push("No description.", "");
    else if (previousText !== undefined) out.push(`Description same as **${previousText}**.`, "");
    else {
      described.set(description, label);
      out.push(...exactText(description), "");
    }
    const schemaKey = JSON.stringify(variant.tool.inputSchema);
    const previousTable = tabled.get(schemaKey);
    if (previousTable !== undefined) out.push(`Parameters same as **${previousTable}**.`, "");
    else {
      tabled.set(schemaKey, label);
      out.push(...parameters(variant.tool), "");
    }
  }
  return out;
}

function renderDocument(catalogue: Catalogue): string {
  const { columns, effects, instructions, modules } = catalogue;
  const names = [...new Set(columns.flatMap((column) => column.tools.map((tool) => tool.name)))];
  const order = new Map(FAMILY_TITLES.map(([module], index) => [module, index]));
  const sourcesOf = (name: string) =>
    [...(modules.get(name) ?? [])].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
  const out: string[] = [];

  out.push(
    chrome(
      "MCP tools that agent connections list, by session: each tool's production description and its input schema as a parameter table.",
    ),
    "",
    chrome(
      `Generated by \`app/scripts/render-mcp-tools.ts\`, which registers the production tool families for each session archetype below and reads the MCP \`tools/list\` reply. ${String(names.length)} tools. Descriptions are production text, quoted line for line, or fenced when they carry refs; tables are derived from the advertised JSON Schema. Tools that only the \`mem\`, \`doc\`, \`workers\`, and \`todos\` CLIs list are excluded. Regenerate with \`pnpm docs:mcp-tools\` after changing a tool.`,
    ),
    "",
    chrome(
      "In tables, `*` marks a required parameter. `object` rejects unknown keys and `object (open)` accepts them. `a.b` is a property of object `a` and `a[].b` a property of each item of array `a`. `array (bounds) of T` puts the array's bounds before `of` and the item's constraints after it. Sessions whose listings are identical share a column, written `A = B`.",
    ),
    "",
  );

  out.push(chrome("## Sessions"), "");
  out.push(
    table([
      ["Code", "Session", "Shape", "Tools"],
      ...columns.map((column) => [
        column.code,
        column.archetypes.map((archetype) => archetype.title).join(" = "),
        column.archetypes.map((archetype) => archetype.shape).join(" "),
        String(column.tools.length),
      ]),
    ]),
    "",
  );

  out.push(chrome("## Conditional availability"), "");
  out.push(
    chrome(
      "Each session state below is applied to every archetype and the listing taken again; it only ever hides tools.",
    ),
    "",
  );
  for (const { toggle, hidden } of effects) {
    if (hidden.size === 0) continue;
    const groups = new Map<string, string[]>();
    for (const [name, codes] of hidden) {
      const listedBy = SESSION_ARCHETYPES.filter((archetype) =>
        columns.some(
          (column) =>
            column.archetypes.includes(archetype) &&
            column.tools.some((tool) => tool.name === name),
        ),
      ).map((archetype) => archetype.code);
      const scope =
        codes.join(",") === listedBy.join(",") ? "every session listing it" : codes.join(", ");
      groups.set(scope, [...(groups.get(scope) ?? []), name]);
    }
    const parts = [...groups].map(
      ([scope, tools]) => `${tools.map((name) => `\`${name}\``).join(", ")} (${scope})`,
    );
    out.push(chrome(`- **Hidden when ${toggle.label}:** ${parts.join("; ")}`));
  }
  out.push("");

  out.push(chrome("## Server instructions"), "");
  if (instructions.length === 0) out.push("No session receives server instructions.", "");
  for (const entry of instructions) {
    out.push(
      chrome(
        `Sent in the \`initialize\` reply to ${entry.codes.join(", ")}; every other session receives none.`,
      ),
      "",
      ...exactText(entry.text),
      "",
    );
  }

  out.push(chrome("## Availability"), "");
  const familyOf = (name: string) => sourcesOf(name)[0] ?? "";
  const ordered = names.sort(
    (a, b) => (order.get(familyOf(a)) ?? 0) - (order.get(familyOf(b)) ?? 0) || a.localeCompare(b),
  );
  out.push(
    table([
      ["Tool", ...columns.map((column) => column.code)],
      ...ordered.map((name) => [
        name,
        ...columns.map((column) => (column.tools.some((tool) => tool.name === name) ? "✓" : "")),
      ]),
    ]),
    "",
  );

  for (const [module, title] of FAMILY_TITLES) {
    const family = ordered.filter((name) => familyOf(name) === module);
    if (family.length === 0) continue;
    out.push(chrome(`## ${title}`), "");
    for (const name of family) out.push(...renderTool(name, columns, sourcesOf(name)));
  }

  return compactBlankLines(out).join("\n").replace(/\n+$/, "");
}

export async function generateMcpToolCatalogue(): Promise<{ body: string; tools: number }> {
  const catalogue = await buildCatalogue();
  const body = renderDocument(catalogue);
  const padded = body.split("\n").findIndex((line) => line !== line.trimEnd());
  if (padded !== -1) throw new Error(`body line ${String(padded + 1)} ends in whitespace`);
  assertDocumentBody(body);
  const tools = new Set(
    catalogue.columns.flatMap((column) => column.tools.map((tool) => tool.name)),
  );
  return { body, tools: tools.size };
}

async function main(): Promise<void> {
  const { body, tools } = await generateMcpToolCatalogue();
  const outFlag = process.argv.indexOf("--out");
  const outPath = outFlag === -1 ? undefined : process.argv[outFlag + 1];
  if (outPath === undefined) {
    process.stdout.write(`${body}\n`);
    return;
  }
  writeFileSync(outPath, body, "utf8");
  process.stderr.write(
    `wrote ${outPath}: ${String(body.length)}/${String(DOCUMENT_LIMITS.body)} chars, ${String(tools)} tools\n`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  void main().catch((error: Error) => {
    process.stderr.write(`${error.stack ?? String(error)}\n`);
    process.exitCode = 1;
  });
}
