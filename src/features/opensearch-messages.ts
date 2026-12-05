import { delay } from "../utils/async.ts";
import { APP_ENV } from "./env.ts";
import { stripRichMessageImages } from "./images.ts";
import type {
  MessageJournalTable,
  RememberedMessagePage,
} from "./message-journal.ts";
import type {
  MessageMediaTypeFilter,
  MessageMetadata,
  MessageSearchOptions,
  MessageThreadScope,
} from "./messages.ts";
import { getImageMimeTypeFromFilename } from "./telegram-message-content.ts";

export const MESSAGE_VECTOR_DIMENSIONS = 768;
export const ARCHIVE_MIGRATION_ID = "archive:verified-v1";
export const ARCHIVE_MEDIA_TYPES = [
  "image",
  "video",
  "voice",
  "audio",
  "document",
  "sticker",
  "animation",
] as const;
export type ArchiveMediaType = (typeof ARCHIVE_MEDIA_TYPES)[number];

const KNN_MIN_CANDIDATES = 500;
const IMAGE_MIME_PREFIX = "image/";

type SearchClause = Record<string, unknown>;
type Hit<T> = { _id: string; _source: T };
type SearchResponse<T> = {
  hits: { hits: Hit<T>[] };
  timed_out: boolean;
};

export type ArchiveMessage = {
  record_type: "message";
  chat_id: number;
  message_id: number;
  deleted: boolean;
  message?: MessageMetadata;
  literal?: string;
  media_types?: ArchiveMediaType[];
  has_caption_text?: boolean;
  legacy_photo_recovery_status?: "unavailable";
  vector?: number[];
  revision?: string;
  edit_date?: number;
  observed_at?: number;
  legacy_id?: string;
  embedding_due_at?: number;
};

const indexName = encodeURIComponent(APP_ENV.OPENSEARCH_MESSAGES_INDEX);

export async function archiveRequest<T>(
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
): Promise<T> {
  const url = APP_ENV.OPENSEARCH_URL;
  if (!url)
    throw new Error("OPENSEARCH_URL is required for the message archive.");
  const response = await fetch(`${url.replace(/\/+$/, "")}${path}`, {
    method,
    headers: {
      "content-type": path.startsWith("/_bulk")
        ? "application/x-ndjson"
        : "application/json",
      ...(APP_ENV.OPENSEARCH_AUTHORIZATION
        ? { authorization: APP_ENV.OPENSEARCH_AUTHORIZATION }
        : {}),
    },
    body: path.startsWith("/_bulk")
      ? String(body)
      : body === undefined
        ? undefined
        : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const result = await response.json();
  if (!response.ok) {
    throw Object.assign(
      new Error(
        `OpenSearch ${method} ${path} failed (${response.status}): ${result.error?.type ?? "unknown error"}`,
      ),
      {
        status: response.status,
        type: result.error?.type,
      },
    );
  }
  return result as T;
}

export function archivePath(suffix = ""): string {
  return `/${indexName}${suffix}`;
}

export function archiveMessageId(chatId: number, messageId: number): string {
  return `message:${chatId}:${messageId}`;
}

/**
 * Requires the import verification marker. Waits while OpenSearch is starting
 * or unreachable, but fails at once when it answers without the marker.
 */
export async function requireVerifiedMessageArchive(
  attempts = 60,
  retryDelayMs = 2_000,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    let result: { _source: { verified?: boolean } };
    try {
      result = await archiveRequest(
        archivePath(`/_doc/${ARCHIVE_MIGRATION_ID}`),
      );
    } catch (error) {
      const status =
        error && typeof error === "object" && "status" in error
          ? Number(error.status)
          : undefined;
      if (attempt >= attempts || (status !== undefined && status < 500))
        throw error;
      await delay(retryDelayMs);
      continue;
    }
    if (result._source.verified !== true)
      throw new Error("Message archive migration has not been verified.");
    return;
  }
}

export async function getArchiveMessage(
  chatId: number,
  messageId: number,
): Promise<MessageMetadata | undefined> {
  try {
    const result = await archiveRequest<{ _source: ArchiveMessage }>(
      archivePath(`/_doc/${archiveMessageId(chatId, messageId)}`),
    );
    return result._source.deleted ? undefined : result._source.message;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "status" in error &&
      error.status === 404 &&
      "type" in error &&
      error.type === undefined
    )
      return undefined;
    throw error;
  }
}

