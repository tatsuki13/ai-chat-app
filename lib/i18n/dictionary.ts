import japaneseUi from "./japanese-ui.json";
import englishUi from "./english-ui.json";
// Display labels only. Never apply this dictionary to conversation or saved facts.
export const ENGLISH: Record<string, string> = {
  ...englishUi,
  "ACP対話支援": "ACP conversation support",
  "ACP対話支援・研究者用": "ACP conversation support · Researcher",
  "カメラ待機中": "Camera standing by",
  "カメラ要確認": "Check camera",
  "カメラ保存中": "Saving camera data",
  "カメラ準備中": "Preparing camera",
  "カメラ計測中": "Camera measurement active",
  "カメラ保存完了": "Camera data saved",
  "今の暮らし": "Life today", "続けたいこと": "What you want to continue", "自分らしさ": "Being yourself", "手助け": "Support", "家族に伝えたいこと": "What you want your family to know", "相談相手": "People to consult",
  "今の生活で大切にしていること": "What matters in your life today", "これからも続けたいこと": "What you want to keep doing", "自分らしく暮らすために大切なこと": "What helps you live as yourself", "手助けが必要になったときの希望": "Preferences when you need support", "家族に伝えておきたいこと": "What you want your family to know", "自分で決められないときに相談してほしい人": "People to consult if you cannot decide for yourself", "自分で決めることが難しくなったときに相談してほしい人": "People to consult if deciding becomes difficult",
  "これからの時間は、『今の暮らし』についてお話しします。": "We will now talk about your life today.",
  "これからの時間は、『続けたいこと』についてお話しします。": "We will now talk about what you want to keep doing.",
  "これからの時間は、『自分らしさ』についてお話しします。": "We will now talk about being yourself.",
  "これからの時間は、『手助け』についてお話しします。": "We will now talk about support in daily life.",
  "これからの時間は、『家族に伝えたいこと』についてお話しします。": "We will now talk about what you want your family to know.",
  "これからの時間は、『相談相手』についてお話しします。": "We will now talk about the people you would like to consult.",
  "普段はどのように一日を過ごしていますか？": "How do you usually spend your day?",
  "今の生活で、これからも続けたいことはありますか？": "Is there anything in your life now that you would like to keep doing?",
  "ご自身にとって、大切にしていることは何ですか？": "What matters to you personally?",
  "今の生活で、誰かに助けてもらっていることはありますか？": "Does anyone help you with anything in your daily life?",
  "普段はなかなか話さないけれど、家族に知っておいてほしいことはありますか？": "Is there anything you do not often talk about that you would like your family to know?",
  "困ったことがあったとき、普段は誰に相談していますか？": "Who do you usually turn to when you have a problem?",
  "これからの暮らしと大切にしたいこと": "Life ahead and what matters to you",
  "本人": "Person", "介護者": "Family member / caregiver", "家族": "Family", "家族・介護者": "Family member / caregiver", "親世代": "Parent generation", "子世代": "Child generation", "不明": "Unknown",
};
const parameterLabels = new Set(["{0}のPCマイク音量", "{0}で「マイクを接続」を押してください", "{0}の接続を確認してください", "{0}原音の音量", "{0}開始閾値", "{0}自動増幅上限", "{0}\nこの話題について、ほかにお話ししたいことはありますか？ {1}", "{0}{1}測定 {2}件 ／ 算出不可 {3}件（表示待ち {4}件を含む）。p95：{5}。"]);
const templates = Object.entries(ENGLISH).filter(([key]) => /\{\d+\}/.test(key)).map(([key, value]) => {
  const parameters: string[] = [];
  const escaped = key.split(/(\{\d+\})/).map(part => {
    if (/^\{\d+\}$/.test(part)) { parameters.push(part); return "([\\s\\S]*?)"; }
    return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }).join("");
  return { key, value, parameters, pattern: new RegExp("^" + escaped + "$") };
});
export function translateUi(text: string, language: "ja" | "en"): string {
  if (!text) return text;
  if (language === "ja") return (japaneseUi as Record<string, string>)[text] ?? text;
  if (ENGLISH[text] !== undefined) return ENGLISH[text];
  const trimmed = text.trim().replace(/\s+/g, " ");
  if (ENGLISH[trimmed] !== undefined) {
    const start = text.match(/^\s*/)?.[0] ?? "", end = text.match(/\s*$/)?.[0] ?? "";
    return start + ENGLISH[trimmed] + end;
  }
  for (const entry of templates) {
    const match = text.match(entry.pattern);
    if (match) return entry.value.replace(/\{\d+\}/g, placeholder => {
      const value = match[entry.parameters.indexOf(placeholder) + 1] ?? "";
      return parameterLabels.has(entry.key) ? translateUi(value, language) : value;
    });
  }
  if (/[／・]/.test(text)) return text.split(/([／・])/).map(part => part === "／" ? " / " : part === "・" ? " · " : translateUi(part, language)).join("");
  return text;
}
export function topicPresentation(topic: { introduction: string; openingQuestion: string }, language: "ja" | "en") {
  return { introduction: translateUi(topic.introduction, language), question: translateUi(topic.openingQuestion, language) };
}
