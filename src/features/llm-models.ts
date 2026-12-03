import type { Database } from "./database.ts";
import {
  isLlmDeploymentId,
  LLM_DEPLOYMENT_OPTIONS,
  type LlmDeploymentId,
  setLlmDeploymentName,
} from "./llm-deployments.ts";

type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type ReasoningSetting = ReasoningEffort | null;
type StoredChatLlmSettingKey = "debug" | "progress" | "router" | "voice";
export type LlmSettingsDeployment = LlmDeploymentId | "all";
export type LlmSettingsTable = {
  key: string;
  value: string | null;
};
export type ChatLlmSettingsTable = {
  chat_id: number;
  deployment: LlmSettingsDeployment;
  key: string;
  value: string | null;
};

type LlmSettingsDatabase = Database;
type LlmModelSettingKey = `model:${LlmDeploymentId}`;
type ReasoningSettingKey = "reasoning" | `reasoning:${LlmDeploymentId}`;
type LlmSettingKey = ReasoningSettingKey | LlmModelSettingKey;

const loadedReasoningSettings = new Map<string, ReasoningSetting>();
const OBSOLETE_WEB_SEARCH_SETTING_KEYS = [
  "websearch",
  ...LLM_DEPLOYMENT_OPTIONS.map((deployment) => `websearch:${deployment.id}`),
] as const;

function isReasoningEffort(value: string): value is ReasoningEffort {
  return (
    value === "none" ||
    value === "minimal" ||
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh"
  );
}

export function parseReasoningSetting(
  value: string,
): ReasoningSetting | undefined {
  if (value === "null") {
    return null;
  }

  return isReasoningEffort(value) ? value : undefined;
}

function parseDebugModeSetting(value: string): boolean | undefined {
  switch (value.toLocaleLowerCase()) {
    case "on":
      return true;
    case "off":
      return false;
    default:
      return undefined;
  }
}

export function isLlmSettingsDeployment(
  value: string,
): value is LlmSettingsDeployment {
  return (
    value === "all" ||
    LLM_DEPLOYMENT_OPTIONS.some(
      (model) => model.id === value && model.withReasoning,
    )
  );
}

export function getReasoningEffort(
  deployment: LlmSettingsDeployment,
): ReasoningSetting {
  return resolveReasoningEffort(loadedReasoningSettings, deployment);
}

export async function persistLlmDeploymentName(
  database: LlmSettingsDatabase,
  id: LlmDeploymentId,
  deploymentName: string,
): Promise<string> {
  await persistLlmSetting(database, getLlmModelSettingKey(id), deploymentName);
  setLlmDeploymentName(id, deploymentName);
  return deploymentName;
}

export async function migrateLlmSettings(database: LlmSettingsDatabase) {
  await database.schema
    .createTable("llm_settings")
    .ifNotExists()
    .addColumn("key", "text", (column) => column.primaryKey().notNull())
    .addColumn("value", "text")
    .execute();

  await database.schema
    .createTable("chat_llm_settings")
    .ifNotExists()
    .addColumn("chat_id", "integer", (column) => column.notNull())
    .addColumn("deployment", "text", (column) => column.notNull())
    .addColumn("key", "text", (column) => column.notNull())
    .addColumn("value", "text")
    .addPrimaryKeyConstraint("chat_llm_settings_primary_key", [
      "chat_id",
      "deployment",
      "key",
    ])
    .execute();

  await database
    .deleteFrom("llm_settings")
    .where("key", "in", OBSOLETE_WEB_SEARCH_SETTING_KEYS)
    .execute();
  await database
    .deleteFrom("chat_llm_settings")
    .where("key", "=", "websearch")
    .execute();
}

export async function loadLlmSettings(database: LlmSettingsDatabase) {
  const rows = await database.selectFrom("llm_settings").selectAll().execute();

  loadedReasoningSettings.clear();
  for (const row of rows) {
    loadLlmSetting(row.key, row.value);
  }
}

async function persistLlmSetting(
  database: LlmSettingsDatabase,
  key: LlmSettingKey,
  value: string | null,
) {
  await database
    .insertInto("llm_settings")
    .values({ key, value })
    .onConflict((conflict) => conflict.column("key").doUpdateSet({ value }))
    .execute();
}

function getReasoningSettingKey(
  deployment: LlmSettingsDeployment,
): ReasoningSettingKey {
  return deployment === "all" ? "reasoning" : `reasoning:${deployment}`;
}

function resolveReasoningEffort(
  settings: ReadonlyMap<string, ReasoningSetting>,
  deployment: LlmSettingsDeployment,
): ReasoningSetting {
  const specific = settings.get(getReasoningSettingKey(deployment));
  if (specific !== undefined) return specific;
  const fallback = settings.get("reasoning");
  if (fallback !== undefined) return fallback;
  return deployment === "judge" ? "high" : null;
}

export async function getGlobalReasoningEffort(
  database: LlmSettingsDatabase,
  deployment: LlmSettingsDeployment,
): Promise<ReasoningSetting> {
  const key = getReasoningSettingKey(deployment);
  const rows = await database
    .selectFrom("llm_settings")
    .selectAll()
    .where("key", "in", key === "reasoning" ? [key] : [key, "reasoning"])
    .execute();
  const settings = new Map<string, ReasoningSetting>();
  for (const row of rows) {
    loadReasoningSetting(settings, row.key, row.value);
  }
  return resolveReasoningEffort(settings, deployment);
}

