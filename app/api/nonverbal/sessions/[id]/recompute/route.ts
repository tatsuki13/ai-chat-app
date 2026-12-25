import { respond, body } from "../../../../../../lib/server/nonverbal/guard";
import { recompute } from "../../../../../../lib/server/nonverbal/analysis";
export const runtime = "nodejs";
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) { return respond(request, async () => recompute((await context.params).id, await body(request))); }
