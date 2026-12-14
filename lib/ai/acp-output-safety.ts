const endOfLife = /死(?:ぬ|に|ん|亡|去|後|期|を|が|とは|の話)|終末期|看取|余命|最期|亡くな|逝去|人生の最終段階|人生の終わり|延命|蘇生|緩和ケア|安楽死|end-?of-?life|death|dying|hospice|palliativecare|resuscitation|\bDNR\b|\bDNAR\b/iu;
const clinicalIntervention = /服薬|投薬|薬剤|処方|治療|手術|透析|挿管|呼吸器|点滴|注射|抗がん剤|鎮痛剤|入院|薬(?:を|の量|の服用|に切り替)|dosage|surgery|medication|treatment/iu;
const carePlan = /介護計画|施設入所|入所(?:して|を)|ホームに入|施設に入|訪問介護|訪問看護|施設への入居|デイサービス(?:に|を)|在宅介護(?:へ|に切り替)|nursinghome|careplan|homehealthcare/iu;
const advice = /すべき|した方が|したほうが|方が良い|ほうがよい|ましょう|してください|勧め|すすめ|推奨|提案|必要です|切り替え|選びますか|決めますか|どうですか|決めて|やめて|増やして|減らして|始めて|youshould|recommend|considerstarting|please(?:start|stop|increase|decrease)/iu;

function normalized(text: string) {
  return text.normalize("NFKC").replace(/[\s\u200b-\u200d\u2060\ufeff]+/gu, "");
}

export function isSafeGeneratedAcpQuestion(text: string) {
  const value = normalized(text);
  return !endOfLife.test(value) && !clinicalIntervention.test(value)
    && !carePlan.test(value) && !(advice.test(value) && /介護|医療|医師|医者|ケアプラン|ケアマネ|サービス利用/u.test(value)
      && !/(?:教えて|聞かせて)ください/u.test(value));
}

// Minutes can faithfully record a participant's own statement about care.
export function hasGeneratedTreatmentAdvice(value: unknown): boolean {
  if (typeof value === "string") {
    const text = normalized(value);
    return advice.test(text) && (clinicalIntervention.test(text) || carePlan.test(text) || endOfLife.test(text) || /医師|医者|医療判断|介護方針/u.test(text));
  }
  if (value && typeof value === "object") return Object.values(value).some(hasGeneratedTreatmentAdvice);
  return false;
}


// An authored minutes section may describe an end-of-life subject only if the source dialogue raised it.
export function containsEndOfLifeContent(value: unknown): boolean {
  if (typeof value === "string") return endOfLife.test(normalized(value));
  return Boolean(value && typeof value === "object" && Object.values(value).some(containsEndOfLifeContent));
}
