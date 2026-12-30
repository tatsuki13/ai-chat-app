import { respond } from "../../../../../../../lib/server/nonverbal/guard";
import { appendVideo, videoBody } from "../../../../../../../lib/server/nonverbal/video";
export const runtime = "nodejs";
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return respond(request, async () => {
    const value = new URL(request.url).searchParams.get("sequence");
    return appendVideo((await context.params).id, value !== null && /^\d+$/.test(value) ? Number(value) : NaN, await videoBody(request));
  });
}
