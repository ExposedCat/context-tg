import { createDebug } from "@grammyjs/debug";
import type { Database } from "./database.ts";
import { APP_ENV } from "./env.ts";
import {
  getJournaledMessages,
  type RememberedMessagePage,
  readRememberedMessagePage,
} from "./message-journal.ts";
import {
  ensureMessagePayloadIndexes,
  getCollectionPath,
  getThreadScopeMust,
  isMessageMetadata,
  type MessageMetadata,
  type MessageThreadScope,
  type QdrantResponse,
  qdrantRequest,
} from "./messages.ts";
import { readArchiveMessagePage } from "./opensearch-messages.ts";

type LastMessagesContext = {
  database?: Database;
  chatId: number;
  messageId?: number;
  threadId?: MessageThreadScope;
};

type MessageWindowContext = {
  database?: Database;
  chatId: number;
  anchorMessageId: number;
  before: number;
  after: number;
  threadId?: MessageThreadScope;
};

type QdrantScrollPoint = {
  id: string | number;
  payload?: Partial<MessageMetadata>;
};

type QdrantScrollResult = {
  points: QdrantScrollPoint[];
  next_page_offset?: string | number | null;
};

export const MAX_LAST_MESSAGES_COUNT = 300;
const HISTORY_READ_TIMEOUT_MS = 5_000;
const logError = createDebug("app:messages:error");

function clampCount(count: number): number {
  if (!Number.isFinite(count)) {
    return 1;
  }

  return Math.max(1, Math.min(MAX_LAST_MESSAGES_COUNT, Math.floor(count)));
}

function getMessageScopeMust({
  chatId,
  threadId,
}: Pick<LastMessagesContext, "chatId" | "threadId">) {
  return [
    { key: "chat_id", match: { value: chatId } },
    ...getThreadScopeMust(threadId),
  ];
}

function getLastMessagesFilter({
  chatId,
  messageId,
  threadId,
}: LastMessagesContext) {
  return {
    must: [
      ...getMessageScopeMust({ chatId, threadId }),
      ...(messageId !== undefined
        ? [
            {
              key: "message_id",
              range: {
                lte: messageId,
              },
            },
          ]
        : []),
    ],
  };
}

function getMessagesFromScrollResult(
  response: QdrantResponse<QdrantScrollResult>,
): MessageMetadata[] {
  const messages = new Map<number, MessageMetadata>();

  for (const point of response.result.points) {
    const payload = point.payload ?? {};

    if (isMessageMetadata(payload)) {
      messages.set(payload.message_id, payload);
    }
  }

  return [...messages.values()].sort(
    (left, right) => left.message_id - right.message_id,
  );
}

async function readIndexedMessagePage(
  limit: number,
  filter: Record<string, unknown>,
  orderBy?: Record<string, unknown>,
): Promise<MessageMetadata[]> {
  if (!(await ensureMessagePayloadIndexes())) return [];
  const response = await qdrantRequest<QdrantScrollResult>(
    getCollectionPath("/points/scroll"),
    {
      method: "POST",
      body: JSON.stringify({
        limit,
        with_payload: true,
        with_vector: false,
        filter,
        ...(orderBy && { order_by: orderBy }),
      }),
      signal: AbortSignal.timeout(HISTORY_READ_TIMEOUT_MS),
    },
  );
  return getMessagesFromScrollResult(response);
}

