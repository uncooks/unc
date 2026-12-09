/**
 * Cross-stack contract for the `ExportAgentSession` command.
 *
 * The TypeScript zod schema (`server/runtime/protocol.ts`), the TypeScript
 * builder (`server/runtime/commands.ts`) and the Rust decoder
 * (`runtime/src/wire.rs` → `runtime/src/types/command.rs`) were written in
 * parallel against a frozen spec, by different agents, and nothing at build
 * time links them: the wire is JSON, so a casing slip or a nullability
 * disagreement is a runtime rejection on a code path a user only reaches by
 * clicking "export".
 *
 * Two things are pinned here:
 *
 *  1. **The exact bytes.** `JSON.stringify` of the built command, key for key.
 *     `toEqual` on an object would keep passing if a field were renamed on both
 *     the builder and the test in one edit; a literal string will not.
 *  2. **Agreement with the Rust struct**, read from the actual source. Every
 *     field the TS side emits must appear as a `#[serde(rename = "...")]` (or
 *     as an already-camelCase field name) in the Rust variant, and the two
 *     nullable fields must be `Option<...>` there.
 *
 * The Rust half is asserted by inspection of the source rather than by running
 * cargo: this suite is `pnpm test`, and the runtime's own decoder tests already
 * cover Rust-side parsing. What is NOT covered there — and is covered here — is
 * whether the two independently-written field sets are the same field set.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { exportAgentSessionCommand } from "@/server/runtime/commands";
import { runtimeCommandBodySchema } from "@/server/runtime/protocol";

const ARGS = {
  agentId: "42",
  adapter: "codex" as const,
  sessionId: "0198f4b2-1234-7000-8000-000000000000",
  repoUrl: "git@example.com:acme/app.git",
  exportId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  eventsUrl: "http://127.0.0.1:3000/api/session-export/01ARZ3NDEKTSV4RRFFQ69G5FAV/events?token=t",
  uploadUrl: "http://127.0.0.1:3000/api/session-export/01ARZ3NDEKTSV4RRFFQ69G5FAV?token=t",
  manifest: '{"exportId":"01ARZ3NDEKTSV4RRFFQ69G5FAV","agentId":42}',
};

/** The `ExportAgentSession` variant body, lifted out of the Rust wire enum. */
function rustWireVariant(): string {
  const src = fs.readFileSync(path.join(process.cwd(), "..", "runtime", "src", "wire.rs"), "utf8");
  const start = src.indexOf("    ExportAgentSession {");
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf("\n    },", start);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe("ExportAgentSession — serialized wire shape", () => {
  it("emits exactly these keys, in this order, with this casing", () => {
    // A literal, not a `toEqual`. If a field is renamed, added or dropped, this
    // fails and the Rust decoder is the thing to check before updating it.
    expect(JSON.stringify(exportAgentSessionCommand(ARGS))).toBe(
      '{"type":"ExportAgentSession",' +
        '"agentId":"42",' +
        '"adapter":"codex",' +
        '"sessionId":"0198f4b2-1234-7000-8000-000000000000",' +
        '"repoUrl":"git@example.com:acme/app.git",' +
        '"exportId":"01ARZ3NDEKTSV4RRFFQ69G5FAV",' +
        '"eventsUrl":"http://127.0.0.1:3000/api/session-export/01ARZ3NDEKTSV4RRFFQ69G5FAV/events?token=t",' +
        '"uploadUrl":"http://127.0.0.1:3000/api/session-export/01ARZ3NDEKTSV4RRFFQ69G5FAV?token=t",' +
        '"manifest":"{\\"exportId\\":\\"01ARZ3NDEKTSV4RRFFQ69G5FAV\\",\\"agentId\\":42}"}',
    );
  });

  it("sends explicit nulls, never omits the nullable fields", () => {
    // Load-bearing. The Rust `session_id` / `repo_url` are `Option<String>`
    // WITHOUT `#[serde(default)]`, so serde requires the keys to be present
    // even when they are null. A builder that dropped them (or a JSON layer
    // that stripped nulls) would make every session-less or repo-less export
    // fail to decode on the runtime.
    const json = JSON.stringify(
      exportAgentSessionCommand({ ...ARGS, sessionId: null, repoUrl: null }),
    );
    expect(json).toContain('"sessionId":null');
    expect(json).toContain('"repoUrl":null');
    expect(Object.keys(JSON.parse(json) as Record<string, string | null>)).toEqual([
      "type",
      "agentId",
      "adapter",
      "sessionId",
      "repoUrl",
      "exportId",
      "eventsUrl",
      "uploadUrl",
      "manifest",
    ]);
  });

  it("round-trips through the control plane's own strict schema", () => {
    const parsed = runtimeCommandBodySchema.safeParse(
      JSON.parse(JSON.stringify(exportAgentSessionCommand(ARGS))),
    );
    expect(parsed.success).toBe(true);
  });
});

describe("ExportAgentSession — TS zod schema vs the Rust decoder", () => {
  const variant = rustWireVariant();

  it("names every field identically on both sides", () => {
    for (const field of [
      "agentId",
      "adapter",
      "sessionId",
      "repoUrl",
      "exportId",
      "eventsUrl",
      "uploadUrl",
      "manifest",
    ]) {
      // Either an explicit serde rename, or a Rust field name that is already
      // the wire name (`adapter`, `manifest`).
      const renamed = variant.includes(`#[serde(rename = "${field}")]`);
      const bare = new RegExp(`^\\s{8}${field}: `, "m").test(variant);
      expect(renamed || bare, `Rust wire.rs is missing field "${field}"`).toBe(true);
    }
  });

  it("agrees on which two fields are nullable", () => {
    // TS: `.nullable()` on sessionId and repoUrl only. Rust must match, or a
    // legitimately session-less export becomes an undecodable command.
    expect(variant).toMatch(/session_id: Option<String>/);
    expect(variant).toMatch(/repo_url: Option<String>/);
    // …and nothing else is optional, so a missing required field is a decode
    // error rather than a silent `None` the runtime would misread as "scratch
    // workspace" or "no session".
    expect(variant.match(/Option</g)).toHaveLength(2);
    expect(variant).not.toContain("serde(default)");
  });

  it("carries the eight fields through to the engine-facing Command enum", () => {
    // `wire.rs` decoding correctly is not enough — the mapping into
    // `types::command::Command` is a second, hand-written field list, and a
    // field dropped there is silently ignored rather than rejected.
    const src = fs.readFileSync(
      path.join(process.cwd(), "..", "runtime", "src", "types", "command.rs"),
      "utf8",
    );
    const start = src.indexOf("    ExportAgentSession {");
    expect(start).toBeGreaterThan(-1);
    const variantSrc = src.slice(start, src.indexOf("\n    },", start));
    for (const field of [
      "agent_id",
      "adapter",
      "session_id",
      "repo_url",
      "export_id",
      "events_url",
      "upload_url",
      "manifest",
    ]) {
      expect(variantSrc, `command.rs is missing "${field}"`).toMatch(
        new RegExp(`^\\s{8}${field}: `, "m"),
      );
    }
  });
});
