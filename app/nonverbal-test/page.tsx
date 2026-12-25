import { cookies, headers } from "next/headers";
import { isLoopbackHost, nonverbalConfigured, RESEARCHER_COOKIE, validResearcherSession } from "../../lib/server/researcher-auth";
import NonverbalTest from "./nonverbal-test";
export const dynamic = "force-dynamic";
export default async function NonverbalTestPage() {
  const host = (await headers()).get("host") || "";
  let local = false;
  try { local = isLoopbackHost(new URL(`http://${host}`).hostname); } catch {}
  if (!nonverbalConfigured() || !local) return <main style={{ padding: 40 }}><h1>カメラ確認機能は無効です</h1><p>このPCのローカルURLを使用し、NONVERBAL_ENABLED=1 と32文字以上の研究者キーを設定して起動してください。</p></main>;
  const authenticated = validResearcherSession((await cookies()).get(RESEARCHER_COOKIE)?.value, process.env.NONVERBAL_RESEARCHER_KEY!);
  return <NonverbalTest authenticated={authenticated} />;
}