async function readMessagePage(
  database: Database | undefined,
  page: RememberedMessagePage,
  filter: Record<string, unknown>,
  orderBy?: Record<string, unknown>,
): Promise<MessageMetadata[]> {
  if (APP_ENV.OPENSEARCH_URL) return readArchiveMessagePage(page);
  const indexed = readIndexedMessagePage(page.limit, filter, orderBy);
  if (!database) return indexed;

  const [remote, local] = await Promise.allSettled([
    indexed,
    readRememberedMessagePage(database, page),
  ]);
  if (local.status === "rejected") throw local.reason;
  if (remote.status === "rejected") {
    if (local.value.length === 0) throw remote.reason;
    logError("Qdrant history unavailable; using remembered SQLite messages", {
      chatId: page.chatId,
      error: remote.reason,
    });
    return local.value.sort(
      (left, right) => left.message_id - right.message_id,
    );
  }

  // SQLite wins for messages recorded there, including deleted messages and
  // edits that have not yet reached Qdrant.
  const recorded = await getJournaledMessages(
    database,
    page.chatId,
    remote.value.map(({ message_id }) => message_id),
  );
  const messages = [
    ...remote.value.filter(({ message_id }) => !recorded.has(message_id)),
    ...local.value,
  ].sort((left, right) => left.message_id - right.message_id);
  return page.afterId === undefined
    ? messages.slice(-page.limit)
    : messages.slice(0, page.limit);
}

export async function readLastMessages(
  count: number,
  context: LastMessagesContext,
): Promise<MessageMetadata[]> {
  const limit = clampCount(count);
  const { database, chatId, threadId, messageId } = context;
  return readMessagePage(
    database,
    { chatId, threadId, maxId: messageId, limit },
    getLastMessagesFilter(context),
    {
      key: "message_id",
      direction: "desc",
      ...(messageId !== undefined ? { start_from: messageId } : {}),
    },
  );
}

export async function readMessageWindow({
  database,
  chatId,
  anchorMessageId,
  before,
  after,
  threadId,
}: MessageWindowContext): Promise<MessageMetadata[]> {
  const beforeCount = Math.max(0, Math.floor(before));
  const afterCount = Math.max(0, Math.floor(after));
  const scope = getMessageScopeMust({ chatId, threadId });
  const previous = readMessagePage(
    database,
    { chatId, threadId, maxId: anchorMessageId, limit: beforeCount + 1 },
    {
      must: [...scope, { key: "message_id", range: { lte: anchorMessageId } }],
    },
    { key: "message_id", direction: "desc", start_from: anchorMessageId },
  );

  if (afterCount === 0) return previous;
  const following = readMessagePage(
    database,
    { chatId, threadId, afterId: anchorMessageId, limit: afterCount },
    {
      must: [...scope, { key: "message_id", range: { gt: anchorMessageId } }],
    },
    { key: "message_id", direction: "asc", start_from: anchorMessageId },
  );
  if (APP_ENV.OPENSEARCH_URL) {
    const [beforePage, afterPage] = await Promise.all([previous, following]);
    return [...beforePage, ...afterPage];
  }
  const [beforePage, afterPage] = await Promise.allSettled([
    previous,
    following,
  ]);
  if (beforePage.status === "rejected") throw beforePage.reason;
  if (afterPage.status === "rejected") {
    if (!database || beforePage.value.length === 0) throw afterPage.reason;
    return beforePage.value;
  }
  return [...beforePage.value, ...afterPage.value];
}

type ChatHistoryScope = Pick<
  LastMessagesContext,
  "database" | "chatId" | "threadId"
>;

export async function readMessagesByIds(
  messageIds: readonly number[],
  context: ChatHistoryScope,
): Promise<MessageMetadata[]> {
  const ids = [...new Set(messageIds)].filter(Number.isFinite);
  if (ids.length === 0) return [];

  return readMessagePage(
    context.database,
    { ...context, ids, limit: ids.length },
    {
      must: [
        ...getMessageScopeMust(context),
        { key: "message_id", match: { any: ids } },
      ],
    },
  );
}

export async function readMediaGroupMessages(
  mediaGroupId: string,
  context: ChatHistoryScope,
): Promise<MessageMetadata[]> {
  return readMessagePage(
    context.database,
    { ...context, mediaGroupId, limit: 10 },
    {
      must: [
        ...getMessageScopeMust(context),
        { key: "media_group_id", match: { value: mediaGroupId } },
      ],
    },
  );
}
