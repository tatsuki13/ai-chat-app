import { respond, body } from "../../../../../../lib/server/nonverbal/guard";
import { finishRun } from "../../../../../../lib/server/nonverbal/store";
export const runtime = "nodejs";
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return respond(request, async () => finishRun((await context.params).id, await body(request)));
}
