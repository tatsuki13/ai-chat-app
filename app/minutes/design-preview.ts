// Fictional content for the development-only /minutes?preview=design screen.
const sampleThemes = [
  {
    id: "current_life_values",
    thought: "朝に庭の草花を眺めることと、家族と食卓を囲む時間を大切にしている。",
    background: "庭の手入れは長く続けてきた楽しみであり、季節の移り変わりを感じられることが喜びになっている。",
    quote: "朝、庭に出て花を見るのが楽しみです。家族とご飯を食べる時間も大事にしています。",
  },
  {
    id: "future_life_continuity",
    thought: "これからも、できる範囲で庭の手入れを続けたいと考えている。",
    background: "自分で世話をすることに張り合いを感じている。",
    quote: "全部できなくなっても、水やりくらいは自分で続けたいですね。",
    condition: "体調に合わせて作業を減らし、負担が大きいところは家族に手伝ってもらいたい。",
  },
  {
    id: "selfhood",
    thought: "日々の過ごし方を自分で選び、自分のペースを保てることを大切にしたい。",
    background: "小さなことでも自分で決められると、普段どおりの自分でいられると感じている。",
    quote: "何を着るかとか、いつ散歩するかとか、小さいことは自分で決めたいです。",
    condition: "支援を受けるときも、先に希望を聞いてから手伝ってほしい。",
  },
  {
    id: "care_support",
    thought: "手助けが必要になったら家族に相談し、必要に応じて外部の支援も利用したい。",
    background: "家族とのつながりを保ちつつ、家族だけに負担をかけたくないという思いがある。",
    quote: "まず家族に相談したいけれど、家族だけで全部やらなくてもいいと思っています。",
    uncertainty: "どのような外部の支援を利用したいかは、まだ具体的には考えていない。",
    tension: "家族にそばにいてほしい思いと、負担をかけたくない思いが同時にある。",
  },
  {
    id: "family_communication",
    thought: "家族には、普段の暮らしを大切にしたいことと、無理をしすぎないでほしいことを伝えておきたい。",
    background: "自分の希望だけでなく、家族自身の生活も大切にしてほしいと考えている。",
    quote: "私のことばかりで無理をしないで、家族にもいつもの生活を大事にしてほしいです。",
    confirmation: "家族がどのように受け止めているか、次の話し合いで確かめたい。",
  },
  {
    id: "proxy_decision_support",
    thought: "自分で判断することが難しくなったときは、まず長女に相談してほしいと考えている。",
    background: "普段から暮らしや希望について話す機会が多く、自分の考えを知っていると感じている。",
    quote: "自分で話せなくなったら、まず娘に聞いてほしいです。普段の私のことをよく知っていますから。",
    confirmation: "長女の意向や、ほかの家族とどのように話し合ってほしいかは、まだ確認していない。",
  },
];

const grounded = (text: string, index: number) => ({ text, sourceUtteranceIds: [`sample-${index}`] });

export const minutesDesignPreview = {
  session: {
    participant_code: "SAMPLE-001",
    condition: null,
    started_at: "2026-12-07T01:00:00Z",
    ended_at: "2026-12-07T01:30:00Z",
  },
  final_minutes: {
    id: "design-sample",
    markdown: "",
    created_at: "2026-12-07T01:30:00Z",
    json: {
      acp_minutes: {
        recordType: "acp_discussion_record",
        title: "これからの暮らしと大切にしたいこと",
        overall_summary: {
          core_values: [
            { text: "庭の草花や家族との食事など、日々の暮らしの中にある楽しみを大切にしている。" },
            { text: "できることを自分で選び、自分のペースで続けていきたいと考えている。" },
          ],
          cross_theme_connections: [{ text: "家族とのつながりを望む一方で、家族に負担をかけたくない思いもあり、今後も話し合っていきたい。" }],
        },
        narratives: Object.fromEntries(sampleThemes.map((theme, index) => [theme.id, {
          currentThought: grounded(theme.thought, index),
          background: grounded(theme.background, index),
          conditions: theme.condition ? [grounded(theme.condition, index)] : [],
          uncertainties: theme.uncertainty ? [{ text: theme.uncertainty }] : [],
          tensions: theme.tension ? [{ text: theme.tension }] : [],
          confirmationNeeded: theme.confirmation ? [{ text: theme.confirmation }] : [],
        }])),
      },
      themes: sampleThemes.map((theme, index) => ({
        theme_id: theme.id,
        aspects: [
          {
            aspect_id: `sample-aspect-${index}`,
            label: "現在の考えと背景",
            completion: "complete",
            responseState: "answered",
            evidence: [{ evidenceUtteranceId: `sample-${index}`, evidenceText: theme.quote, speaker: "elder" }],
          },
          ...(theme.confirmation || theme.uncertainty ? [{
            aspect_id: `sample-followup-${index}`,
            label: theme.confirmation || theme.uncertainty,
            completion: "none",
            responseState: "no_response",
            evidence: [],
          }] : []),
        ],
      })),
    },
  },
};