const long = { type: "long" };
const keyword = { type: "keyword" };

export function messageArchiveMapping() {
  return {
    settings: {
      "index.knn": true,
      "index.codec": "best_compression",
      // A single node cannot host replicas.
      "index.number_of_replicas": 0,
      analysis: {
        filter: {
          russian_stop: { type: "stop", stopwords: "_russian_" },
          english_stop: { type: "stop", stopwords: "_english_" },
          russian_stemmer: { type: "stemmer", language: "russian" },
          english_stemmer: { type: "stemmer", language: "english" },
        },
        analyzer: {
          ru_en: {
            type: "custom",
            tokenizer: "standard",
            filter: [
              "lowercase",
              "russian_stop",
              "english_stop",
              "russian_stemmer",
              "english_stemmer",
            ],
          },
        },
      },
    },
    mappings: {
      dynamic: false,
      properties: {
        record_type: keyword,
        import_run: keyword,
        chat_id: long,
        message_id: long,
        deleted: { type: "boolean" },
        embedding_due_at: long,
        literal: { type: "wildcard" },
        media_types: keyword,
        has_caption_text: { type: "boolean" },
        legacy_photo_recovery_status: keyword,
        vector: {
          type: "knn_vector",
          dimension: MESSAGE_VECTOR_DIMENSIONS,
          method: {
            name: "hnsw",
            engine: "lucene",
            space_type: "cosinesimil",
            parameters: { m: 32, ef_construction: 256 },
          },
        },
        message: {
          properties: {
            text: {
              type: "text",
              fields: {
                search: { type: "text", analyzer: "ru_en" },
              },
            },
            date_timestamp: long,
            sender_id: long,
            sender_name: { type: "text" },
            sent_by_agent: { type: "boolean" },
            type: keyword,
            thread_id: long,
            reply_to_message_id: long,
            media_group_id: keyword,
            media: { properties: { type: keyword, file_unique_id: keyword } },
            forward_origin: {
              properties: {
                type: keyword,
                sender_user: { properties: { id: long } },
                sender_chat: { properties: { id: long } },
                chat: { properties: { id: long } },
              },
            },
          },
        },
      },
    },
  };
}

function normalizedText(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

function addMappedMediaType(
  types: Set<ArchiveMediaType>,
  rawType: string | undefined,
): void {
  switch (rawType) {
    case "photo":
    case "live_photo":
    case "image":
      types.add("image");
      break;
    case "video":
    case "video_note":
      types.add("video");
      break;
    case "voice":
      types.add("voice");
      break;
    case "audio":
      types.add("audio");
      break;
    case "document":
      types.add("document");
      break;
    case "sticker":
      types.add("sticker");
      break;
    case "animation":
      types.add("animation");
      break;
  }
}

export function extractArchiveMediaTypes(
  message: MessageMetadata,
): ArchiveMediaType[] {
  const types = new Set<ArchiveMediaType>();
  for (const item of message.media ?? []) {
    addMappedMediaType(types, item.type);
    if (item.type === "document") {
      const mime = (
        item.mime_type ?? getImageMimeTypeFromFilename(item.name)
      )?.toLocaleLowerCase();
      if (
        mime?.startsWith(IMAGE_MIME_PREFIX) ||
        item.reference?.includes("tg://document?id=") ||
        item.reference?.includes("tg://photo?id=")
      ) {
        types.add("image");
      }
    }
  }
  addMappedMediaType(types, message.type);
  const text = message.text ?? "";
  if (/tg:\/\/photo\?id=/i.test(text)) types.add("image");
  if (/tg:\/\/document\?id=/i.test(text)) {
    types.add("image");
    types.add("document");
  }
  if (message.type === undefined) {
    if (/\[photo attachment\]/i.test(text)) types.add("image");
    if (/\[video(?: note)?(?:\s+[^\]]+)?\]/i.test(text)) types.add("video");
    if (/\[voice(?:\s+[^\]]+)?\]/i.test(text)) types.add("voice");
    if (/\[audio(?:\s+[^\]]+)?\]/i.test(text)) types.add("audio");
    if (/\[sticker(?:\s+[^\]]+)?\]/i.test(text)) types.add("sticker");
    if (/\[animation(?:\s+[^\]]+)?\]/i.test(text)) types.add("animation");
    if (/\[document(?:\s+[^\]]+)?\]/i.test(text)) types.add("document");
  }
  return [...types];
}

