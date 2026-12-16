export const MAX_AI_MODEL_LENGTH = 128;

export function isValidAiModelId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const model = value.trim();
  return model.length <= MAX_AI_MODEL_LENGTH && /^[A-Za-z0-9._:/][A-Za-z0-9._:/-]*$/.test(model);
}
