import { connection } from "next/server";
import { notFound } from "next/navigation";
import { getWireframeCaptureRender } from "@/server/wireframe-capture-registry";
import { CaptureWireframe } from "./capture-wireframe";
import styles from "./page.module.css";

export const runtime = "nodejs";

export default async function WireframeCapturePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  await connection();
  const { token } = await params;
  const request = getWireframeCaptureRender(token);
  if (!request) notFound();

  return (
    <main className={styles.capturePage}>
      <CaptureWireframe document={request.document} />
    </main>
  );
}