export function messageHasCaptionText(message: MessageMetadata): boolean {
  const cleaned = stripRichMessageImages(message.text ?? "")
    .replace(/^Forwarded from "[^"\n]*"\s*/i, "")
    .replace(/\[photo attachment\]/gi, "")
    .trim();
  return cleaned.length > 0;
}

export function archiveMessage(
  chatId: number,
  messageId: number,
  message: MessageMetadata | null,
): ArchiveMessage {
  const mediaTypes = message ? extractArchiveMediaTypes(message) : [];
  return {
    record_type: "message",
    chat_id: chatId,
    message_id: messageId,
    deleted: message === null,
    ...(message && {
      message,
      literal: normalizedText(message.text),
      has_caption_text: messageHasCaptionText(message),
      ...(mediaTypes.length > 0 && { media_types: mediaTypes }),
    }),
  };
}

const publishRevisionScript = `
  if (ctx.op != 'create') {
    if (params.from_reply || ctx._source.revision == params.doc.revision ||
        (ctx._source.deleted && !params.doc.deleted) ||
        (ctx._source.revision != null && !params.doc.deleted &&
          (ctx._source.edit_date > params.doc.edit_date ||
           (ctx._source.edit_date == params.doc.edit_date &&
            ctx._source.observed_at >= params.doc.observed_at)))) {
      ctx.op = 'noop';
      return;
    }
    if (!params.doc.deleted && ctx._source.message != null && ctx._source.message.sent_by_agent == true) {
      params.doc.message.sent_by_agent = true;
    }
  }
  ctx._source.clear();
  ctx._source.putAll(params.doc);
`;

export async function publishMessageRevision(
  row: MessageJournalTable,
): Promise<void> {
  const payload =
    row.payload === null ? null : (JSON.parse(row.payload) as MessageMetadata);
  const doc = {
    ...archiveMessage(row.chat_id, row.message_id, payload),
    revision: row.revision,
    edit_date: row.edit_date,
    observed_at: row.observed_at,
  };
  await archiveRequest(
    archivePath(
      `/_update/${archiveMessageId(row.chat_id, row.message_id)}?retry_on_conflict=5&refresh=wait_for`,
    ),
    {
      scripted_upsert: true,
      upsert: {},
      script: {
        source: publishRevisionScript,
        params: { doc, from_reply: row.from_reply === 1 },
      },
    },
  );
}

export async function attachMessageVector(
  row: MessageJournalTable,
  vector: number[],
): Promise<void> {
  await archiveRequest(
    archivePath(
      `/_update/${archiveMessageId(row.chat_id, row.message_id)}?retry_on_conflict=5&refresh=wait_for`,
    ),
    {
      script: {
        source:
          "if (ctx._source.revision == params.revision && !ctx._source.deleted) { ctx._source.vector = params.vector; ctx._source.remove('embedding_due_at') } else { ctx.op = 'noop' }",
        params: { revision: row.revision, vector },
      },
    },
  );
}

