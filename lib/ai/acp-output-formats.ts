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

/** Restrict local classification to the exact topic, sub-slots and evidence
 * supplied by this request. Runtime evidence/consent checks still apply. */
export function ollamaSlotClassificationOutputSchema(input: { topicId: string; subSlotIds: string[]; evidenceIds: string[]; explicitDecisions?: boolean }): JsonSchema {
  if (!input.topicId || !input.subSlotIds.length || !input.evidenceIds.length) throw new Error("classification_schema_scope_missing");
  const evidence = { type: "array", items: oneOf([...new Set(input.evidenceIds)]) } as const;
  return object({
    classifications: { type: "array", items: object({
      ...classificationFields,
      mainSlotId: oneOf([input.topicId]),
      subSlotId: oneOf([...new Set(input.subSlotIds)]),
      evidenceUtteranceIds: evidence,
      classificationNote: text,
    }, Object.keys(classificationFields)) },
    ...(input.explicitDecisions ? { unmatchedByUtteranceId: object(Object.fromEntries([...new Set(input.evidenceIds)].map(id => [id, flag]))) } : { unmatchedUtteranceIds: evidence }),
  });
}

export function ollamaQuestionOutputSchema(input: {
  candidateIds: string[];
  topicId: string;
  evidenceIds: string[];
  supportIds: string[];
  classify: boolean;
}): JsonSchema {
  const evidence = input.evidenceIds.length
    ? { type: "array", items: oneOf(input.evidenceIds) } as const
    : textList;
  const none = { type: "null" } as const;
  const questionType = oneOf(["experience", "values", "perspective"]);
  const fields = {
    current_topic_id: oneOf([input.topicId]),
    support_for_utterance_id: input.supportIds.length ? nullable(oneOf(input.supportIds)) : none,
    transition_phrase: oneOf([""]),
    model_reported_reason: { type: "string", minLength: 1, maxLength: 100 },
  } satisfies Record<string, JsonSchema>;
  const ask = (selected_slot_id: JsonSchema, source_type: JsonSchema) => object({
    type: oneOf(["ask_question"]), ...fields, selected_slot_id, source_type,
    question_type: questionType,
    evidence_utterance_ids: { ...evidence, minItems: 1 },
    question: { type: "string", minLength: 1, maxLength: 160 },
    decision_reason: oneOf(["question_generated"]),
  });
  const advance = object({
    type: oneOf(["advance_topic"]), ...fields, selected_slot_id: none,
    question_type: nullable(questionType), source_type: nullable(oneOf(["utterance", "both", "slot"])),
    evidence_utterance_ids: evidence, question: none,
    decision_reason: oneOf(input.candidateIds.length ? ["no_useful_question"] : ["no_useful_question", "no_eligible_candidate"]),
  });

  return object({
    next_action: { anyOf: [
      ask(none, oneOf(["utterance"])),
      ...(input.candidateIds.length ? [ask(oneOf(input.candidateIds), oneOf(["both", "slot"]))] : []),
      advance,
    ] },
    ...(input.classify ? { slot_updates: classificationList, unmatchedUtteranceIds: textList } : {}),
  });
}
