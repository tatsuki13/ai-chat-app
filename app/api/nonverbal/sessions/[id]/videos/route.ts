import { respond } from "../../../../../../lib/server/nonverbal/guard";
import { listVideos } from "../../../../../../lib/server/nonverbal/video";
export const runtime = "nodejs";
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return respond(request, async () => listVideos((await context.params).id));
}
