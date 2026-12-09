import { NextResponse } from "next/server";
import { uncCloudClientEnabled } from "@/server/auth/extensions";
import { getDb } from "@/server/db/client";
import { uncCloudPublicOrigin } from "@/server/unc-cloud/access";
import { uncCloudInstanceProof } from "@/server/unc-cloud/proof";
import { uncCloudProofNonceSchema } from "@/server/unc-cloud/protocol";
import {
  decryptUncCloudSettingSecret,
  readUncCloudSettings,
  uncCloudRegistrationBundle,
} from "@/server/unc-cloud/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "no-store" };

export async function GET(request: Request): Promise<NextResponse> {
  const notFound = () => NextResponse.json({ error: "not_found" }, { status: 404, headers });
  if (!uncCloudClientEnabled()) return notFound();
  const origin = uncCloudPublicOrigin();
  if (!origin) return notFound();
  // Verify calls back synchronously: only read committed settings, without a row lock.
  const bundle = uncCloudRegistrationBundle(await readUncCloudSettings(getDb()));
  if (!bundle) return notFound();
  const values = new URL(request.url).searchParams.getAll("nonce");
  const nonce = uncCloudProofNonceSchema.safeParse(values.length === 1 ? values[0] : null);
  if (!nonce.success) {
    return NextResponse.json({ error: "invalid_nonce" }, { status: 400, headers });
  }
  const secret = decryptUncCloudSettingSecret("client_secret_enc", bundle.client_secret_enc);
  return NextResponse.json(
    {
      clientId: bundle.client_id,
      proof: uncCloudInstanceProof(secret, nonce.data, bundle.client_id, origin),
    },
    { headers },
  );
}
