import { respond, body } from "../../../../../../lib/server/nonverbal/guard";
import { saveAnnotation } from "../../../../../../lib/server/nonverbal/analysis";
export const runtime = "nodejs";
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) { return respond(request, async () => saveAnnotation((await context.params).id, await body(request), request.headers.get("cookie") || "")); }