const embedImportedScript = `
  if (ctx._source.revision != params.revision || ctx._source.embedding_due_at == null) {
    ctx.op = 'noop';
  } else if (params.vector == null) {
    ctx._source.embedding_due_at = params.retry_at;
  } else {
    ctx._source.vector = params.vector;
    ctx._source.remove('embedding_due_at');
  }
`;

/**
 * Embeds imported messages whose stored vector is missing or incompatible.
 * Returns how many were due in this batch and how many received a vector.
 */
export async function embedImportedMessages(
  limit: number,
  embed: (
    messages: MessageMetadata[],
  ) => Promise<readonly (number[] | undefined)[]>,
  retryDelay: number,
): Promise<{ due: number; embedded: number }> {
  const result = await archiveRequest<SearchResponse<ArchiveMessage>>(
    archivePath("/_search?allow_partial_search_results=false"),
    {
      size: limit,
      sort: [{ embedding_due_at: "asc" }],
      _source: { includes: ["revision", "message"] },
      query: {
        bool: {
          filter: [
            { term: { record_type: "message" } },
            { range: { embedding_due_at: { lte: Date.now() } } },
          ],
        },
      },
    },
  );
  if (result.timed_out)
    throw new Error("OpenSearch embedding queue query timed out.");
  const jobs = result.hits.hits.map(({ _id, _source }) => {
    if (!_source.revision || !_source.message)
      throw new Error(`Invalid embedding job: ${_id}`);
    return { id: _id, revision: _source.revision, message: _source.message };
  });
  if (jobs.length === 0) return { due: 0, embedded: 0 };

  const vectors = await embed(jobs.map(({ message }) => message));
  const retryAt = Date.now() + retryDelay;
  const lines = jobs.flatMap(({ id, revision }, index) => [
    JSON.stringify({
      update: {
        _index: APP_ENV.OPENSEARCH_MESSAGES_INDEX,
        _id: id,
        retry_on_conflict: 5,
      },
    }),
    JSON.stringify({
      script: {
        source: embedImportedScript,
        params: {
          revision,
          vector: vectors[index] ?? null,
          retry_at: retryAt,
        },
      },
    }),
  ]);
  const response = await archiveRequest<{
    errors: boolean;
    items: { update: { _id: string; status: number } }[];
  }>("/_bulk?refresh=wait_for", `${lines.join("\n")}\n`);
  const failed = response.items.filter(({ update }) => update.status >= 300);
  if (response.errors || failed.length > 0)
    throw new Error(
      `OpenSearch rejected ${failed.length} embedding updates, starting with ${failed[0]?.update._id}.`,
    );
  return {
    due: jobs.length,
    embedded: vectors.filter((vector) => vector !== undefined).length,
  };
}

function term(field: string, value: string | number | boolean): SearchClause {
  return { term: { [field]: value } };
}

function filterForScope(
  chatId?: number,
  threadId?: MessageThreadScope,
): SearchClause[] {
  if (chatId === undefined || !Number.isSafeInteger(chatId))
    throw new Error("Message archive searches require a Telegram chat ID.");
  return [
    term("record_type", "message"),
    term("deleted", false),
    term("chat_id", chatId),
    ...(threadId === null
      ? [{ bool: { must_not: [{ exists: { field: "message.thread_id" } }] } }]
      : threadId === undefined
        ? []
        : [term("message.thread_id", threadId)]),
  ];
}

function mediaTypeFilter(
  mediaType: MessageMediaTypeFilter | undefined,
): SearchClause | undefined {
  if (mediaType === undefined) return undefined;
  if (mediaType === "none")
    return { bool: { must_not: [{ exists: { field: "media_types" } }] } };
  return term("media_types", mediaType);
}

