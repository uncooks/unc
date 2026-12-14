import { SHIPPED_SCHEMAS } from "@/lib/telemetry/schema";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

type JsonSchema = z.core.JSONSchema.JSONSchema;
type FieldRow = [field: string, type: string];

const prose = [
  "# Telemetry",
  "",
  "The unc control plane sends at most one anonymous product telemetry heartbeat per instance per UTC day. By default it posts to `https://t.unc.sh/v1/heartbeat`. Each instance is scheduled in the first six hours after midnight UTC. A failed send is not retried that day.",
  "",
  "## What the heartbeat contains",
  "",
  "The heartbeat contains the schema version, a random instance UUID, the app's SemVer version, the deployment mode, and the aggregate counters and feature flags listed below. It contains no task or document content, usernames, or repository URLs. Each `account_tid` is a UUID derived from an HMAC of the account ID with a private, instance-local salt; neither the original account ID nor the salt is sent.",
  "",
  "Accounts pending deletion are excluded. The payload reports the total number of eligible accounts and includes up to 100 account records. If more qualify, it includes the 100 with the most tasks created in the window, breaking ties by account ID, and sets `accounts_truncated`.",
  "",
  "### How counts are computed",
  "",
  "Counters are exact nonnegative integers, not bucketed or rounded. Counts use one database snapshot. Fields with `_7d` in the name look back seven days from that snapshot, including both endpoints. Current-state counts describe the snapshot itself.",
  "",
  "- **Runtimes:** Each runtime whose latest connection is in the window counts once, both in the instance total and in the V1 compatibility buckets: Shared → `account`, Dedicated → `user`, and `other` is always zero.",
  "- **Authentication and GitHub App:** Flags report whether password sign-in, GitHub OAuth, gitlab.com OAuth, self-hosted GitLab OAuth, and the instance GitHub App are configured. Password sign-in is always available.",
  "- **Active users:** Distinct account members with a session updated in the window.",
  "- **Tasks:** Tasks created in the window count toward the total and the kind and source breakdowns. Internal hosts for personal access tokens are excluded. A task counts as having a worker if any runtime-launched agent on it is neither a validator nor the coordinator, and as validated if at least one validation completed.",
  "- **Agent launches:** Runtime agents whose latest launch is in the window count once by adapter, regardless of when the agent row was created. Agents that have never launched do not count.",
  "- **Integrations:** Current account connections by provider, excluding integrations that are disabled or pending teardown.",
  "- **Projects:** Current project counts distinguish memory enabled or disabled, a repository URL present or absent, and task retention configured or disabled.",
  "- **Push subscriptions:** Distinct account members with at least one push subscription.",
  "- **Loops and schedules:** Enabled, non-deleted loops and enabled schedule subscriptions.",
  "- **Documents:** Live documents created in the window; reserved documents do not count.",
  "",
  "Where task-data retention removes source rows, counts combine live rows with retained task, agent, and document facts. Explicit document, project, and account deletions do not preserve those counts.",
  "",
  "## Privacy and retention",
  "",
  "At the default endpoint, we do not store your IP address. Cloudflare sees it when the request reaches its network. We retain typed telemetry for 25 months and raw heartbeats for 90 days.",
  "",
  "## Disable telemetry",
  "",
  "Exclude `telemetry` from `UNC_CLOUD_ACCESS` (or set it to `none`), or set `DO_NOT_TRACK=1` in the app environment. For a multi-replica deployment, set the variable on every app replica.",
  "",
  "Development, test, and end-to-end fixture environments never send. Agent preview commands set `UNC_CLOUD_ACCESS=none` and `DO_NOT_TRACK=1`. Both Compose files forward `UNC_CLOUD_ACCESS` and `DO_NOT_TRACK`. If your preview command launches its own container, pass `docker run -e UNC_CLOUD_ACCESS -e DO_NOT_TRACK …` so the container inherits both settings.",
  "",
  "### Override the endpoint",
  "",
  "Set `UNC_TELEMETRY_ENDPOINT` in the app environment to send to a different public HTTPS URL. It must not include a username or password. A query string is allowed; the app sends it but leaves it out of logs and settings. Fragments are stripped before sending. An unset or blank value uses the default; an invalid override disables telemetry without stopping the app.",
  "",
  "See [Configuration](/reference/configuration#product-telemetry) for the environment variables.",
];

function fieldType(schema: JsonSchema): string {
  if (schema.const !== undefined) return `\`${JSON.stringify(schema.const)}\``;
  if (schema.enum) return schema.enum.map((value) => `\`${String(value)}\``).join(", ");
  if (schema.type === "array") {
    const item = schema.items;
    if (typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Expected a single array item schema");
    }
    const limit = schema.maxItems === undefined ? "" : ` (max ${String(schema.maxItems)})`;
    const itemType = item.type === "object" ? "objects" : `${fieldType(item)} values`;
    return `Array of ${itemType}${limit}`;
  }
  if (schema.type === "integer" && schema.minimum === 0) return "Nonnegative integer";
  if (schema.format === "uuid") return "UUID string";
  if (schema.pattern) return "Pattern-checked string";
  if (typeof schema.type === "string") return schema.type;
  throw new Error("Expected a field type in the telemetry JSON Schema");
}

function fields(schema: JsonSchema, prefix = ""): FieldRow[] {
  const rows: FieldRow[] = [];
  for (const [name, field] of Object.entries(schema.properties ?? {})) {
    if (typeof field === "boolean") throw new Error("Expected a telemetry field schema");
    const key = `${prefix}${name}`;
    rows.push([`\`${key}\``, fieldType(field)]);
    if (field.type === "object") rows.push(...fields(field, `${key}.`));
    const item = field.items;
    if (field.type === "array" && typeof item === "object" && !Array.isArray(item)) {
      rows.push(...fields(item, `${key}[].`));
    }
  }
  return rows;
}

function fieldTable(schema: JsonSchema): string[] {
  const rows: FieldRow[] = [["Field", "Type"], ...fields(schema)];
  const fieldWidth = Math.max(...rows.map(([field]) => field.length));
  const typeWidth = Math.max(...rows.map(([, type]) => type.length));
  rows.splice(1, 0, ["-".repeat(fieldWidth), "-".repeat(typeWidth)]);
  return rows.map(([field, type]) => `| ${field.padEnd(fieldWidth)} | ${type.padEnd(typeWidth)} |`);
}

export function renderTelemetryDocs(): string {
  return [
    // Frontmatter has to open the file, so it goes above the generated notice.
    "---",
    'description: "What the daily anonymous telemetry heartbeat of the unc control plane contains, with the wire schema of each version."',
    "---",
    "",
    "<!-- Generated by app/scripts/telemetry-docs.ts. Run pnpm telemetry:docs from app/. -->",
    "",
    ...prose,
    "",
    "## Wire schema",
    "",
    "Every field is required. Objects reject unlisted keys. A breakdown's `other` field counts values outside the named categories.",
    ...Object.entries(SHIPPED_SCHEMAS).flatMap(([version, schema]) => [
      "",
      `### Version ${version}`,
      "",
      ...fieldTable(z.toJSONSchema(schema)),
    ]),
    "",
  ].join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  writeFileSync(
    new URL("../../docs/reference/telemetry.md", import.meta.url),
    renderTelemetryDocs(),
  );
}
