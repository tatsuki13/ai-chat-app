import { respond, body } from "../../../../../../lib/server/nonverbal/guard";
import { saveChunks, readChunks } from "../../../../../../lib/server/nonverbal/store";
export const runtime = "nodejs";
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return respond(request, async () => saveChunks((await context.params).id, await body(request)));
}
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return respond(request, async () => readChunks((await context.params).id, new URL(request.url)));
}
