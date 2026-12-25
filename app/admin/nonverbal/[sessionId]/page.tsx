import { headers } from "next/headers";
import { guard } from "../../../../lib/server/nonverbal/guard";
import AnalysisDashboard from "./dashboard";
export const dynamic = "force-dynamic";
export default async function Page({ params }: { params: Promise<{ sessionId: string }> }) {
  const sessionId = (await params).sessionId;
  try { const h = await headers(); const host = h.get("host") || "localhost"; guard(new Request(`http://${host}/admin/nonverbal/${encodeURIComponent(sessionId)}`, { headers: { host, cookie: h.get("cookie") || "" } })); }
  catch { return <main style={{ padding: 32 }}><h1>研究者ログインとローカルDBの確認が必要です</h1><p>このPCのローカルURLで、非言語機能とローカルDB設定を確認してください。</p><a href="/nonverbal-test">研究者ログインへ</a></main>; }
  return <AnalysisDashboard sessionId={sessionId} />;
}
