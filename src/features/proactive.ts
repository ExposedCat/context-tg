import type { Database } from "./database.ts";
import { DEFAULT_INTERVAL_MESSAGE_COUNT } from "./message-intervals.ts";

export type ChatProactiveResponsesTable = {
  chat_id: number;
  message_count: number;
  interval_message_count: number;
  enabled: number;
};

/** Share of completed intervals that actually trigger a proactive reply. */
export const PROACTIVE_TRIGGER_CHANCE = 0.25;

export async function migrateProactiveResponses(database: Database) {
  await database.schema
    .createTable("chat_proactive_responses")
    .ifNotExists()
    .addColumn("chat_id", "integer", (column) => column.primaryKey().notNull())
    .addColumn("message_count", "integer", (column) =>
      column.notNull().defaultTo(0),
    )
    .addColumn("interval_message_count", "integer", (column) =>
      column.notNull().defaultTo(DEFAULT_INTERVAL_MESSAGE_COUNT),
    )
    .addColumn("enabled", "integer", (column) => column.notNull().defaultTo(1))
    .execute();

  try {
    await database.schema
      .alterTable("chat_proactive_responses")
      .addColumn("interval_message_count", "integer", (column) =>
        column.notNull().defaultTo(DEFAULT_INTERVAL_MESSAGE_COUNT),
      )
      .execute();
  } catch {
    // Column already exists on fresh or previously migrated databases.
  }

  try {
    await database.schema
      .alterTable("chat_proactive_responses")
      .addColumn("enabled", "integer", (column) =>
        column.notNull().defaultTo(1),
      )
      .execute();
  } catch {
    // Column already exists on fresh or previously migrated databases.
  }
}
