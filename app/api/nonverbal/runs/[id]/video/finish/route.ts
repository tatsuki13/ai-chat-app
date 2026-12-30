import { respond, body } from "../../../../../../../lib/server/nonverbal/guard";
import { finishVideo } from "../../../../../../../lib/server/nonverbal/video";
export const runtime = "nodejs";
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return respond(request, async () => finishVideo((await context.params).id, await body(request, 2000)));
}
