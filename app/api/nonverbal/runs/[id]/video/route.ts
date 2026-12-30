import { respond, body } from "../../../../../../lib/server/nonverbal/guard";
import { startVideo, readVideo } from "../../../../../../lib/server/nonverbal/video";
export const runtime = "nodejs";
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return respond(request, async () => startVideo((await context.params).id, await body(request, 2000)));
}
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return respond(request, async () => readVideo((await context.params).id, request));
}
