import { languageOrJapanese } from "../../lib/i18n/language";
import { translateUi } from "../../lib/i18n/dictionary";
export const dynamic = "force-dynamic";
export function GET(request: Request) {
  const language = languageOrJapanese(new URL(request.url).searchParams.get("language"));
  const title = translateUi("研究者用：計測とテーマ別情報", language);
  const waiting = translateUi("ユーザー画面との接続を待っています。ユーザー画面の「研究者ウィンドウを開く」から開いてください。", language);
  return new Response(`<!doctype html><html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head><body style="margin:0;background:#f5f8fa"><p id="researcher-waiting" style="font:16px system-ui;padding:24px">${waiting}</p><div id="researcher-root"></div></body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}
