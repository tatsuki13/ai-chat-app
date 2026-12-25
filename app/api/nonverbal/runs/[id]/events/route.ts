import { respond, body } from "../../../../../../lib/server/nonverbal/guard";
import { saveEvents } from "../../../../../../lib/server/nonverbal/store";
export const runtime = "nodejs";
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return respond(request, async () => saveEvents((await context.params).id, await body(request)));
}
