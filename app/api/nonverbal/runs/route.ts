import { respond, body } from "../../../../lib/server/nonverbal/guard";
import { startRun } from "../../../../lib/server/nonverbal/store";
export const runtime = "nodejs";
export async function POST(request: Request) {
  return respond(request, async () => startRun(await body(request)));
}
