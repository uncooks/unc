import { and, eq, inArray } from "drizzle-orm";
import { credentialAccounts, members } from "@/server/db/schema";
import {
  formatUntrustedInput,
  UNTRUSTED_NOTICE,
  withoutUntrustedNotice,
} from "@/server/engine/messages/untrusted-input";
import { forgeIdentityProviderId } from "@/server/git/forge-identity";
import type { Tx } from "@/server/task-state/tx";
import type { ForgeRuntimeOperations, ForgeRoutingAuthority } from "./contracts";

async function forgeMemberAuthors(
  tx: Tx,
  frozen: ForgeRoutingAuthority,
  authorIds: readonly string[],
): Promise<Set<string>> {
  if (!authorIds.length) return new Set();
  const providerId = await forgeIdentityProviderId(tx, {
    accountId: frozen.accountId,
    provider: frozen.provider,
    host: frozen.repository.host,
  });
  if (!providerId) return new Set();
  const identities = await tx
    .select({ providerUserId: credentialAccounts.accountId })
    .from(credentialAccounts)
    .innerJoin(
      members,
      and(
        eq(members.userId, credentialAccounts.userId),
        eq(members.organizationId, frozen.accountId),
      ),
    )
    .where(
      and(
        eq(credentialAccounts.providerId, providerId),
        inArray(credentialAccounts.accountId, [...new Set(authorIds)]),
      ),
    )
    .for("share", { of: [credentialAccounts, members] });
  return new Set(identities.map((row) => row.providerUserId));
}

export function forgeDisplayField(value: string): string {
  return safeText(value)
    .replace(/[\s\u0000-\u001f\u007f]+/gu, " ")
    .trim();
}

interface ForgeReadHeader {
  ref: string;
  url: string;
  truncated: boolean;
  channelId?: string;
}

export function forgeReadHeader(result: ForgeReadHeader): string {
  return [result.channelId, result.ref, result.url, result.truncated ? "(truncated)" : undefined]
    .filter(Boolean)
    .join("  ");
}

const maxBytes = 1_000_000;
const label = "channel-conversation";
const byteLength = (s: string) => Buffer.byteLength(s, "utf8");
const separator = "\n\n";

function bytePrefix(value: string, max: number): string {
  const bytes = Buffer.from(value);
  if (bytes.length <= max) return value;
  let end = Math.max(0, max);
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.toString("utf8", 0, end);
}

/** Remove nested trust markers before measuring rendered bytes. */
function safeText(text: string): string {
  return withoutUntrustedNotice(text).replaceAll("<<<", "‹‹‹").replaceAll(">>>", "›››");
}

type ReadResult = ForgeRuntimeOperations["readForgeItem"]["result"];

export async function projectForgeChannelConversation(
  tx: Tx,
  frozen: ForgeRoutingAuthority,
  result: ReadResult,
  links: Omit<ForgeReadHeader, "truncated">,
) {
  const { item, conversation = [] } = result;
  const mapped = await forgeMemberAuthors(
    tx,
    frozen,
    [item.author, ...conversation.map((entry) => entry.author)].flatMap(({ id, bot }) =>
      id && !bot ? [id] : [],
    ),
  );
  let truncated = result.truncated;
  const field = (value: string, max = 4096) => {
    const display = forgeDisplayField(value);
    if (byteLength(display) <= max) return display;
    truncated = true;
    return bytePrefix(display, max - byteLength("…")) + "…";
  };
  const authorLabel = (author: ReadResult["item"]["author"]) =>
    `${field(author.login)}${author.name ? ` (${field(author.name)})` : ""} (${
      !author.bot && author.id && mapped.has(author.id) ? "member" : "third_party"
    })`;
  const metadata = [
    `title: ${field(item.title)}`,
    `state: ${item.state}`,
    `author: ${authorLabel(item.author)}`,
    `labels: ${field(item.labels.join(", "), 16384)}`,
    `created: ${item.createdAt}`,
    `updated: ${item.updatedAt}`,
  ].join("\n");
  const entries = conversation.map(
    (entry) =>
      `[${entry.createdAt}] ${entry.kind} ${authorLabel(entry.author)} id=${entry.id}${
        entry.path ? ` ${field(entry.path)}${entry.line === undefined ? "" : `:${entry.line}`}` : ""
      }\n${safeText(entry.body)}`,
  );
  const omitted = (count: number) => `[${count} earlier entries omitted]`;
  let body = safeText(item.body);
  const overhead = () =>
    byteLength(forgeReadHeader({ ...links, truncated })) +
    byteLength(UNTRUSTED_NOTICE) +
    byteLength(label) * 2 +
    10; // newlines and fence markers, including the separator after the structural header
  const fixed = byteLength(metadata + separator);
  let total =
    fixed +
    byteLength(body) +
    entries.reduce((sum, entry) => sum + byteLength(separator + entry), 0);
  let drop = 0;
  if (total + overhead() > maxBytes) truncated = true;
  while (
    drop < entries.length &&
    total + overhead() + (drop ? byteLength(separator + omitted(drop)) : 0) > maxBytes
  ) {
    total -= byteLength(separator + (entries[drop] ?? ""));
    drop++;
  }
  const marker = drop ? separator + omitted(drop) : "";
  const bodyBudget = maxBytes - overhead() - fixed - byteLength(marker);
  if (byteLength(body) > bodyBudget) {
    const cut = "\n[item body truncated]";
    body = bytePrefix(body, bodyBudget - byteLength(cut)) + cut;
    truncated = true;
  }
  const tail = entries.slice(drop);
  const text = formatUntrustedInput(
    metadata + separator + body + marker + (tail.length ? separator + tail.join(separator) : ""),
    { label },
  );
  return { source: "forge" as const, ...links, truncated, text };
}
