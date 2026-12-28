import type { LanguageModel } from 'ai';

/**
 * Stands in for `@ai-sdk/anthropic` and `@ai-sdk/openai` in the snippets (see `paths` in
 * tsconfig.json): the docs need no provider package. `ai` itself is the real one.
 */
export const anthropic = (modelId: string): LanguageModel => modelId;
export const openai = (modelId: string): LanguageModel => modelId;
