import type { JsonSchema } from "./provider";

const text = { type: "string" } as const;
const flag = { type: "boolean" } as const;
const textList = { type: "array", items: text } as const;
const nullable = (schema: JsonSchema): JsonSchema => ({ anyOf: [schema, { type: "null" }] });
const oneOf = (values: readonly string[]): JsonSchema => ({ type: "string", enum: values });
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema =>
  ({ type: "object", additionalProperties: false, properties, required });

const classificationFields = {
  mainSlotId: text, subSlotId: text, relevantMentionPresent: flag, responsePresent: flag,
  specificContentPresent: flag, reasonPresent: flag, conditionPresent: flag, examplePresent: flag,
  ambiguityPresent: flag, conflictPresent: flag,
  responseMeaning: oneOf(["preference_expressed", "explicit_none", "not_considered", "unable_to_verbalize", "declined", "other_response", "unknown"]),
  evidenceType: oneOf(["direct_elder_statement", "elder_confirmation", "caregiver_report_with_elder_confirmation", "caregiver_report_only", "shared_statement", "unknown"]),
  evidenceUtteranceIds: textList,
};

const classificationList: JsonSchema = {
  type: "array", items: object({ ...classificationFields, classificationNote: text }, Object.keys(classificationFields)),
};
export const ollamaSlotClassificationSchema = object({
  classifications: classificationList, unmatchedUtteranceIds: textList,
});

export function ollamaQuestionOutputSchema(input: {
  candidateIds: string[];
  topicId: string;
  evidenceIds: string[];
  classify: boolean;
}): JsonSchema {
  const evidence = input.evidenceIds.length
    ? { type: "array", items: oneOf(input.evidenceIds) } as const
    : textList;
  const none = { type: "null" } as const;
  const nextAction = object({
    type: oneOf(["ask_question", "advance_topic"]),
    current_topic_id: oneOf([input.topicId]),
    selected_slot_id: input.candidateIds.length ? nullable(oneOf(input.candidateIds)) : none,
    question_type: nullable(oneOf(["experience", "values", "perspective"])),
    source_type: nullable(oneOf(input.candidateIds.length ? ["utterance", "both", "slot"] : ["utterance"])),
    evidence_utterance_ids: evidence,
    support_for_utterance_id: input.evidenceIds.length ? nullable(oneOf(input.evidenceIds)) : none,
    transition_phrase: oneOf([""]),
    question: nullable({ type: "string", maxLength: 160 }),
    decision_reason: oneOf(input.candidateIds.length
      ? ["question_generated", "no_useful_question"] : ["question_generated", "no_useful_question", "no_eligible_candidate"]),
    model_reported_reason: { type: "string", maxLength: 100 },
  });

  return object({
    next_action: nextAction,
    ...(input.classify ? { slot_updates: classificationList, unmatchedUtteranceIds: textList } : {}),
  });
}
