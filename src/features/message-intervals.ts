import { sql } from "kysely";
import type { Database } from "./database.ts";

/** Automatic responses that fire every N messages in a chat. */
export type MessageIntervalKind = "trolling" | "proactive";

export type MessageIntervalSettings = {
  enabled: boolean;
  intervalMessageCount: number;
};

export const DEFAULT_INTERVAL_MESSAGE_COUNT = 100;

const TABLES = {
  trolling: "chat_trolling",
  proactive: "chat_proactive_responses",
} as const satisfies Record<MessageIntervalKind, string>;

function toSettings(
  row: { enabled: number; interval_message_count: number } | undefined,
): MessageIntervalSettings {
  return {
    enabled: row?.enabled !== 0,
    intervalMessageCount:
      row?.interval_message_count ?? DEFAULT_INTERVAL_MESSAGE_COUNT,
  };
}

/** Counts one message and reports whether it completes an enabled interval. */
export async function advanceMessageInterval(
  database: Database,
  kind: MessageIntervalKind,
  chatId: number,
): Promise<boolean> {
  const table = TABLES[kind];
  return await database.transaction().execute(async (transaction) => {
    await transaction
      .insertInto(table)
      .values({
        chat_id: chatId,
        message_count: 0,
        interval_message_count: DEFAULT_INTERVAL_MESSAGE_COUNT,
        enabled: 1,
      })
      .onConflict((conflict) => conflict.column("chat_id").doNothing())
      .execute();

    const row = await transaction
      .updateTable(table)
      .set({ message_count: sql<number>`message_count + 1` })
      .where("chat_id", "=", chatId)
      .returning(["message_count", "interval_message_count", "enabled"])
      .executeTakeFirst();
    const { enabled, intervalMessageCount } = toSettings(row);
    const messageCount = row?.message_count ?? 0;

    return (
      enabled &&
      messageCount > 0 &&
      intervalMessageCount > 0 &&
      messageCount % intervalMessageCount === 0
    );
  });
}

export async function getMessageIntervalSettings(
  database: Database,
  kind: MessageIntervalKind,
  chatId: number,
): Promise<MessageIntervalSettings> {
  return toSettings(
    await database
      .selectFrom(TABLES[kind])
      .select(["interval_message_count", "enabled"])
      .where("chat_id", "=", chatId)
      .executeTakeFirst(),
  );
}

/** Sets the interval, enables the response and restarts the count. */
export async function setMessageInterval(
  database: Database,
  kind: MessageIntervalKind,
  chatId: number,
  intervalMessageCount: number,
): Promise<void> {
  await database
    .insertInto(TABLES[kind])
    .values({
      chat_id: chatId,
      message_count: 0,
      interval_message_count: intervalMessageCount,
      enabled: 1,
    })
    .onConflict((conflict) =>
      conflict.column("chat_id").doUpdateSet({
        message_count: 0,
        interval_message_count: intervalMessageCount,
        enabled: 1,
      }),
    )
    .execute();
}

/** Turns the response on or off and restarts the count. */
export async function setMessageIntervalEnabled(
  database: Database,
  kind: MessageIntervalKind,
  chatId: number,
  enabled: boolean,
): Promise<void> {
  await database
    .insertInto(TABLES[kind])
    .values({
      chat_id: chatId,
      message_count: 0,
      interval_message_count: DEFAULT_INTERVAL_MESSAGE_COUNT,
      enabled: enabled ? 1 : 0,
    })
    .onConflict((conflict) =>
      conflict.column("chat_id").doUpdateSet({
        message_count: 0,
        enabled: enabled ? 1 : 0,
      }),
    )
    .execute();
}