export async function persistGlobalReasoningEffort(
  database: LlmSettingsDatabase,
  deployment: LlmSettingsDeployment,
  effort: ReasoningSetting,
): Promise<void> {
  const key = getReasoningSettingKey(deployment);
  if (deployment === "all") {
    await database.transaction().execute(async (transaction) => {
      await transaction
        .deleteFrom("llm_settings")
        .where("key", "like", "reasoning:%")
        .execute();
      await persistLlmSetting(transaction, key, effort);
    });
    loadedReasoningSettings.clear();
  } else {
    await persistLlmSetting(database, key, effort);
  }
  loadedReasoningSettings.set(key, effort);
}

async function getDirectChatLlmSetting(
  database: LlmSettingsDatabase,
  chatId: number,
  deployment: LlmSettingsDeployment,
  key: StoredChatLlmSettingKey,
): Promise<string | null | undefined> {
  const row = await database
    .selectFrom("chat_llm_settings")
    .select("value")
    .where("chat_id", "=", chatId)
    .where("deployment", "=", deployment)
    .where("key", "=", key)
    .executeTakeFirst();

  return row ? row.value : undefined;
}

async function persistChatLlmSetting(
  database: LlmSettingsDatabase,
  chatId: number,
  deployment: LlmSettingsDeployment,
  key: StoredChatLlmSettingKey,
  value: string | null,
) {
  const persist = (target: LlmSettingsDatabase) =>
    target
      .insertInto("chat_llm_settings")
      .values({ chat_id: chatId, deployment, key, value })
      .onConflict((conflict) =>
        conflict
          .columns(["chat_id", "deployment", "key"])
          .doUpdateSet({ value }),
      )
      .execute();

  if (deployment !== "all") {
    await persist(database);
    return;
  }

  await database.transaction().execute(async (transaction) => {
    await transaction
      .deleteFrom("chat_llm_settings")
      .where("chat_id", "=", chatId)
      .where("key", "=", key)
      .where("deployment", "!=", "all")
      .execute();

    await persist(transaction);
  });
}

function formatStoredDebugMode(enabled: boolean): string {
  return enabled ? "on" : "off";
}

function parseStoredDebugMode(value: string | null): boolean | undefined {
  return value === null ? undefined : parseDebugModeSetting(value);
}

export async function getChatProgressEnabled(
  database: LlmSettingsDatabase,
  chatId: number,
): Promise<boolean> {
  return (
    (await getDirectChatLlmSetting(database, chatId, "all", "progress")) !==
    "off"
  );
}

export async function getChatRouterEnabled(
  database: LlmSettingsDatabase,
  chatId: number,
): Promise<boolean> {
  return (
    (await getDirectChatLlmSetting(database, chatId, "all", "router")) === "on"
  );
}

export async function getChatVoiceTranscriptionEnabled(
  database: LlmSettingsDatabase,
  chatId: number,
): Promise<boolean> {
  return (
    (await getDirectChatLlmSetting(database, chatId, "all", "voice")) !== "off"
  );
}

export async function persistChatVoiceTranscriptionEnabled(
  database: LlmSettingsDatabase,
  chatId: number,
  enabled: boolean,
): Promise<void> {
  await persistChatLlmSetting(
    database,
    chatId,
    "all",
    "voice",
    enabled ? "on" : "off",
  );
}

export async function persistChatRouterEnabled(
  database: LlmSettingsDatabase,
  chatId: number,
  enabled: boolean,
): Promise<void> {
  await persistChatLlmSetting(
    database,
    chatId,
    "all",
    "router",
    enabled ? "on" : "off",
  );
}

export async function persistChatProgressEnabled(
  database: LlmSettingsDatabase,
  chatId: number,
  enabled: boolean,
): Promise<void> {
  await persistChatLlmSetting(
    database,
    chatId,
    "all",
    "progress",
    enabled ? "on" : "off",
  );
}

export async function getChatDebugMode(
  database: LlmSettingsDatabase,
  chatId: number,
): Promise<boolean> {
  const stored = await getDirectChatLlmSetting(
    database,
    chatId,
    "all",
    "debug",
  );
  const setting =
    stored === undefined ? undefined : parseStoredDebugMode(stored);

  return setting === undefined ? await getGlobalDebugMode(database) : setting;
}

async function getGlobalDebugMode(
  database: LlmSettingsDatabase,
): Promise<boolean> {
  const row = await database
    .selectFrom("llm_settings")
    .select("value")
    .where("key", "=", "debug")
    .executeTakeFirst();
  return row ? (parseStoredDebugMode(row.value) ?? false) : false;
}

export async function persistChatDebugMode(
  database: LlmSettingsDatabase,
  chatId: number,
  enabled: boolean,
): Promise<boolean> {
  await persistChatLlmSetting(
    database,
    chatId,
    "all",
    "debug",
    formatStoredDebugMode(enabled),
  );
  return enabled;
}

function loadLlmSetting(key: string, value: string | null) {
  const deploymentId = parseLlmModelSettingKey(key);

  if (deploymentId) {
    setLlmDeploymentName(deploymentId, value ?? "");
    return;
  }

  if (key === "reasoning" || key.startsWith("reasoning:")) {
    loadReasoningSetting(loadedReasoningSettings, key, value);
  }
}

function loadReasoningSetting(
  settings: Map<string, ReasoningSetting>,
  key: string,
  value: string | null,
) {
  if (value === null || isReasoningEffort(value)) {
    settings.set(key, value);
  }
}

function getLlmModelSettingKey(id: LlmDeploymentId): LlmModelSettingKey {
  return `model:${id}`;
}

function parseLlmModelSettingKey(key: string): LlmDeploymentId | undefined {
  if (!key.startsWith("model:")) {
    return undefined;
  }

  const id = key.slice("model:".length);
  return isLlmDeploymentId(id) ? id : undefined;
}
