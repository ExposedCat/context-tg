import type { ColumnType, Insertable, Selectable } from "kysely";
import type { AgentId } from "./agents/index.ts";
import type { Database } from "./database.ts";

export type ThreadsTable = {
  chat_id: number;
  message_id: number;
  thread_id: number;
  agent_name: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  agent_id: ColumnType<
    AgentId | "tofu" | null,
    AgentId | null | undefined,
    AgentId | null
  >;
  response_id: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
};

export type GuestResponseThreadsTable = {
  chat_id: number;
  response_fingerprint: string;
  trigger_message_id: number;
  thread_id: number;
  agent_id: ColumnType<
    AgentId | null,
    AgentId | null | undefined,
    AgentId | null
  >;
  response_id: string;
  conversation_key: ColumnType<string | null, string | null | undefined>;
  caller_id: ColumnType<number | null, number | null | undefined>;
  content_fingerprint: ColumnType<string | null, string | null | undefined>;
  inline_message_id: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  created_at: ColumnType<string, string | undefined, string>;
  updated_at: ColumnType<string, string | undefined, string>;
};

export type Thread = Selectable<ThreadsTable>;
export type CreateThread = Insertable<ThreadsTable>;
type ThreadKey = Pick<Thread, "chat_id" | "message_id">;
export type GuestThreadLinksTable = ThreadsTable & { conversation_key: string };
type GuestResponseThread = Selectable<GuestResponseThreadsTable>;
type CreateGuestResponseThread = Insertable<GuestResponseThreadsTable>;

export async function getThread(
  database: Database,
  { chat_id, message_id }: ThreadKey,
): Promise<Thread | undefined> {
  return await database
    .selectFrom("threads")
    .selectAll()
    .where("chat_id", "=", chat_id)
    .where("message_id", "=", message_id)
    .executeTakeFirst();
}

export async function getLatestTopicThread(
  database: Database,
  {
    chatId,
    threadId,
    beforeMessageId,
  }: {
    chatId: number;
    threadId: number;
    beforeMessageId: number;
  },
): Promise<Thread | undefined> {
  return await database
    .selectFrom("threads")
    .selectAll()
    .where("chat_id", "=", chatId)
    .where("thread_id", "=", threadId)
    .where("message_id", "<", beforeMessageId)
    .where("response_id", "is not", null)
    .orderBy("message_id", "desc")
    .executeTakeFirst();
}

export async function createThread(
  database: Database,
  thread: CreateThread,
): Promise<Thread> {
  const row = {
    ...thread,
    agent_id: thread.agent_id ?? null,
    agent_name: thread.agent_name ?? null,
    response_id: thread.response_id ?? null,
  };

  await database.insertInto("threads").values(row).execute();

  return row;
}

export async function saveThread(
  database: Database,
  thread: CreateThread,
): Promise<Thread> {
  const row = {
    ...thread,
    agent_id: thread.agent_id ?? null,
    agent_name: thread.agent_name ?? null,
    response_id: thread.response_id ?? null,
  };

  await database
    .insertInto("threads")
    .values(row)
    .onConflict((conflict) =>
      conflict.columns(["chat_id", "message_id"]).doUpdateSet({
        thread_id: row.thread_id,
        agent_id: row.agent_id,
        agent_name: row.agent_name,
        response_id: row.response_id,
      }),
    )
    .execute();

  return row;
}

export async function getUniqueGuestResponseByContent(
  database: Database,
  {
    conversationKey,
    callerId,
    contentFingerprint,
  }: {
    conversationKey: string;
    callerId: number;
    contentFingerprint: string;
  },
): Promise<GuestResponseThread | undefined> {
  const rows = await database
    .selectFrom("guest_response_threads")
    .selectAll()
    .where("conversation_key", "=", conversationKey)
    .where("caller_id", "=", callerId)
    .where("content_fingerprint", "=", contentFingerprint)
    .where("inline_message_id", "is not", null)
    .limit(2)
    .execute();
  return rows.length === 1 ? rows[0] : undefined;
}

export async function getGuestThreadLink(
  database: Database,
  key: ThreadKey & { conversation_key: string },
): Promise<Thread | undefined> {
  return await database
    .selectFrom("guest_thread_links")
    .selectAll()
    .where("conversation_key", "=", key.conversation_key)
    .where("chat_id", "=", key.chat_id)
    .where("message_id", "=", key.message_id)
    .executeTakeFirst();
}

export async function saveGuestThreadLink(
  database: Database,
  thread: CreateThread & { conversation_key: string },
): Promise<Thread> {
  const row = {
    ...thread,
    agent_id: thread.agent_id ?? null,
    agent_name: thread.agent_name ?? null,
    response_id: thread.response_id ?? null,
  };
  await database
    .insertInto("guest_thread_links")
    .values(row)
    .onConflict((conflict) =>
      conflict
        .columns(["conversation_key", "chat_id", "message_id"])
        .doUpdateSet({
          thread_id: row.thread_id,
          agent_id: row.agent_id,
          agent_name: row.agent_name,
          response_id: row.response_id,
        }),
    )
    .execute();
  return row;
}

export async function saveGuestResponseThread(
  database: Database,
  thread: CreateGuestResponseThread,
): Promise<GuestResponseThread> {
  const now = new Date().toISOString();
  const row: GuestResponseThread = {
    ...thread,
    conversation_key: thread.conversation_key ?? null,
    caller_id: thread.caller_id ?? null,
    content_fingerprint: thread.content_fingerprint ?? null,
    agent_id: thread.agent_id ?? null,
    inline_message_id: thread.inline_message_id ?? null,
    created_at: thread.created_at ?? now,
    updated_at: thread.updated_at ?? now,
  };

  await database
    .insertInto("guest_response_threads")
    .values(row)
    .onConflict((conflict) =>
      conflict.columns(["chat_id", "response_fingerprint"]).doUpdateSet({
        trigger_message_id: row.trigger_message_id,
        conversation_key: row.conversation_key,
        caller_id: row.caller_id,
        content_fingerprint: row.content_fingerprint,
        thread_id: row.thread_id,
        agent_id: row.agent_id,
        response_id: row.response_id,
        inline_message_id: row.inline_message_id,
        created_at: row.created_at,
        updated_at: row.updated_at,
      }),
    )
    .execute();

  return row;
}
