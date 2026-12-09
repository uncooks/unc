import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { scanSessionExport } from "../../e2e/helpers/secret-export";

async function archive(extra: Record<string, string> = {}, output = "safe [redacted]") {
  const zip = new JSZip();
  const members = {
    "events.jsonl": JSON.stringify({ type: "ExternalMcpCall", alias: "customer" }) + "\n",
    "transcript/claude/session.jsonl": JSON.stringify({ text: "redacted response" }) + "\n",
    "pty/session.cast":
      JSON.stringify({ version: 2, width: 80, height: 24 }) +
      "\n" +
      JSON.stringify([0, "o", output]) +
      "\n",
    ...extra,
  };
  zip.file(
    "manifest.json",
    JSON.stringify({ runtimeVersion: "test", files: Object.keys(members), warnings: [] }),
  );
  for (const [name, content] of Object.entries(members)) zip.file(name, content);
  return zip.generateAsync({ type: "nodebuffer" });
}

describe("session export secret scanner", () => {
  it("requires transcript, cast and events and retains ExternalMcpCall evidence", async () => {
    const scan = await scanSessionExport(await archive(), ["fixture-token"]);
    expect(scan.events).toContain("ExternalMcpCall");
    expect(scan.castOutput).toBe("safe [redacted]");
  });
  it("rejects plaintext in an arbitrary ZIP member", async () => {
    await expect(
      scanSessionExport(await archive({ "spawn/env.txt": "fixture-token" }), ["fixture-token"]),
    ).rejects.toThrow();
  });
  it("decodes JSON escapes before checking multiline credentials", async () => {
    const token = 'fixture\n"quoted"';
    await expect(
      scanSessionExport(await archive({ "metadata.json": JSON.stringify({ value: token }) }), [
        token,
      ]),
    ).rejects.toThrow();
  });
  it.each(["\r\n", "\r\r\n"])(
    "rejects multiline credentials after terminal newline conversion to %j",
    async (newline) => {
      const token = 'fixture\n"quoted"';
      await expect(
        scanSessionExport(await archive({}, token.replaceAll("\n", newline)), [token]),
      ).rejects.toThrow("contains a secret");
    },
  );
  it("checks escaped JSON object keys", async () => {
    const token = 'fixture\n"quoted"';
    await expect(
      scanSessionExport(await archive({ "metadata.json": JSON.stringify({ [token]: "value" }) }), [
        token,
      ]),
    ).rejects.toThrow();
  });
  it("joins decoded cast output across record boundaries", async () => {
    const cast = [
      JSON.stringify({ version: 2, width: 80, height: 24 }),
      JSON.stringify([0, "o", "fixture-"]),
      JSON.stringify([1, "o", "token"]),
    ].join("\n");
    await expect(
      scanSessionExport(await archive({ "pty/session.cast": cast }), ["fixture-token"]),
    ).rejects.toThrow();
  });
  it("rejects an events-only fallback archive", async () => {
    const zip = new JSZip();
    zip.file("events.jsonl", "{}\n");
    await expect(
      scanSessionExport(await zip.generateAsync({ type: "nodebuffer" }), []),
    ).rejects.toThrow("missing manifest");
  });
});
