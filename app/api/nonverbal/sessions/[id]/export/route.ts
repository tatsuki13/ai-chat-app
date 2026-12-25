import { respond, body } from "../../../../../../lib/server/nonverbal/guard";
import { exportAnalysis } from "../../../../../../lib/server/nonverbal/analysis";
export const runtime = "nodejs";
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) { return respond(request, async () => exportAnalysis((await context.params).id, new URL(request.url))); }
