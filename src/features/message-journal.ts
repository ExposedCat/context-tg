import type { Database } from "./database.ts";
import { APP_ENV } from "./env.ts";
import type { MessageMetadata, MessageThreadScope } from "./messages.ts";
import { getArchiveMessage } from "./opensearch-messages.ts";

export type MessageJournalTable = {
  chat_id: number;
  message_id: number;
  edit_date: number;
  observed_at: number;
  revision: string;
  payload: string | null;
  next_attempt_at: number | null;
  from_reply: number;
};

export async function saveMessageForIndexing(
  database: Database,
  chatId: number,
  messageId: number,
  message: MessageMetadata | null,
  editDate: number,
  fromReply: boolean,
  observedAt = Date.now() * 1_000,
): Promise<boolean> {
  const row: MessageJournalTable = {
    chat_id: chatId,
    message_id: messageId,
    edit_date: editDate,
    observed_at: observedAt,
    revision: crypto.randomUUID(),
    payload: message ? JSON.stringify(message) : null,
    next_attempt_at: Date.now(),
    from_reply: fromReply ? 1 : 0,
  };
  const result = await database
    .insertInto("message_journal")
    .values(row)
    .onConflict((conflict) => {
      const key = conflict.columns(["chat_id", "message_id"]);
      if (fromReply) return key.doNothing();
      const replace = key.doUpdateSet(row);
      if (!message) return replace;
      return replace
        .where("message_journal.payload", "is not", null)
        .where(({ ref, or, and, eb }) =>
          or([
            eb("message_journal.edit_date", "<", editDate),
            and([
              eb("message_journal.edit_date", "=", editDate),
              eb("message_journal.observed_at", "<=", observedAt),
              eb("message_journal.payload", "!=", ref("excluded.payload")),
            ]),
          ]),
        );
    })
    .executeTakeFirst();
  return result.numInsertedOrUpdatedRows === 1n;
}

export function getPendingMessageIndex(
  database: Database,
  chatId: number,
  messageId: number,
) {
  return database
    .selectFrom("message_journal")
    .selectAll()
    .where("chat_id", "=", chatId)
    .where("message_id", "=", messageId)
    .where("next_attempt_at", "is not", null)
    .executeTakeFirst();
}

export async function getRememberedMessage(
  database: Database,
  chatId: number,
  messageId: number,
): Promise<MessageMetadata | undefined> {
  if (APP_ENV.OPENSEARCH_URL) return getArchiveMessage(chatId, messageId);
  const row = await database
    .selectFrom("message_journal")
    .select("payload")
    .where("chat_id", "=", chatId)
    .where("message_id", "=", messageId)
    .executeTakeFirst();
  return row?.payload
    ? (JSON.parse(row.payload) as MessageMetadata)
    : undefined;
}

// Rewrites a stored message unless a newer revision arrived meanwhile, and
// marks it for reindexing.
export async function updateRememberedMessage(
  database: Database,
  chatId: number,
  messageId: number,
  update: (message: MessageMetadata) => MessageMetadata | undefined,
): Promise<boolean> {
  const row = await database
    .selectFrom("message_journal")
    .select(["payload", "revision", "observed_at"])
    .where("chat_id", "=", chatId)
    .where("message_id", "=", messageId)
    .executeTakeFirst();
  const next = row?.payload
    ? update(JSON.parse(row.payload) as MessageMetadata)
    : undefined;
  if (!row || !next) return false;

  const result = await database
    .updateTable("message_journal")
    .set({
      payload: JSON.stringify(next),
      revision: crypto.randomUUID(),
      observed_at: Math.max(row.observed_at + 1, Date.now() * 1_000),
      next_attempt_at: Date.now(),
    })
    .where("chat_id", "=", chatId)
    .where("message_id", "=", messageId)
    .where("revision", "=", row.revision)
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}

export type RememberedMessagePage = {
  chatId: number;
  threadId?: MessageThreadScope;
  maxId?: number;
  afterId?: number;
  ids?: number[];
  mediaGroupId?: string;
  limit: number;
};

export async function readRememberedMessagePage(
  database: Database,
  {
    chatId,
    threadId,
    maxId,
    afterId,
    ids,
    mediaGroupId,
    limit,
  }: RememberedMessagePage,
): Promise<MessageMetadata[]> {
  let query = database
    .selectFrom("message_journal")
    .select("payload")
    .where("chat_id", "=", chatId)
    .where("payload", "is not", null);
  if (maxId !== undefined) query = query.where("message_id", "<=", maxId);
  if (afterId !== undefined) query = query.where("message_id", ">", afterId);
  if (ids !== undefined) query = query.where("message_id", "in", ids);
  const rows = await query
    .orderBy("message_id", afterId === undefined ? "desc" : "asc")
    .execute();
  return rows
    .flatMap(({ payload }) =>
      payload ? [JSON.parse(payload) as MessageMetadata] : [],
    )
    .filter(
      (message) =>
        (threadId === undefined || (message.thread_id ?? null) === threadId) &&
        (mediaGroupId === undefined || message.media_group_id === mediaGroupId),
    )
    .slice(0, limit);
}

export async function getJournaledMessages(
  database: Database,
  chatId: number,
  messageIds: number[],
): Promise<Map<number, string | null>> {
  if (messageIds.length === 0) return new Map();
  const rows = await database
    .selectFrom("message_journal")
    .select(["message_id", "payload"])
    .where("chat_id", "=", chatId)
    .where("message_id", "in", messageIds)
    .execute();
  return new Map(rows.map(({ message_id, payload }) => [message_id, payload]));
}

export function getDueMessageIndexes(database: Database, limit: number) {
  return database
    .selectFrom("message_journal")
    .select(["chat_id", "message_id"])
    .where("next_attempt_at", "<=", Date.now())
    .orderBy("next_attempt_at")
    .limit(limit)
    .execute();
}

export async function setMessageIndexRetry(
  database: Database,
  row: MessageJournalTable,
  nextAttemptAt: number | null,
): Promise<boolean> {
  const result = await database
    .updateTable("message_journal")
    .set({ next_attempt_at: nextAttemptAt })
    .where("chat_id", "=", row.chat_id)
    .where("message_id", "=", row.message_id)
    .where("revision", "=", row.revision)
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}
