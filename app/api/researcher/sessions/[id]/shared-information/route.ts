import { guard } from "../../../../../../lib/server/nonverbal/guard";
import { NonverbalError, id } from "../../../../../../lib/nonverbal/storage-protocol";
import { readResearcherSharedInformation } from "../../../../../../lib/server/researcher-shared-information";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    guard(request);
    return Response.json(await readResearcherSharedInformation(id((await context.params).id)), { headers });
  } catch (error) {
    return Response.json({ error: error instanceof NonverbalError ? error.message : "テーマ別情報を取得できません。" },
      { status: error instanceof NonverbalError ? error.status : 503, headers });
  }
}
