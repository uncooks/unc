import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import { parseSlackAddressing, slackAddressableText } from "./blocks";

/** Reconstruct only live rich-text prose, with the same inert subtrees as addressing. */
function commandProse(message: JsonObject, botUserId: string): string {
  let nodes = 0;
  let length = 0;
  function walk(value: JsonValue, depth: number): string {
    if (depth > 12 || nodes++ >= 4_000 || length >= 40_000) return "";
    if (Array.isArray(value)) return value.map((node) => walk(node, depth + 1)).join("");
    if (!isJsonObject(value)) return "";
    const style = value.style != null && isJsonObject(value.style) ? value.style : null;
    if (
      value.type === "rich_text_quote" ||
      value.type === "rich_text_preformatted" ||
      style?.code === true
    )
      return " ";
    if (value.type === "user") return value.user_id === botUserId ? " @unc " : " ";
    if (value.type === "text" && typeof value.text === "string") {
      const text = value.text.slice(0, 8_000);
      length += text.length;
      return text;
    }
    if (typeof value.type === "string" && !value.type.startsWith("rich_text")) return " ";
    return Array.isArray(value.elements) ? walk(value.elements, depth + 1) : "";
  }
  const blocks = message.blocks;
  if (
    Array.isArray(blocks) &&
    blocks.some((block) => isJsonObject(block) && block.type === "rich_text")
  ) {
    return blocks.map((block) => walk(block, 0)).join("\n");
  }
  return slackAddressableText(typeof message.text === "string" ? message.text : "").replace(
    /<([^>]*)>/g,
    (_entity: string, body: string) => (body.split("|", 1)[0] === `@${botUserId}` ? " @unc " : " "),
  );
}

/** Commands are content, never a routing override or an authorization decision. */
export function parseSlackCommand(message: JsonObject, botUserId: string): JsonObject {
  const addressing = parseSlackAddressing({
    message: {
      text: typeof message.text === "string" ? message.text : undefined,
      blocks: message.blocks,
    },
    botUserId,
  });
  const addressed = addressing.tokens.some((token) => token.kind === "bot");
  const roles = [
    ...new Set(addressing.tokens.flatMap((token) => (token.kind === "role" ? [token.name] : []))),
  ];
  const prose = commandProse(message, botUserId);
  const command = /@unc\b\s+(?:([a-zA-Z0-9-]+)\s+)?(implement)\b/i.exec(prose);
  return {
    addressed,
    verb: addressed && command ? "implement" : null,
    projectSlug: addressed && command?.[1] ? command[1] : null,
    roles,
  };
}
