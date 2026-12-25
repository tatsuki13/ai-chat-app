import { respond, body } from "../../../../../../lib/server/nonverbal/guard";
import { analysisData } from "../../../../../../lib/server/nonverbal/analysis";
export const runtime = "nodejs";
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) { return respond(request, async () => analysisData((await context.params).id, new URL(request.url))); }
