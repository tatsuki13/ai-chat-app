import { respond, body } from "../../../../../../lib/server/nonverbal/guard";
import { readUtterances } from "../../../../../../lib/server/nonverbal/store";
export const runtime = "nodejs";
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return respond(request, async () => readUtterances((await context.params).id, new URL(request.url)));
}
