import { respond, body } from "../../../../lib/server/nonverbal/guard";
import { listSessions } from "../../../../lib/server/nonverbal/store";
export const runtime = "nodejs";
export async function GET(request: Request) {
  return respond(request, async () => listSessions());
}
