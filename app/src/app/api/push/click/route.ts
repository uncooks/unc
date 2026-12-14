import { publicHttpResponse } from "@/server/public-error";
import { z } from "zod";

const clickSchema = z
  .object({
    notificationId: z.string().max(128).optional(),
    tag: z.string().max(256).optional(),
  })
  .strict();

/** Best-effort device diagnostic. This endpoint does not acknowledge a card. */
export async function POST(request: Request): Promise<Response> {
  return publicHttpResponse(async () => {
    if (Number(request.headers.get("content-length")) > 4096)
      return new Response(null, { status: 413 });
    const text = await request.text();
    if (text.length > 4096) return new Response(null, { status: 413 });
    try {
      const click = clickSchema.safeParse(JSON.parse(text));
      if (!click.success) return new Response(null, { status: 400 });
      console.info("push click received", {
        notificationId: click.data.notificationId,
        userAgent: request.headers.get("user-agent")?.slice(0, 512),
      });
      return new Response(null, { status: 204 });
    } catch {
      return new Response(null, { status: 400 });
    }
  }, "api/push/click/route.ts");
}
