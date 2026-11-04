import { z } from "zod";

const snowflake = z.string().regex(/^\d{17,20}$/);
const optional = (value: string | undefined) => value?.trim() || undefined;
const url = z.string().url().refine((value) => {
  const parsed = new URL(value);
  return ["http:", "https:"].includes(parsed.protocol) &&
    !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
}, "Expected an HTTP API root without credentials, query or fragment");

export interface ModelConfig {
  baseUrl: string;
  apiKey?: string;
  model: string;
  effort?: string;
}

export class ConfigError extends Error {}

function setting<T>(name: string, schema: z.ZodType<T>, value: string | undefined): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ConfigError(`Set a valid ${name}`);
  return result.data;
}

function readModel(env: NodeJS.ProcessEnv, prefix: "LLM" | "EMBEDDING"): ModelConfig | undefined {
  const baseUrl = optional(env[`${prefix}_BASE_URL`]);
  const apiKey = optional(env[`${prefix}_API_KEY`]);
  const model = optional(env[`${prefix}_MODEL`]);
  const effort = optional(env[`${prefix}_EFFORT`]);
  if (!baseUrl && !model && !apiKey && !effort) return undefined;
  if (!baseUrl || !model || !url.safeParse(baseUrl).success) {
    throw new ConfigError(`Set valid ${prefix}_BASE_URL and ${prefix}_MODEL`);
  }
  return { baseUrl, apiKey, model, effort };
}

export function databaseUrl(env = process.env): string {
  const value = optional(env.DATABASE_URL);
  const parsed = value ? URL.parse(value) : null;
  if (!value || !parsed || !["postgres:", "postgresql:"].includes(parsed.protocol) ||
      !value.includes("://") || parsed.pathname.length < 2 || parsed.hash) {
    throw new ConfigError("Set DATABASE_URL to a PostgreSQL URL with a database name");
  }
  return value;
}

export function discordCredentials(env = process.env) {
  const token = optional(env.DISCORD_TOKEN);
  if (!token) throw new ConfigError("Set DISCORD_TOKEN");
  return {
    token,
    applicationId: setting("DISCORD_APPLICATION_ID", snowflake.optional(), optional(env.DISCORD_APPLICATION_ID)),
    testGuildId: setting("DISCORD_TEST_GUILD_ID", snowflake.optional(), optional(env.DISCORD_TEST_GUILD_ID)),
  };
}

export function loadConfig(env = process.env) {
  const llm = readModel(env, "LLM");
  if (!llm) throw new ConfigError("Set LLM_BASE_URL and LLM_MODEL");
  return {
    discord: discordCredentials(env),
    databaseUrl: databaseUrl(env),
    llm,
    embedding: readModel(env, "EMBEDDING"),
    searxngUrl: setting("SEARXNG_URL", url.optional(), optional(env.SEARXNG_URL)),
    privacyPolicyUrl: setting("PRIVACY_POLICY_URL", url.optional(), optional(env.PRIVACY_POLICY_URL)),
    ocrEnabled: setting("OCR_ENABLED", z.enum(["true", "false"]).optional(), optional(env.OCR_ENABLED)) !== "false",
    spoolDir: optional(env.SPOOL_DIR) ?? ".state/inbox",
  };
}
