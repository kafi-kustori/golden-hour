import { z } from 'zod';

export interface Config {
  port: number;
  cityUrl: string;
  cityKey: string;
  databaseUrl: string;
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  llmFallbackModel: string;
}

const optionalText = z.string().optional().default('').transform((s) => s.trim());

const withDefault = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v === undefined || v === '' ? undefined : v), schema);

const schema = z.object({
  PORT: withDefault(z.coerce.number().int().min(1).max(65535).default(9000)),
  CITY_URL: optionalText,
  CITY_KEY: optionalText,
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  LLM_BASE_URL: optionalText,
  LLM_API_KEY: optionalText,
  LLM_MODEL: withDefault(z.string().default('gpt-6-luna')),
  LLM_FALLBACK_MODEL: withDefault(z.string().default('gpt-5.6-luna')),
});

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.parse(env);
  return {
    port: parsed.PORT,
    cityUrl: parsed.CITY_URL,
    cityKey: parsed.CITY_KEY,
    databaseUrl: parsed.DATABASE_URL,
    llmBaseUrl: parsed.LLM_BASE_URL,
    llmApiKey: parsed.LLM_API_KEY,
    llmModel: parsed.LLM_MODEL,
    llmFallbackModel: parsed.LLM_FALLBACK_MODEL,
  };
}
