/** Supplier capability names; order is the product's transport preference. */
export const MODEL_PROTOCOL_PRIORITY = [
  'anthropic:messages',
  'openai:responses',
  'openai:chat-completions',
] as const;
export type ModelProtocol = (typeof MODEL_PROTOCOL_PRIORITY)[number];

export function parseSupportedProtocols(
  value: unknown,
): ModelProtocol[] | undefined {
  if (!Array.isArray(value) || value.some((p) => typeof p !== 'string'))
    return undefined;
  return MODEL_PROTOCOL_PRIORITY.filter((p) => value.includes(p));
}
