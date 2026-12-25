import { respond, body } from "../../../../../../lib/server/nonverbal/guard";
import { heartbeat } from "../../../../../../lib/server/nonverbal/store";
export const runtime = "nodejs";
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return respond(request, async () => heartbeat((await context.params).id));
}
