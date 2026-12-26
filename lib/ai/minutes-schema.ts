import type { JsonSchema } from "./provider";
import type { ACPMinutesLLMInput } from "../acp-mvp";

// Scope each generated sentence to an existing aspect and its actual evidence IDs.
export function groundedMinutesSchema(schema: JsonSchema, input: ACPMinutesLLMInput, themeId?: string): JsonSchema {
  const themes = input.themes.filter(theme => !themeId || theme.theme_id === themeId);
  const aspects = themes.flatMap(theme => theme.aspects);
  const ids = [...new Set(aspects.flatMap(aspect => aspect.evidence.map(e => e.sourceUtteranceId).filter((id): id is string => Boolean(id))))];
  if (schema.type === "object" && schema.properties?.sourceUtteranceIds && schema.properties.text) {
    return { ...schema, properties: { ...schema.properties, text: { type: "string", minLength: 1 },
      sourceUtteranceIds: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: ids } },
      sourceAspectIds: { type: "array", uniqueItems: true, items: { type: "string", enum: [...new Set(aspects.map(aspect => aspect.aspect_id))] } },
    } };
  }
  return { ...schema,
    ...(schema.properties ? { properties: Object.fromEntries(Object.entries(schema.properties).map(([key, child]) =>
      [key, groundedMinutesSchema(child, input, input.themes.some(theme => theme.theme_id === key) ? key : themeId)])) } : {}),
    ...(schema.items ? { items: groundedMinutesSchema(schema.items, input, themeId) } : {}),
    ...(schema.anyOf ? { anyOf: schema.anyOf.map(child => groundedMinutesSchema(child, input, themeId)) } : {}),
  };
}