function filtersForSearch(
  options: Pick<
    MessageSearchOptions,
    | "chatId"
    | "threadId"
    | "senderId"
    | "from"
    | "to"
    | "mediaType"
    | "excludeMessageId"
  >,
  captionlessOnly = false,
): SearchClause[] {
  const filters = filterForScope(options.chatId, options.threadId);
  if (options.senderId !== undefined)
    filters.push(term("message.sender_id", options.senderId));
  const mediaFilter = mediaTypeFilter(options.mediaType);
  if (mediaFilter) filters.push(mediaFilter);
  if (captionlessOnly) filters.push(term("has_caption_text", false));
  if (options.excludeMessageId !== undefined)
    filters.push({
      bool: { must_not: [term("message_id", options.excludeMessageId)] },
    });
  if (options.from || options.to)
    filters.push({
      range: {
        "message.date_timestamp": {
          ...(options.from && {
            gte: Math.ceil(options.from.getTime() / 1000),
          }),
          ...(options.to && { lte: Math.floor(options.to.getTime() / 1000) }),
        },
      },
    });
  return filters;
}

function literalFilter(text: string): SearchClause {
  return {
    wildcard: {
      literal: {
        value: `*${normalizedText(text).replace(/[\\*?]/g, "\\$&")}*`,
      },
    },
  };
}

async function archiveSearch(
  query: SearchClause,
  size: number,
  sort?: SearchClause[],
) {
  const result = await archiveRequest<
    SearchResponse<Pick<ArchiveMessage, "message">>
  >(archivePath("/_search?allow_partial_search_results=false"), {
    size,
    query,
    _source: { includes: ["message"], excludes: ["message.telegram"] },
    track_total_hits: false,
    ...(sort && { sort }),
  });
  if (result.timed_out) throw new Error("OpenSearch message query timed out.");
  return result.hits;
}

function requirePayload(
  hit: Hit<Pick<ArchiveMessage, "message">>,
): MessageMetadata {
  if (!hit._source.message)
    throw new Error(`Message archive document ${hit._id} has no payload.`);
  return hit._source.message;
}

export async function readArchiveMessagePage(
  page: RememberedMessagePage,
): Promise<MessageMetadata[]> {
  const filter = filterForScope(page.chatId, page.threadId);
  if (page.maxId !== undefined)
    filter.push({ range: { message_id: { lte: page.maxId } } });
  if (page.afterId !== undefined)
    filter.push({ range: { message_id: { gt: page.afterId } } });
  if (page.ids) filter.push({ terms: { message_id: page.ids } });
  if (page.mediaGroupId !== undefined)
    filter.push(term("message.media_group_id", page.mediaGroupId));
  const result = await archiveSearch({ bool: { filter } }, page.limit, [
    { message_id: page.afterId === undefined ? "desc" : "asc" },
  ]);
  return result.hits
    .map(requirePayload)
    .sort((a, b) => a.message_id - b.message_id);
}

export async function rankArchiveMessages(
  options: MessageSearchOptions,
  limit: number,
  match:
    | { vector: number[]; captionlessOnly?: boolean }
    | { text: string; literal: boolean },
) {
  const filter = filtersForSearch(
    options,
    "vector" in match && match.captionlessOnly === true,
  );
  const scope = { bool: { filter } };
  let query: SearchClause;
  let sort: SearchClause[] | undefined;
  if ("vector" in match) {
    query = {
      knn: {
        vector: {
          vector: match.vector,
          k: Math.max(limit, KNN_MIN_CANDIDATES),
          filter: scope,
        },
      },
    };
  } else if (match.literal) {
    filter.push(literalFilter(match.text));
    query = scope;
    sort = [{ "message.date_timestamp": "desc" }, { message_id: "desc" }];
  } else {
    query = {
      bool: {
        filter,
        must: [
          {
            bool: {
              should: [
                {
                  match: {
                    "message.text.search": {
                      query: match.text,
                      minimum_should_match: "2<70%",
                    },
                  },
                },
                {
                  match: {
                    "message.text": {
                      query: match.text,
                      minimum_should_match: "2<75%",
                      boost: 0.4,
                    },
                  },
                },
              ],
              minimum_should_match: 1,
            },
          },
        ],
      },
    };
  }
  const result = await archiveSearch(query, limit, sort);
  return result.hits.map((hit) => ({
    id: hit._id,
    payload: requirePayload(hit),
  }));
}
