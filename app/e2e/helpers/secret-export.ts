import { expect } from "@playwright/test";
import JSZip from "jszip";
import { z } from "zod";

const jsonSchema = z.json();
type Json = z.infer<typeof jsonSchema>;

export function decodedStrings(value: Json): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(decodedStrings);
  if (value !== null && typeof value === "object")
    return Object.entries(value).flatMap(([key, item]) => [key, ...decodedStrings(item)]);
  return [];
}

export function assertNoSecrets(value: string, member: string, sentinels: readonly string[]): void {
  for (const sentinel of sentinels)
    expect(value.replace(/\r+\n/g, "\n").includes(sentinel), `${member} contains a secret`).toBe(
      false,
    );
}

export async function scanSessionExport(
  bytes: Buffer,
  sentinels: readonly string[],
  adapter: "claude" | "opencode" = "claude",
): Promise<{ events: string; castOutput: string }> {
  const zip = await JSZip.loadAsync(bytes);
  const manifestFile = zip.file("manifest.json");
  const eventsFile = zip.file("events.jsonl");
  if (!manifestFile || !eventsFile) throw new Error("Export is missing manifest or events");
  const manifest = z
    .object({
      runtimeVersion: z.string().min(1),
      files: z.array(z.string()),
      warnings: z.array(z.string()),
    })
    .parse(JSON.parse(await manifestFile.async("string")));
  expect(manifest.files).toContain("events.jsonl");
  expect(manifest.files).toContain("pty/session.cast");
  expect(manifest.files.some((name) => name.startsWith(`transcript/${adapter}/`))).toBe(true);
  expect((await eventsFile.async("string")).trim()).not.toBe("");
  let castOutput = "";
  for (const member of Object.values(zip.files)) {
    if (member.dir) continue;
    const raw = await member.async("nodebuffer");
    for (const sentinel of sentinels)
      expect(raw.includes(Buffer.from(sentinel)), `${member.name} raw bytes`).toBe(false);
    const text = raw.toString("utf8");
    assertNoSecrets(text, member.name, sentinels);
    if (member.name.endsWith(".json")) {
      assertNoSecrets(
        decodedStrings(jsonSchema.parse(JSON.parse(text))).join(""),
        member.name,
        sentinels,
      );
    } else if (/\.(jsonl|ndjson|cast)$/.test(member.name)) {
      const decoded: string[] = [];
      for (const line of text.split("\n").filter((row) => row.trim())) {
        const value = jsonSchema.parse(JSON.parse(line));
        decoded.push(...decodedStrings(value));
        if (member.name.endsWith(".cast")) {
          const record = z.tuple([z.number(), z.string(), z.string()]).safeParse(value);
          if (record.success && record.data[1] === "o") castOutput += record.data[2];
        }
      }
      assertNoSecrets(decoded.join(""), member.name, sentinels);
    }
  }
  expect(castOutput.length).toBeGreaterThan(0);
  assertNoSecrets(castOutput, "concatenated cast output", sentinels);
  return { events: await eventsFile.async("string"), castOutput };
}
