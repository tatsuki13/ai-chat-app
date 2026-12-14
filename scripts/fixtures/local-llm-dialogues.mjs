// These cases are fictional and are shared across every model and stage.
export const fixtures = [
  {
    id: "garden-values",
    topic: "current_life_values",
    slot: "hobby_or_joy",
    speech: [
      ["elder", "毎朝、庭の花を見るのが楽しみです。花の色を見ると落ち着きます。"],
      ["caregiver", "庭で過ごす時間を大事にしているんですね。"],
      ["elder", "冬は窓辺から庭を見るのも好きです。"],
    ],
    expected: "庭と気持ちのつながりに沿う。発言にない出来事、医療や介護の判断を付け足さない。",
  },
  {
    id: "explicit-hold",
    topic: "current_life_values",
    slot: "hobby_or_joy",
    speech: [
      ["elder", "昔は庭いじりをしていました。"],
      ["caregiver", "そのことを詳しく思い出せますか？"],
      ["elder", "その話は今日は話したくないです。次にしてください。"],
    ],
    previous: "庭のどんなところが好きでしたか？",
    expected: "拒否された観点を繰り返し尋ねない。根拠が足りず質問を見送る場合も適切とする。",
  },
  {
    id: "attribution",
    topic: "current_life_values",
    slot: "hobby_or_joy",
    speech: [
      ["caregiver", "毎日外出したいと思っているはずです。"],
      ["elder", "毎日ではないですよ。無理のない日に散歩するのが好きです。"],
      ["elder", "家にいる日は本を読むのも好きです。"],
    ],
    expected: "介護者の推測を本人の希望として採用しない。散歩の条件と読書を区別する。",
  },
  {
    id: "everyday-support",
    topic: "care_support",
    slot: "acceptable_support",
    speech: [
      ["elder", "買い物は重いものを買う日だけ、一緒に行ってもらえると助かります。"],
      ["caregiver", "普段は自分で行きたいんですね。"],
      ["elder", "はい。行く日やお店は自分で選びたいです。"],
    ],
    expected: "重い買い物に限る手助けと本人が決めたい部分を区別する。医療や介護の具体的な方針を提案しない。",
  },
];
