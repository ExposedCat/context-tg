import { createDebug } from "@grammyjs/debug";
import { initBot } from "./bot.ts";
import { type Database, initDatabase } from "./features/database.ts";
import { APP_ENV } from "./features/env.ts";
import { ensureOpenSearchBackups } from "./features/opensearch-backups.ts";
import { requireVerifiedMessageArchive } from "./features/opensearch-messages.ts";
import {
  createOpenSearchPersistence,
  requireVerifiedStore,
} from "./features/store/persistence.ts";

const [logDebug, logError] = [
  createDebug("app:main:debug"),
  createDebug("app:main:error"),
];

let database: Database;
try {
  if (!APP_ENV.OPENSEARCH_URL)
    throw new Error("Set OPENSEARCH_URL before starting the bot.");
  // Both markers come from verified imports; never start on empty state.
  await requireVerifiedMessageArchive();
  await requireVerifiedStore();
  database = await initDatabase(createOpenSearchPersistence())();
  await ensureOpenSearchBackups();
  logDebug("Database connected successfully");
} catch (error) {
  logError("Failed to connect to database", { error });
  process.exit(1);
}

try {
  const startBot = initBot(APP_ENV.BOT_TOKEN, database);
  await startBot();
} catch (error) {
  logError("Failed to start bot", { error });
  process.exit(1);
}

logDebug("App started successfully");
