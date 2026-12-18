function getRequiredEnv(name: string): string {
  const value = Bun.env[name];
  if (!value) {
    throw new Error(`${name} is not set`);
  }

  return value;
}

function getOptionalEnv(name: string): string | undefined {
  const value = Bun.env[name];
  return value ? value : undefined;
}

function getRequiredNumberEnv(name: string): number {
  const rawValue = getRequiredEnv(name);
  const value = Number(rawValue);
  if (!Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }

  return value;
}

function getOptionalNumberEnv(name: string): number | undefined {
  const rawValue = getOptionalEnv(name);

  if (rawValue === undefined) {
    return undefined;
  }

  const value = Number(rawValue);
  if (!Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }

  return value;
}

function getPositiveIntegerEnv(name: string, fallback: number): number {
  const value = getOptionalNumberEnv(name) ?? fallback;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return value;
}

export const APP_ENV = {
  BOT_TOKEN: getRequiredEnv("BOT_TOKEN"),
  ADMIN_ID: getRequiredNumberEnv("ADMIN_ID"),
  // Only the one-time state import reads the legacy SQLite database.
  SQLITE_PATH: getOptionalEnv("SQLITE_PATH") ?? "data/context-tg.sqlite",
  MEDIA_CACHE_CHAT_ID: getOptionalNumberEnv("MEDIA_CACHE_CHAT_ID"),
  LLM_BASE_URL: getRequiredEnv("LLM_BASE_URL"),
  LLM_API_KEY: getRequiredEnv("LLM_API_KEY"),
  FALLBACK_LLM_BASE_URL: getOptionalEnv("FALLBACK_LLM_BASE_URL"),
  FALLBACK_LLM_API_KEY: getOptionalEnv("FALLBACK_LLM_API_KEY"),
  LLM_STREAMING: getOptionalEnv("LLM_STREAMING") !== "false",
  LLM_COMPACT_THRESHOLD: getPositiveIntegerEnv(
    "LLM_COMPACT_THRESHOLD",
    100_000,
  ),
  LLM_MAX_USER_INPUT_TOKENS: getPositiveIntegerEnv(
    "LLM_MAX_USER_INPUT_TOKENS",
    5000,
  ),
  LLM_MAX_TOOL_CALLS: getPositiveIntegerEnv("LLM_MAX_TOOL_CALLS", 50),
  FINANCE_MCP_URL:
    getOptionalEnv("FINANCE_MCP_URL") ?? "http://127.0.0.1:8000/mcp",
  HOUSIK_MCP_URL:
    getOptionalEnv("HOUSIK_MCP_URL") ?? "http://127.0.0.1:4828/mcp",
  HOUSIK_WEB_URL:
    getOptionalEnv("HOUSIK_WEB_URL") ??
    "https://housik.mercat-pumpkinseed.ts.net",
  GOOGLE_CALENDAR_CREDENTIALS: getOptionalEnv("GOOGLE_CALENDAR_CREDENTIALS"),
  AWS_ACCESS_KEY_ID: getOptionalEnv("AWS_ACCESS_KEY_ID"),
  AWS_SECRET_ACCESS_KEY: getOptionalEnv("AWS_SECRET_ACCESS_KEY"),
  AWS_REGION: getOptionalEnv("AWS_REGION") ?? "eu-central-1",
  POLLY_VOICE: getOptionalEnv("POLLY_VOICE") ?? "Maxim",
  POLLY_ENGINE: getOptionalEnv("POLLY_ENGINE") ?? "standard",
  KEENABLE_API_KEY: getRequiredEnv("KEENABLE_API_KEY"),
  CLOUDFLARE_ACCOUNT_ID: getRequiredEnv("CLOUDFLARE_ACCOUNT_ID"),
  CLOUDFLARE_API_TOKEN: getRequiredEnv("CLOUDFLARE_API_TOKEN"),
  SEARXNG_URL: getOptionalEnv("SEARXNG_URL") ?? "http://localhost:8080",
  DANBOORU_USERNAME: getOptionalEnv("DANBOORU_USERNAME"),
  DANBOORU_TOKEN: getOptionalEnv("DANBOORU_TOKEN"),
  DANBOORU_API_KEY: getOptionalEnv("DANBOORU_API_KEY"),
  QDRANT_URL: getOptionalEnv("QDRANT_URL"),
  QDRANT_API_KEY: getOptionalEnv("QDRANT_API_KEY"),
  QDRANT_COLLECTION: getOptionalEnv("QDRANT_COLLECTION") ?? "messages",
  OPENSEARCH_URL: getOptionalEnv("OPENSEARCH_URL"),
  OPENSEARCH_AUTHORIZATION: getOptionalEnv("OPENSEARCH_AUTHORIZATION"),
  OPENSEARCH_MESSAGES_INDEX:
    getOptionalEnv("OPENSEARCH_MESSAGES_INDEX") ?? "context-messages-v2",
  OPENSEARCH_STORE_PREFIX:
    getOptionalEnv("OPENSEARCH_STORE_PREFIX") ?? "context-store",
} as const;
