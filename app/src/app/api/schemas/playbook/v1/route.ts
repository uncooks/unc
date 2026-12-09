import { NextResponse } from "next/server";
import { playbookJsonSchema, PLAYBOOK_JSON_SCHEMA_URL } from "@/server/playbooks/schema";

export const runtime = "nodejs";

/** Public JSON Schema of the playbook file format, generated from the Zod source. */
export function GET(): NextResponse {
  return NextResponse.json(
    { $id: PLAYBOOK_JSON_SCHEMA_URL, ...playbookJsonSchema },
    { headers: { "content-type": "application/schema+json" } },
  );
}
