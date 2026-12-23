import { createDebug } from "@grammyjs/debug";
import { type Api, Composer, type Transformer } from "grammy";
import type { Context } from "../bot.ts";
import { delay, throwIfAborted } from "../utils/async.ts";
import { parseDanbooruOptions } from "./danbooru-options.ts";
import type { Database } from "./database.ts";
import { APP_ENV } from "./env.ts";
import {
  downloadTelegramImageDataUrl,
  formatImageMarkdown,
  saveImageFileId,
  stripRichMessageImages,
} from "./images.ts";
import { startLegacyPhotoRecovery } from "./legacy-photo-recovery.ts";
import { getChatVoiceTranscriptionEnabled } from "./llm-models.ts";
import { startsWithCommandPrefix } from "./message-filter.ts";
import {
  getDueMessageIndexes,
  getPendingMessageIndex,
  saveMessageForIndexing,
  setMessageIndexRetry,
  updateRememberedMessage,
} from "./message-journal.ts";
import {
  type ArchiveMediaType,
  attachMessageVector,
  embedImportedMessages,
  publishMessageRevision,
  rankArchiveMessages,
} from "./opensearch-messages.ts";
import { formatPdfReference, savePdfFileId } from "./pdfs.ts";
import { formatTelegramPollSummary } from "./polls.ts";
import { getMessageTopicId, isImplicitTopicReply } from "./telegram.ts";
import {
  getImageMimeTypeFromFilename,
  getLargestPhoto,
  getMessageImageAttachments,
  getMessagePdfAttachments,
  getRichMessageText,
  isRecord,
  type PhotoSize,
  type TelegramDocument,
  type TelegramRichMessage,
} from "./telegram-message-content.ts";
import { emitLlmProviderAttempt } from "./telemetry.ts";
import {
  getCachedVoiceTranscript,
  getVoiceTranscript,
  INAUDIBLE_VOICE_MESSAGE,
  isInaudibleVoiceMessage,
  isTranscribedVoiceMessage,
  type VoiceTranscriptionCharge,
} from "./voice-transcription.ts";

const ATTACHMENT_KEYS = [
  "animation",
  "audio",
  "document",
  "live_photo",
  "paid_media",
  "photo",
  "sticker",
  "story",
  "video",
  "video_note",
  "voice",
] as const;
const OTHER_CONTENT_KEYS = [
  "checklist",
  "contact",
  "dice",
  "game",
  "location",
  "poll",
  "venue",
  "forum_topic_created",
  "forum_topic_edited",
  "forum_topic_closed",
  "forum_topic_reopened",
] as const;

type RememberedMessage = Partial<
  Record<(typeof ATTACHMENT_KEYS | typeof OTHER_CONTENT_KEYS)[number], unknown>
> & {
  message_id: number;
  chat?: ForwardChat & { type: string };
  from?: Sender;
  sender_chat?: ForwardChat;
  author_signature?: string;
  edit_date?: number;
  ephemeral_message_id?: number;
  receiver_user?: unknown;
  business_connection_id?: string;
  message_thread_id?: number;
  media_group_id?: string;
  is_topic_message?: boolean;
  reply_to_message?: {
    message_id: number;
    message_thread_id?: number;
    is_topic_message?: boolean;
    forum_topic_created?: unknown;
  };
  date: number;
  text?: string;
  caption?: string;
  rich_message?: TelegramRichMessage;
  entities?: MessageEntity[];
  caption_entities?: MessageEntity[];
  photo?: PhotoSize[];
  document?: TelegramDocument;
  sticker?: {
    file_id?: string;
    emoji?: string;
    is_animated?: boolean;
    is_video?: boolean;
  };
  via_bot?: Sender;
  forward_origin?: ForwardOrigin;
  forward_from?: Sender;
  forward_sender_name?: string;
  forward_from_chat?: ForwardChat;
  forward_signature?: string;
  forward_date?: number;
  forward_from_message_id?: number;
};

type Sender = {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  is_bot?: boolean;
};

type ForwardChat = {
  id?: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  title?: string;
};

type ForwardOrigin = { date?: number } & (
  | {
      type: "user";
      sender_user: Sender;
    }
  | {
      type: "hidden_user";
      sender_user_name: string;
    }
  | {
      type: "chat";
      sender_chat: ForwardChat;
      author_signature?: string;
    }
  | {
      type: "channel";
      chat: ForwardChat;
      message_id?: number;
      author_signature?: string;
    }
);

type MessageEntity = {
  type: string;
  offset: number;
};

export type MessageMetadata = {
  text: string;
  type?: string;
  caption?: string;
  transcript?: string;
  forward_origin?: ForwardOrigin;
  edited_at?: number;
  sender_is_bot?: boolean;
  sent_by_agent?: true;
  telegram?: Omit<RememberedMessage, "reply_to_message">;
  // The voice could not be transcribed yet; reads retry it.
  inaudible?: true;
  date: string;
  date_timestamp: number;
  sender_name: string;
  sender_id: number;
  chat_id: number;
  message_id: number;
  media_group_id?: string;
  thread_id?: number;
  reply_to_message_id?: number;
  media?: RememberedMedia[];
};

type RememberedMedia = {
  type: string;
  file_id?: string;
  file_unique_id?: string;
  name?: string;
  mime_type?: string;
  duration?: number;
  width?: number;
  height?: number;
  size?: number;
  reference?: string;
};

export type MessageSearchMatch = "semantic" | "lexical" | "phrase";
export type MessageMediaTypeFilter = "none" | ArchiveMediaType;

export type MessageSearchOptions = {
  queries: string[];
  exactPhrases?: string[];
  from?: Date;
  to?: Date;
  chatId?: number;
  threadId?: MessageThreadScope;
  senderId?: number;
  mediaType?: MessageMediaTypeFilter;
  excludeMessageId?: number;
  limit?: number;
};

// A topic id scopes history to that topic, null to a forum's General topic,
// and undefined to the whole chat. General messages are stored without a
// thread_id because Telegram gives them no topic id.
export type MessageThreadScope = number | null | undefined;

export function getThreadScopeMust(
  threadId: MessageThreadScope,
): Record<string, unknown>[] {
  if (threadId === undefined) return [];
  if (threadId === null) return [{ is_empty: { key: "thread_id" } }];
  return [{ key: "thread_id", match: { value: threadId } }];
}

export type MessageSearchResult = MessageMetadata & {
  id: string | number;
  score: number;
  queries: string[];
  matched_by: MessageSearchMatch[];
};

export type QdrantResponse<T> = {
  result: T;
  status: string;
  time: number;
};

type QdrantPoint = {
  id: string | number;
  score?: number;
  payload?: Partial<MessageMetadata>;
};

type QdrantScrollPoint = Omit<QdrantPoint, "score">;

type QdrantScrollResult = {
  points: QdrantScrollPoint[];
};

type QdrantCollectionInfo = {
  payload_schema?: Record<
    string,
    | string
    | {
        data_type?: string;
      }
  >;
};

const logDebug = createDebug("app:messages:debug");
const logError = createDebug("app:messages:error");

export const CLOUDFLARE_EMBEDDING_MODEL = "@cf/google/embeddinggemma-2";
const DEFAULT_SEARCH_LIMIT = 20;
const RRF_RANK_CONSTANT = 12;
const AGENT_ECHO_DEMOTION = 0.45;
const BOT_MENTION_PATTERN =
  /(?:^|[^\p{L}\p{N}_])(?:лейл\p{L}*|laylo|бот\p{L}*|bot)(?:$|[^\p{L}\p{N}_])|ты\s+(?:писал|говорил|отвеч|скидыв|нашл)|you\s+(?:said|wrote|replied|sent)/iu;
const IMAGE_ID_PATTERN = /tg:\/\/(?:photo|document)\?id=([A-Za-z0-9_-]{1,64})/g;
const MESSAGE_INDEX_TIMEOUT_MS = 15_000;
const MESSAGE_INDEX_RETRY_MS = 30_000;
const MESSAGE_INDEX_RETRY_BATCH_SIZE = 16;
// Imported messages are embedded in batches until none are due.
const IMPORTED_EMBEDDING_BATCH_SIZE = 40;
const MULTIMODAL_EMBEDDING_CONCURRENCY = 3;
const TEXT_EMBEDDING_REQUEST_SIZE = 100;
const MAX_EMBEDDED_IMAGES_PER_MESSAGE = 10;
const EMBEDDABLE_IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);
const QDRANT_READ_RETRY_DELAYS_MS = [100, 200, 400] as const;
const QDRANT_TRANSIENT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
]);
const MESSAGE_PAYLOAD_INDEXES = [
  { fieldName: "chat_id", fieldSchema: "integer" },
  { fieldName: "thread_id", fieldSchema: "integer" },
  { fieldName: "message_id", fieldSchema: "integer" },
  { fieldName: "media_group_id", fieldSchema: "keyword" },
  { fieldName: "sender_id", fieldSchema: "integer" },
  { fieldName: "date_timestamp", fieldSchema: "integer" },
  {
    fieldName: "text",
    fieldSchema: {
      type: "text",
      tokenizer: "word",
      lowercase: true,
      ascii_folding: true,
      phrase_matching: true,
    },
  },
] as const;

let setupPromise: Promise<void> | undefined;
let setupVectorSize: number | undefined;
let payloadIndexesPromise: Promise<boolean> | undefined;
let lastObservation = 0;
const activeMessageIndexes = new WeakMap<
  Database,
  Map<string, Promise<boolean>>
>();

export const messagesComposer = new Composer<Context>();

type IndexedTextMessageHandler = (
  ctx: Context,
  message: RememberedMessage,
  sender: Sender,
  chatId: number,
) => Promise<void>;

let indexedTextMessageHandler: IndexedTextMessageHandler | undefined;

function getQdrantUrl(path: string): string {
  if (!APP_ENV.QDRANT_URL)
    throw new Error("QDRANT_URL is required for the legacy archive.");
  return `${APP_ENV.QDRANT_URL.replace(/\/+$/, "")}${path}`;
}

export function getCollectionPath(suffix = ""): string {
  return `/collections/${encodeURIComponent(
    APP_ENV.QDRANT_COLLECTION,
  )}${suffix}`;
}

function getQdrantHeaders(): HeadersInit {
  return {
    "content-type": "application/json",
    ...(APP_ENV.QDRANT_API_KEY ? { "api-key": APP_ENV.QDRANT_API_KEY } : {}),
  };
}

function isTransientQdrantError(error: unknown): boolean {
  const seen = new Set<unknown>();
  while (typeof error === "object" && error !== null && !seen.has(error)) {
    seen.add(error);
    const { code, cause } = error as { code?: unknown; cause?: unknown };
    if (typeof code === "string" && QDRANT_TRANSIENT_ERROR_CODES.has(code)) {
      return true;
    }
    error = cause;
  }
  return false;
}

async function requestQdrant<T>(
  path: string,
  init: RequestInit,
  readResponse: (response: Response) => Promise<T>,
): Promise<T> {
  const method = (init.method ?? "GET").toUpperCase();
  // Qdrant search and scroll use POST but have no write side effects.
  const canRetry =
    method === "GET" ||
    (method === "POST" && /\/points\/(search|scroll)$/.test(path));
  const signal = init.signal ?? undefined;
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(signal);
    try {
      const response = await fetch(getQdrantUrl(path), {
        ...init,
        headers: {
          ...getQdrantHeaders(),
          ...init.headers,
        },
      });
      return await readResponse(response);
    } catch (error) {
      throwIfAborted(signal);
      const delayMs = QDRANT_READ_RETRY_DELAYS_MS[attempt];
      if (
        !canRetry ||
        delayMs === undefined ||
        !isTransientQdrantError(error)
      ) {
        throw error;
      }
      logDebug("Retrying Qdrant read after transport error", {
        path,
        retry: attempt + 1,
        delayMs,
        error,
      });
      await delay(delayMs, signal);
    }
  }
}

export async function qdrantRequest<T>(
  path: string,
  init: RequestInit = {},
): Promise<QdrantResponse<T>> {
  return requestQdrant(path, init, async (response) => {
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Qdrant request failed: ${response.status} ${body}`);
    }

    return await response.json();
  });
}

async function collectionExists(signal?: AbortSignal): Promise<boolean> {
  return requestQdrant(getCollectionPath(), { signal }, async (response) => {
    if (response.status === 404) {
      return false;
    }

    if (!response.ok) {
      const body = await response.text();
      throw new Error(
        `Qdrant collection check failed: ${response.status} ${body}`,
      );
    }

    return true;
  });
}

async function getCollectionInfo(
  signal?: AbortSignal,
): Promise<QdrantCollectionInfo | undefined> {
  return requestQdrant(getCollectionPath(), { signal }, async (response) => {
    if (response.status === 404) {
      return undefined;
    }

    if (!response.ok) {
      const body = await response.text();
      throw new Error(
        `Qdrant collection info failed: ${response.status} ${body}`,
      );
    }

    const data =
      (await response.json()) as QdrantResponse<QdrantCollectionInfo>;
    return data.result;
  });
}

function getPayloadSchemaType(
  payloadSchema: QdrantCollectionInfo["payload_schema"],
  fieldName: string,
): string | undefined {
  const fieldSchema = payloadSchema?.[fieldName];

  if (typeof fieldSchema === "string") {
    return fieldSchema;
  }

  return fieldSchema?.data_type;
}

function getPayloadIndexType(
  fieldSchema: (typeof MESSAGE_PAYLOAD_INDEXES)[number]["fieldSchema"],
): string {
  return typeof fieldSchema === "string" ? fieldSchema : fieldSchema.type;
}

export async function ensureMessagePayloadIndexes(
  signal = AbortSignal.timeout(MESSAGE_INDEX_TIMEOUT_MS),
): Promise<boolean> {
  if (payloadIndexesPromise) {
    return payloadIndexesPromise;
  }

  payloadIndexesPromise = (async () => {
    const collectionInfo = await getCollectionInfo(signal);

    if (!collectionInfo) {
      payloadIndexesPromise = undefined;
      return false;
    }

    for (const { fieldName, fieldSchema } of MESSAGE_PAYLOAD_INDEXES) {
      if (
        getPayloadSchemaType(collectionInfo.payload_schema, fieldName) ===
        getPayloadIndexType(fieldSchema)
      ) {
        continue;
      }

      await qdrantRequest(getCollectionPath("/index?wait=true"), {
        method: "PUT",
        signal,
        body: JSON.stringify({
          field_name: fieldName,
          field_schema: fieldSchema,
        }),
      });
    }

    return true;
  })();

  payloadIndexesPromise.catch(() => {
    payloadIndexesPromise = undefined;
  });

  return payloadIndexesPromise;
}

async function setupQdrant(vectorSize: number): Promise<void> {
  if (setupPromise && setupVectorSize === vectorSize) {
    return setupPromise;
  }

  setupVectorSize = vectorSize;
  setupPromise = (async () => {
    const signal = AbortSignal.timeout(MESSAGE_INDEX_TIMEOUT_MS);
    if (await collectionExists(signal)) {
      await ensureMessagePayloadIndexes();
      return;
    }

    await qdrantRequest(getCollectionPath(), {
      method: "PUT",
      signal,
      body: JSON.stringify({
        vectors: {
          size: vectorSize,
          distance: "Cosine",
        },
      }),
    });

    await ensureMessagePayloadIndexes();
  })();

  setupPromise.catch(() => {
    setupPromise = undefined;
    setupVectorSize = undefined;
  });

  return setupPromise;
}

type CloudflareEmbeddingContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

type CloudflareEmbeddingMessage = {
  role: "user";
  content: string | CloudflareEmbeddingContentPart[];
};

type CloudflareEmbeddingRequest =
  | { input: string[] }
  | { messages: CloudflareEmbeddingMessage[][] };

type CloudflareEmbeddingItem = {
  index?: number;
  embedding?: unknown;
};

type CloudflareEmbeddingPayload = {
  data?: CloudflareEmbeddingItem[];
  usage?: {
    prompt_tokens?: number;
    total_tokens?: number;
  };
};

type CloudflareEmbeddingEnvelope = CloudflareEmbeddingPayload & {
  success?: boolean;
  result?: CloudflareEmbeddingPayload;
  errors?: Array<{ code?: number | string; message?: string }>;
};

export function getCloudflareEmbeddingUrl(): string {
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
    APP_ENV.CLOUDFLARE_ACCOUNT_ID,
  )}/ai/run/${CLOUDFLARE_EMBEDDING_MODEL}`;
}

function getEmbeddingFailureAttributes(error: unknown) {
  const detail = isRecord(error) ? error : {};
  const status = typeof detail.status === "number" ? detail.status : undefined;
  const cause = isRecord(detail.cause) ? detail.cause : undefined;
  const rawCode = detail.code ?? cause?.code;
  const code = typeof rawCode === "number" ? String(rawCode) : rawCode;
  return {
    ...(status !== undefined && { http_status: status }),
    error_code:
      typeof code === "string" && /^[\w-]{1,64}$/.test(code)
        ? code
        : error instanceof TypeError
          ? "connection_error"
          : "unknown",
  };
}

function extractCloudflareVectors(envelope: CloudflareEmbeddingEnvelope): {
  vectors: number[][];
  inputTokens?: number;
} {
  if (envelope.success === false) {
    const firstError = envelope.errors?.[0];
    throw Object.assign(
      new Error(
        firstError?.message ?? "Cloudflare Workers AI embedding request failed",
      ),
      firstError?.code !== undefined ? { code: firstError.code } : {},
    );
  }

  const payload = isRecord(envelope.result) ? envelope.result : envelope;
  const items = Array.isArray(payload.data) ? payload.data : [];
  const ordered = items
    .map((item, fallbackIndex) => ({
      index: typeof item.index === "number" ? item.index : fallbackIndex,
      embedding: item.embedding,
    }))
    .sort((left, right) => left.index - right.index);

  const vectors: number[][] = [];
  for (const item of ordered) {
    if (
      !Array.isArray(item.embedding) ||
      item.embedding.length === 0 ||
      !item.embedding.every(
        (value): value is number =>
          typeof value === "number" && Number.isFinite(value),
      )
    ) {
      throw Object.assign(
        new Error("Cloudflare Workers AI returned an invalid embedding vector"),
        { code: "invalid_embedding" },
      );
    }
    vectors.push(item.embedding);
  }

  const inputTokens =
    typeof payload.usage?.prompt_tokens === "number"
      ? payload.usage.prompt_tokens
      : typeof payload.usage?.total_tokens === "number"
        ? payload.usage.total_tokens
        : undefined;

  return { vectors, inputTokens };
}

// Cloudflare answers bursts with 429 "Capacity temporarily exceeded" (3040),
// so requests share a few slots and capacity errors are retried.
const CLOUDFLARE_MAX_CONCURRENT_REQUESTS = 3;
const CLOUDFLARE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;
let activeCloudflareRequests = 0;
const cloudflareQueue: (() => void)[] = [];

async function withCloudflareSlot<T>(
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal);
  if (activeCloudflareRequests < CLOUDFLARE_MAX_CONCURRENT_REQUESTS) {
    activeCloudflareRequests++;
  } else {
    // A finished request hands its slot directly to the next waiter.
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        const index = cloudflareQueue.indexOf(wake);
        if (index !== -1) cloudflareQueue.splice(index, 1);
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      cloudflareQueue.push(wake);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
  try {
    return await run();
  } finally {
    const next = cloudflareQueue.shift();
    if (next) next();
    else activeCloudflareRequests--;
  }
}

function isCloudflareCapacityError(error: unknown): boolean {
  return (
    isRecord(error) &&
    (error.status === 429 || error.code === 3040 || error.code === "3040")
  );
}

async function requestCloudflareEmbeddings(
  request: CloudflareEmbeddingRequest,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<number[][]> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await withCloudflareSlot(() => {
        const attemptSignal =
          timeoutMs !== undefined
            ? signal
              ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
              : AbortSignal.timeout(timeoutMs)
            : signal;
        return requestCloudflareEmbeddingsOnce(request, attemptSignal);
      }, signal);
    } catch (error) {
      const wait = CLOUDFLARE_RETRY_DELAYS_MS[attempt];
      if (
        wait === undefined ||
        signal?.aborted ||
        !isCloudflareCapacityError(error)
      )
        throw error;
      await delay(wait, signal);
    }
  }
}

async function requestCloudflareEmbeddingsOnce(
  request: CloudflareEmbeddingRequest,
  signal?: AbortSignal,
): Promise<number[][]> {
  const started = performance.now();
  const baseAttributes = {
    service: "embedder" as const,
    operation: "embedding" as const,
    model: CLOUDFLARE_EMBEDDING_MODEL,
    api: "primary" as const,
    will_use_fallback: false,
  };

  let vectors: number[][];
  let inputTokens: number | undefined;
  try {
    const response = await fetch(getCloudflareEmbeddingUrl(), {
      method: "POST",
      headers: {
        authorization: `Bearer ${APP_ENV.CLOUDFLARE_API_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(request),
      signal,
    });

    if (!response.ok) {
      const bodyText = await response.text();
      let errorCode: number | string | undefined;
      let errorMessage = bodyText;
      try {
        const parsed = JSON.parse(bodyText) as CloudflareEmbeddingEnvelope;
        const firstError = parsed.errors?.[0];
        if (firstError?.code !== undefined) errorCode = firstError.code;
        if (firstError?.message) errorMessage = firstError.message;
      } catch {
        // Non-JSON error body; keep raw text.
      }
      throw Object.assign(
        new Error(
          `Cloudflare embedding request failed: ${response.status} ${errorMessage}`.trim(),
        ),
        {
          status: response.status,
          ...(errorCode !== undefined ? { code: errorCode } : {}),
        },
      );
    }

    const envelope = (await response.json()) as CloudflareEmbeddingEnvelope;
    ({ vectors, inputTokens } = extractCloudflareVectors(envelope));
  } catch (error) {
    const canceled = signal?.aborted === true;
    emitLlmProviderAttempt({
      ...baseAttributes,
      outcome: canceled ? "canceled" : "failed",
      duration_ms: performance.now() - started,
      ...(canceled ? {} : getEmbeddingFailureAttributes(error)),
    });
    throw error;
  }

  emitLlmProviderAttempt({
    ...baseAttributes,
    outcome: "success",
    duration_ms: performance.now() - started,
    ...(inputTokens !== undefined ? { input_tokens: inputTokens } : {}),
  });

  const firstVector = vectors[0];
  if (!firstVector?.length) {
    return [];
  }

  if (!APP_ENV.OPENSEARCH_URL) await setupQdrant(firstVector.length);
  return vectors;
}

function getEmbeddableImageMimeType(
  media: RememberedMedia,
): string | undefined {
  if (media.type === "photo") {
    return "image/jpeg";
  }

  if (media.type === "sticker") {
    const mimeType = media.mime_type?.toLocaleLowerCase();
    return mimeType && EMBEDDABLE_IMAGE_MIME_TYPES.has(mimeType)
      ? mimeType
      : undefined;
  }

  if (media.type === "document") {
    const mimeType = (
      media.mime_type ?? getImageMimeTypeFromFilename(media.name)
    )?.toLocaleLowerCase();
    if (mimeType && EMBEDDABLE_IMAGE_MIME_TYPES.has(mimeType)) {
      return mimeType;
    }
    if (
      media.reference?.includes("tg://document?id=") ||
      media.reference?.includes("tg://photo?id=")
    ) {
      return "image/png";
    }
    return undefined;
  }

  return undefined;
}

function getEmbeddableImageAttachments(
  media: readonly RememberedMedia[] | undefined,
): Array<{ fileId: string; mimeType: string }> {
  if (!media?.length) return [];

  const seen = new Set<string>();
  const attachments: Array<{ fileId: string; mimeType: string }> = [];
  for (const item of media) {
    if (!item.file_id || seen.has(item.file_id)) continue;
    const mimeType = getEmbeddableImageMimeType(item);
    if (!mimeType) continue;
    seen.add(item.file_id);
    attachments.push({ fileId: item.file_id, mimeType });
    if (attachments.length >= MAX_EMBEDDED_IMAGES_PER_MESSAGE) break;
  }
  return attachments;
}

function isPermanentImageDownloadError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const status =
    typeof error.error_code === "number"
      ? error.error_code
      : typeof error.status === "number"
        ? error.status
        : undefined;
  return (
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  );
}

function getDataUrlMimeType(dataUrl: string): string | undefined {
  const match = /^data:([^;]+);base64,/i.exec(dataUrl);
  return match?.[1]?.toLocaleLowerCase();
}

async function downloadMessageImagesForEmbedding(
  media: readonly RememberedMedia[] | undefined,
  api: Api | undefined,
  signal: AbortSignal,
): Promise<string[]> {
  if (!api) return [];
  const attachments = getEmbeddableImageAttachments(media);
  if (attachments.length === 0) return [];

  const results = await Promise.all(
    attachments.map(async ({ fileId, mimeType }) => {
      try {
        const dataUrl = await downloadTelegramImageDataUrl(
          api,
          fileId,
          mimeType,
          signal,
        );
        const actualMime = getDataUrlMimeType(dataUrl);
        if (!actualMime || !EMBEDDABLE_IMAGE_MIME_TYPES.has(actualMime)) {
          logDebug("Skipping image with unsupported MIME type for embedding", {
            fileId,
            actualMime,
          });
          return undefined;
        }
        return dataUrl;
      } catch (error) {
        if (isPermanentImageDownloadError(error)) {
          logDebug("Skipping unavailable Telegram image for embedding", {
            fileId,
            error,
          });
          return undefined;
        }
        throw error;
      }
    }),
  );

  return results.filter((dataUrl): dataUrl is string => dataUrl !== undefined);
}

async function embedQueriesForSearch(queries: string[]): Promise<number[][]> {
  const input = queries
    .map((query) => query.trim())
    .filter(Boolean)
    .map((query) => `task: search result | query: ${query}`);

  if (input.length === 0) {
    return [];
  }

  try {
    const vectors = await requestCloudflareEmbeddings(
      { input },
      AbortSignal.timeout(MESSAGE_INDEX_TIMEOUT_MS),
    );
    if (APP_ENV.OPENSEARCH_URL && vectors.length !== input.length)
      throw new Error(
        "Embedding service returned an incomplete search response.",
      );
    return vectors;
  } catch (error) {
    if (APP_ENV.OPENSEARCH_URL) throw error;
    logError(
      "Message embeddings unavailable; using text-only indexing or search",
      {
        error,
      },
    );
    return [];
  }
}

async function embedMessageForHistory(
  payload: MessageMetadata,
  api?: Api,
): Promise<number[] | undefined> {
  try {
    const imageDataUrls = await downloadMessageImagesForEmbedding(
      payload.media,
      api,
      AbortSignal.timeout(MESSAGE_INDEX_TIMEOUT_MS),
    );

    if (imageDataUrls.length > 0) {
      const cleanText = stripRichMessageImages(payload.text).trim();
      const content: CloudflareEmbeddingContentPart[] = [
        ...(cleanText
          ? [
              {
                type: "text" as const,
                text: `${payload.sender_name}: ${cleanText}`,
              },
            ]
          : []),
        ...imageDataUrls.map((url) => ({
          type: "image_url" as const,
          image_url: { url },
        })),
      ];
      try {
        const vectors = await requestCloudflareEmbeddings(
          { messages: [[{ role: "user", content }]] },
          undefined,
          MESSAGE_INDEX_TIMEOUT_MS,
        );
        return vectors[0];
      } catch (error) {
        if (!isPermanentImageDownloadError(error)) throw error;
        logDebug(
          "Cloudflare rejected image for embedding; falling back to text",
          {
            chatId: payload.chat_id,
            messageId: payload.message_id,
            error,
          },
        );
      }
    }

    const text = getHistoryEmbeddingText(payload);
    if (!text) return undefined;
    const vectors = await requestCloudflareEmbeddings(
      { input: [text] },
      undefined,
      MESSAGE_INDEX_TIMEOUT_MS,
    );
    return vectors[0];
  } catch (error) {
    logError(
      "Message embeddings unavailable; using text-only indexing or search",
      {
        error,
      },
    );
    return undefined;
  }
}

function getHistoryEmbeddingText(payload: MessageMetadata): string | undefined {
  const text = `${payload.sender_name}: ${payload.text}`.trim();
  return text ? `title: none | text: ${text}` : undefined;
}

/**
 * Embeds several stored messages. Text-only messages share batched requests;
 * messages with images are embedded one by one. A failed request leaves its
 * messages without a vector.
 */
async function embedMessagesForHistory(
  payloads: readonly MessageMetadata[],
  api?: Api,
): Promise<(number[] | undefined)[]> {
  const vectors: (number[] | undefined)[] = payloads.map(() => undefined);
  const texts: { index: number; text: string }[] = [];
  const multimodal: number[] = [];
  for (const [index, payload] of payloads.entries()) {
    if (api && getEmbeddableImageAttachments(payload.media).length > 0) {
      multimodal.push(index);
      continue;
    }
    const text = getHistoryEmbeddingText(payload);
    if (text) texts.push({ index, text });
  }

  const chunks: (typeof texts)[] = [];
  for (
    let start = 0;
    start < texts.length;
    start += TEXT_EMBEDDING_REQUEST_SIZE
  )
    chunks.push(texts.slice(start, start + TEXT_EMBEDDING_REQUEST_SIZE));

  // Text batches run one at a time so the backfill leaves request slots for
  // live messages and searches.
  const embedTextChunks = async () => {
    for (const chunk of chunks) {
      try {
        const result = await requestCloudflareEmbeddings(
          { input: chunk.map(({ text }) => text) },
          AbortSignal.timeout(MESSAGE_INDEX_TIMEOUT_MS * 2),
        );
        if (result.length !== chunk.length)
          throw new Error("Embedding service returned an incomplete batch.");
        for (const [position, { index }] of chunk.entries())
          vectors[index] = result[position];
      } catch (error) {
        logError("Batched message embeddings failed; will retry", {
          count: chunk.length,
          error,
        });
        return;
      }
    }
  };
  let nextMultimodal = 0;
  const embedMultimodalWorker = async () => {
    for (;;) {
      const position = nextMultimodal++;
      const index = multimodal[position];
      if (index === undefined) return;
      const payload = payloads[index];
      if (payload) vectors[index] = await embedMessageForHistory(payload, api);
    }
  };
  const workerCount = Math.min(
    MULTIMODAL_EMBEDDING_CONCURRENCY,
    multimodal.length,
  );
  await Promise.all([
    embedTextChunks(),
    ...Array.from({ length: workerCount }, () => embedMultimodalWorker()),
  ]);
  return vectors;
}

function getMessageThreadId(message: RememberedMessage): number | undefined {
  return getMessageTopicId(message, message.reply_to_message);
}

function getReplyToMessageId(message: RememberedMessage): number | undefined {
  const replyMessageId = message.reply_to_message?.message_id;

  if (isImplicitTopicReply(message, message.reply_to_message)) {
    return undefined;
  }

  return replyMessageId;
}

async function getPointId(chatId: number, messageId: number): Promise<string> {
  const data = new TextEncoder().encode(`${chatId}:${messageId}`);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;

  const hex = [...hash.slice(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

function getSenderName(sender: Sender): string {
  const name = [sender.first_name, sender.last_name].filter(Boolean).join(" ");
  if (name && sender.username) {
    return `${name} (@${sender.username})`;
  }

  return name || (sender.username ? `@${sender.username}` : String(sender.id));
}

function getForwardChatName(chat: ForwardChat): string {
  if (chat.title) {
    return chat.username ? `${chat.title} (@${chat.username})` : chat.title;
  }

  if (chat.first_name) {
    return getSenderName({
      id: chat.id ?? 0,
      first_name: chat.first_name,
      last_name: chat.last_name,
      username: chat.username,
    });
  }

  return chat.username ? `@${chat.username}` : String(chat.id ?? "");
}

function getForwardedFromName(message: RememberedMessage): string | undefined {
  const origin = message.forward_origin;

  if (origin?.type === "user") {
    return getSenderName(origin.sender_user);
  }

  if (origin?.type === "hidden_user") {
    return origin.sender_user_name;
  }

  if (origin?.type === "chat") {
    return origin.author_signature ?? getForwardChatName(origin.sender_chat);
  }

  if (origin?.type === "channel") {
    return origin.author_signature ?? getForwardChatName(origin.chat);
  }

  if (message.forward_from) {
    return getSenderName(message.forward_from);
  }

  if (message.forward_sender_name) {
    return message.forward_sender_name;
  }

  if (message.forward_from_chat) {
    return (
      message.forward_signature ?? getForwardChatName(message.forward_from_chat)
    );
  }

  return undefined;
}

function getForwardOrigin(
  message: RememberedMessage,
): ForwardOrigin | undefined {
  if (message.forward_origin) return message.forward_origin;
  const date = message.forward_date;
  if (message.forward_from)
    return { type: "user", sender_user: message.forward_from, date };
  if (message.forward_sender_name)
    return {
      type: "hidden_user",
      sender_user_name: message.forward_sender_name,
      date,
    };
  if (message.forward_from_chat) {
    return message.forward_from_message_id === undefined
      ? {
          type: "chat",
          sender_chat: message.forward_from_chat,
          author_signature: message.forward_signature,
          date,
        }
      : {
          type: "channel",
          chat: message.forward_from_chat,
          author_signature: message.forward_signature,
          message_id: message.forward_from_message_id,
          date,
        };
  }
}

function getMessageText(message: RememberedMessage): string | undefined {
  const text =
    message.text ?? message.caption ?? getRichMessageText(message.rich_message);
  return text === undefined || message.from?.is_bot
    ? text
    : parseDanbooruOptions(text).text;
}

function getAttachment(
  type: string,
  value: unknown,
): RememberedMedia | undefined {
  if (value === undefined) return undefined;
  const file = Array.isArray(value) ? getLargestPhoto(value) : value;
  const details = isRecord(file) ? file : {};
  const name = details.file_name ?? details.title ?? details.emoji;
  const mimeType =
    typeof details.mime_type === "string"
      ? details.mime_type
      : type === "sticker" && !details.is_animated && !details.is_video
        ? "image/webp"
        : undefined;
  return {
    type,
    ...(typeof name === "string" ? { name } : {}),
    ...(typeof details.file_id === "string"
      ? { file_id: details.file_id }
      : {}),
    ...(typeof details.file_unique_id === "string"
      ? { file_unique_id: details.file_unique_id }
      : {}),
    ...(mimeType !== undefined ? { mime_type: mimeType } : {}),
    ...(typeof details.duration === "number"
      ? { duration: details.duration }
      : {}),
    ...(typeof details.width === "number" && { width: details.width }),
    ...(typeof details.height === "number" && { height: details.height }),
    ...(typeof details.file_size === "number" && { size: details.file_size }),
  };
}

function getRichMedia(blocks: unknown[]): RememberedMedia[] {
  return blocks.flatMap((block) => {
    if (!isRecord(block)) return [];
    const type = typeof block.type === "string" ? block.type : "";
    const attachment = getAttachment(
      type === "voice_note" ? "voice" : type,
      block[type],
    );
    return [
      ...(attachment && (attachment.file_id || type === "map")
        ? [attachment]
        : []),
      ...getRichMedia(Array.isArray(block.blocks) ? block.blocks : []),
      ...getRichMedia(Array.isArray(block.items) ? block.items : []),
    ];
  });
}

function getMessageMedia(message: RememberedMessage): RememberedMedia[] {
  return [
    ...ATTACHMENT_KEYS.flatMap((type) => {
      // Telegram also populates document for an animation for compatibility.
      if (type === "document" && message.animation) return [];
      const attachment = getAttachment(type, message[type]);
      return attachment ? [attachment] : [];
    }),
    ...getRichMedia(message.rich_message?.blocks ?? []),
  ];
}

function formatMediaMarker({ type, name }: RememberedMedia): string {
  return `[${type.replaceAll("_", " ")}${name?.trim() ? ` ${name.trim()}` : ""}]`;
}

function getOtherContent(message: RememberedMessage): string | undefined {
  const type = OTHER_CONTENT_KEYS.find((key) => message[key] !== undefined);
  if (!type) return undefined;
  const value = message[type];
  if (type === "poll") {
    return formatTelegramPollSummary(value);
  }
  const details = isRecord(value) ? value : {};
  const title =
    details.question ??
    details.title ??
    details.name ??
    details.first_name ??
    details.emoji;
  return formatMediaMarker({
    type,
    ...(typeof title === "string" ? { name: title } : {}),
  });
}

export async function formatRememberedMessageContent(
  database: Database,
  message: RememberedMessage,
  media = getMessageMedia(message),
  mediaReferences?: ReadonlyMap<string, string>,
  chatId?: number,
): Promise<string> {
  const references =
    mediaReferences ??
    (await getRememberedMediaReferences(database, message, chatId));
  const parts = [
    ...media.map(
      (attachment) =>
        (attachment.file_id && references.get(attachment.file_id)) ||
        formatMediaMarker(attachment),
    ),
    getOtherContent(message),
    getMessageText(message),
  ].filter((part): part is string => part !== undefined && part.trim() !== "");
  return parts.join("\n") || "[Telegram message]";
}

async function getRememberedMediaReferences(
  database: Database,
  message: RememberedMessage,
  chatId?: number,
) {
  const [imageEntries, pdfEntries] = await Promise.all([
    Promise.all(
      getMessageImageAttachments(message).map(async ({ fileId, mediaType }) => {
        const image = await saveImageFileId(database, fileId, mediaType);
        return [
          fileId,
          formatImageMarkdown(image.id, image.media_type),
        ] as const;
      }),
    ),
    Promise.all(
      getMessagePdfAttachments(message).map(async (attachment) => {
        const pdf = await savePdfFileId(database, attachment.fileId, {
          chatId,
          fileName: attachment.fileName,
          fileSize: attachment.fileSize,
        });
        return [attachment.fileId, formatPdfReference(pdf)] as const;
      }),
    ),
  ]);
  return new Map([...imageEntries, ...pdfEntries]);
}

function getMessageSender(message: RememberedMessage): Sender | undefined {
  const author = message.sender_chat ?? message.from ?? message.chat;
  if (author?.id === undefined) return undefined;
  return {
    ...author,
    id: author.id,
    first_name:
      message.author_signature ??
      ("title" in author ? author.title : undefined) ??
      author.first_name ??
      "",
  };
}

function hasCommandEntity(message: RememberedMessage): boolean {
  return [
    ...(message.entities ?? []),
    ...(message.caption_entities ?? []),
  ].some((entity) => entity.type === "bot_command" && entity.offset === 0);
}

async function buildMessageMetadata(
  database: Database,
  message: RememberedMessage,
  chatId: number,
  sentByAgent: boolean,
): Promise<MessageMetadata> {
  const sender = getMessageSender(message);
  const references = await getRememberedMediaReferences(
    database,
    message,
    chatId,
  );
  const media = getMessageMedia(message).map((attachment) => {
    const reference = attachment.file_id && references.get(attachment.file_id);
    return reference ? { ...attachment, reference } : attachment;
  });
  const isVoice = isTranscribedVoiceMessage(message);
  const content = await formatRememberedMessageContent(
    database,
    message,
    isVoice ? media.filter(({ type }) => type !== "voice") : media,
    references,
    chatId,
  );
  const forwardedFromName = getForwardedFromName(message);
  const threadId = getMessageThreadId(message);
  const replyToMessageId = getReplyToMessageId(message);
  const { reply_to_message: _, ...telegram } = message;
  const voiceFile = media.find(({ type }) => type === "voice");
  const transcript =
    isVoice && !isInaudibleVoiceMessage(message) && voiceFile?.file_unique_id
      ? await getCachedVoiceTranscript(database, voiceFile.file_unique_id)
      : undefined;
  return {
    text: forwardedFromName
      ? `Forwarded from ${JSON.stringify(forwardedFromName)}\n${content}`
      : content,
    type:
      message.voice || isVoice
        ? "voice"
        : (media[0]?.type ??
          OTHER_CONTENT_KEYS.find((key) => message[key] !== undefined) ??
          (message.rich_message ? "rich_message" : "text")),
    ...(message.caption !== undefined && { caption: message.caption }),
    ...(transcript !== undefined && { transcript }),
    ...(APP_ENV.OPENSEARCH_URL && { telegram }),
    forward_origin: getForwardOrigin(message),
    ...(message.edit_date !== undefined && { edited_at: message.edit_date }),
    ...(sender?.is_bot !== undefined && { sender_is_bot: sender.is_bot }),
    ...(sentByAgent && { sent_by_agent: true as const }),
    ...(isVoice && isInaudibleVoiceMessage(message)
      ? { inaudible: true as const }
      : {}),
    date: new Date(message.date * 1000).toISOString(),
    date_timestamp: message.date,
    sender_name: sender ? getSenderName(sender) : String(chatId),
    sender_id: sender?.id ?? chatId,
    chat_id: chatId,
    message_id: message.message_id,
    ...(message.media_group_id !== undefined
      ? { media_group_id: message.media_group_id }
      : {}),
    ...(threadId !== undefined ? { thread_id: threadId } : {}),
    ...(replyToMessageId !== undefined
      ? { reply_to_message_id: replyToMessageId }
      : {}),
    ...(media.length > 0 ? { media } : {}),
  };
}

async function indexMessage(
  chatId: number,
  messageId: number,
  payload: MessageMetadata | null,
  api?: Api,
): Promise<boolean> {
  const id = await getPointId(chatId, messageId);
  if (!payload) {
    const signal = AbortSignal.timeout(MESSAGE_INDEX_TIMEOUT_MS);
    if (await collectionExists(signal)) {
      await qdrantRequest(getCollectionPath("/points/delete?wait=true"), {
        method: "POST",
        body: JSON.stringify({ points: [id] }),
        signal,
      });
    }
    return true;
  }

  const vector = await embedMessageForHistory(payload, api);
  if (!vector && !(await ensureMessagePayloadIndexes())) return false;

  await qdrantRequest(getCollectionPath("/points?wait=true"), {
    method: "PUT",
    body: JSON.stringify({ points: [{ id, vector: vector ?? {}, payload }] }),
    signal: AbortSignal.timeout(MESSAGE_INDEX_TIMEOUT_MS),
  });
  return vector !== undefined;
}

function getSearchFilter(
  options: MessageSearchOptions,
  extraMust: Record<string, unknown>[] = [],
) {
  const must: Record<string, unknown>[] = [];

  if (options.chatId !== undefined) {
    must.push({ key: "chat_id", match: { value: options.chatId } });
  }

  must.push(...getThreadScopeMust(options.threadId));

  if (options.senderId !== undefined) {
    must.push({ key: "sender_id", match: { value: options.senderId } });
  }

  if (options.from || options.to) {
    must.push({
      key: "date_timestamp",
      range: {
        ...(options.from
          ? { gte: Math.floor(options.from.getTime() / 1000) }
          : {}),
        ...(options.to ? { lte: Math.floor(options.to.getTime() / 1000) } : {}),
      },
    });
  }

  must.push(...extraMust);

  return must.length > 0 ? { must } : undefined;
}

export function isMessageMetadata(
  payload: Partial<MessageMetadata>,
): payload is MessageMetadata {
  return (
    typeof payload.text === "string" &&
    typeof payload.date === "string" &&
    typeof payload.date_timestamp === "number" &&
    typeof payload.sender_name === "string" &&
    typeof payload.sender_id === "number" &&
    typeof payload.chat_id === "number" &&
    typeof payload.message_id === "number" &&
    (payload.type === undefined || typeof payload.type === "string") &&
    (payload.media_group_id === undefined ||
      typeof payload.media_group_id === "string") &&
    (payload.reply_to_message_id === undefined ||
      typeof payload.reply_to_message_id === "number")
  );
}

type RankedMessageList = {
  query: string;
  matchType: MessageSearchMatch;
  points: Array<QdrantPoint | QdrantScrollPoint>;
  weight?: number;
};

type AccumulatedSearchResult = {
  result: MessageSearchResult;
  queries: Set<string>;
  matchTypes: Set<MessageSearchMatch>;
};

type FusionOptions = {
  demoteAgentMessages?: boolean;
  deduplicateAgentImages?: boolean;
};

function extractImageIds(text: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(IMAGE_ID_PATTERN)) {
    if (match[1]) ids.push(match[1]);
  }
  return ids;
}

function queriesMentionBot(
  queries: readonly string[],
  exactPhrases: readonly string[],
): boolean {
  return [...queries, ...exactPhrases].some((text) =>
    BOT_MENTION_PATTERN.test(text),
  );
}

export function fuseRankedMessageLists(
  lists: readonly RankedMessageList[],
  limit: number,
  options: FusionOptions = {},
): MessageSearchResult[] {
  const results = new Map<string, AccumulatedSearchResult>();

  for (const { query, matchType, points, weight = 1 } of lists) {
    points.forEach((point, rank) => {
      const payload = point.payload ?? {};
      if (!isMessageMetadata(payload)) {
        return;
      }

      const id = String(point.id);
      const fusedScore = weight / (RRF_RANK_CONSTANT + rank + 1);
      const existing = results.get(id);

      if (existing) {
        existing.result.score += fusedScore;
        existing.queries.add(query);
        existing.matchTypes.add(matchType);
        return;
      }

      const queries = new Set([query]);
      const matchTypes = new Set([matchType]);
      const result: MessageSearchResult = {
        ...payload,
        id: point.id,
        score: fusedScore,
        queries: [],
        matched_by: [],
      };
      results.set(id, { result, queries, matchTypes });
    });
  }

  let fused = [...results.values()].map(({ result, queries, matchTypes }) => ({
    ...result,
    score:
      options.demoteAgentMessages && result.sent_by_agent
        ? result.score * AGENT_ECHO_DEMOTION
        : result.score,
    queries: [...queries],
    matched_by: [...matchTypes],
  }));

  if (options.deduplicateAgentImages) {
    const humanImageIds = new Set<string>();
    for (const item of fused) {
      if (item.sent_by_agent) continue;
      for (const imageId of extractImageIds(item.text)) {
        humanImageIds.add(imageId);
      }
    }
    if (humanImageIds.size > 0) {
      fused = fused.filter((item) => {
        if (!item.sent_by_agent) return true;
        const ids = extractImageIds(item.text);
        return ids.length === 0 || ids.some((id) => !humanImageIds.has(id));
      });
    }
  }

  return fused
    .sort(
      (left, right) =>
        right.score - left.score || right.date_timestamp - left.date_timestamp,
    )
    .slice(0, limit);
}

async function searchSemanticList(
  vector: number[],
  options: MessageSearchOptions,
  limit: number,
  captionlessOnly = false,
): Promise<QdrantPoint[]> {
  if (APP_ENV.OPENSEARCH_URL)
    return rankArchiveMessages(options, limit, { vector, captionlessOnly });
  const response = await qdrantRequest<QdrantPoint[]>(
    getCollectionPath("/points/search"),
    {
      method: "POST",
      body: JSON.stringify({
        vector,
        limit,
        with_payload: true,
        filter: getSearchFilter(options),
      }),
    },
  );

  return response.result;
}

export function containsExactPhrase(text: string, query: string): boolean {
  return text
    .normalize("NFKC")
    .toLocaleLowerCase()
    .includes(query.normalize("NFKC").toLocaleLowerCase());
}

async function searchLexicalList(
  query: string,
  matchType: "lexical" | "phrase",
  options: MessageSearchOptions,
  limit: number,
): Promise<QdrantScrollPoint[]> {
  if (APP_ENV.OPENSEARCH_URL)
    return rankArchiveMessages(options, limit, {
      text: query,
      literal: matchType === "phrase",
    });
  const response = await qdrantRequest<QdrantScrollResult>(
    getCollectionPath("/points/scroll"),
    {
      method: "POST",
      body: JSON.stringify({
        limit,
        with_payload: true,
        with_vector: false,
        filter: getSearchFilter(options, [
          {
            key: "text",
            match: {
              [matchType === "phrase" ? "phrase" : "text"]: query,
            },
          },
        ]),
        order_by: {
          key: "date_timestamp",
          direction: "desc",
        },
      }),
    },
  );

  if (matchType !== "phrase") {
    return response.result.points;
  }

  return response.result.points.filter((point) =>
    point.payload?.text === undefined
      ? false
      : containsExactPhrase(point.payload.text, query),
  );
}

export async function search(
  options: MessageSearchOptions,
): Promise<MessageSearchResult[]> {
  const queries = [
    ...new Set(options.queries.map((query) => query.trim()).filter(Boolean)),
  ];
  const exactPhrases = [
    ...new Set(
      (options.exactPhrases ?? []).map((query) => query.trim()).filter(Boolean),
    ),
  ];
  const vectors = await embedQueriesForSearch(queries);
  if (
    !APP_ENV.OPENSEARCH_URL &&
    vectors.length === 0 &&
    (queries.length > 0 || exactPhrases.length > 0) &&
    !(await ensureMessagePayloadIndexes())
  ) {
    return [];
  }
  const limit = options.limit ?? DEFAULT_SEARCH_LIMIT;
  const branchLimit = Math.max(DEFAULT_SEARCH_LIMIT, limit * 2);
  const isImageSearch =
    Boolean(APP_ENV.OPENSEARCH_URL) && options.mediaType === "image";
  const lists = await Promise.all([
    ...vectors.map(
      async (vector, index): Promise<RankedMessageList> => ({
        query: queries[index],
        matchType: "semantic",
        weight: 1.5,
        points: await searchSemanticList(vector, options, branchLimit),
      }),
    ),
    ...(isImageSearch
      ? vectors.map(
          async (vector, index): Promise<RankedMessageList> => ({
            query: queries[index],
            matchType: "semantic",
            weight: 1.5,
            points: await searchSemanticList(
              vector,
              options,
              branchLimit,
              true,
            ),
          }),
        )
      : []),
    ...queries.map(
      async (query): Promise<RankedMessageList> => ({
        query,
        matchType: "lexical",
        weight: isImageSearch ? 0.6 : 1,
        points: await searchLexicalList(query, "lexical", options, branchLimit),
      }),
    ),
    ...exactPhrases.map(
      async (query): Promise<RankedMessageList> => ({
        query,
        matchType: "phrase",
        weight: 2.5,
        points: await searchLexicalList(query, "phrase", options, branchLimit),
      }),
    ),
  ]);

  const demoteAgentMessages =
    options.senderId === undefined && !queriesMentionBot(queries, exactPhrases);
  return fuseRankedMessageLists(lists, limit, {
    demoteAgentMessages,
    deduplicateAgentImages: isImageSearch,
  });
}

function getActiveMessageIndexes(database: Database) {
  let indexes = activeMessageIndexes.get(database);
  if (!indexes) {
    indexes = new Map();
    activeMessageIndexes.set(database, indexes);
  }
  return indexes;
}

function queueMessageIndex(
  database: Database,
  chatId: number,
  messageId: number,
  api?: Api,
): Promise<boolean> {
  const indexes = getActiveMessageIndexes(database);
  const key = `${chatId}:${messageId}`;
  // Edits and deletions must never overtake a write for the same Telegram ID.
  const previous = indexes.get(key) ?? Promise.resolve(false);
  const active = previous
    .then(async () => {
      const row = await getPendingMessageIndex(database, chatId, messageId);
      if (!row || (row.next_attempt_at ?? 0) > Date.now()) return false;
      let indexed = false;
      try {
        const payload = row.payload
          ? (JSON.parse(row.payload) as MessageMetadata)
          : null;
        if (APP_ENV.OPENSEARCH_URL) {
          await publishMessageRevision(row);
          const vector = payload
            ? await embedMessageForHistory(payload, api)
            : undefined;
          if (vector) await attachMessageVector(row, vector);
          indexed = payload === null || vector !== undefined;
        } else {
          indexed = await indexMessage(chatId, messageId, payload, api);
        }
      } catch (error) {
        logError("Failed to index Telegram message; will retry", {
          chatId,
          messageId,
          error,
        });
      }
      await setMessageIndexRetry(
        database,
        row,
        indexed ? null : Date.now() + MESSAGE_INDEX_RETRY_MS,
      );
      return indexed;
    })
    .catch((error) => {
      logError("Failed to process pending Telegram message", {
        chatId,
        messageId,
        error,
      });
      return false;
    });
  indexes.set(key, active);
  void active.then(() => {
    if (indexes.get(key) === active) indexes.delete(key);
  });
  return active;
}

export async function waitForMessageIndexes(
  database: Database | undefined,
  chatId: number,
): Promise<void> {
  if (APP_ENV.OPENSEARCH_URL) return;
  if (!database) return;
  const indexes = activeMessageIndexes.get(database);
  if (!indexes) return;
  const prefix = `${chatId}:`;
  await Promise.all(
    [...indexes].flatMap(([key, promise]) =>
      key.startsWith(prefix) ? [promise] : [],
    ),
  );
}

export function startMessageIndexDispatcher(
  database: Database,
  api?: Api,
): void {
  let running = false;
  const retryPending = async () => {
    if (running) return;
    running = true;
    try {
      const indexes = getActiveMessageIndexes(database);
      const due = await getDueMessageIndexes(
        database,
        MESSAGE_INDEX_RETRY_BATCH_SIZE,
      );
      await Promise.all(
        due.flatMap(({ chat_id, message_id }) =>
          indexes.has(`${chat_id}:${message_id}`)
            ? []
            : [queueMessageIndex(database, chat_id, message_id, api)],
        ),
      );
    } catch (error) {
      logError("Failed to retry pending Telegram messages", { error });
    } finally {
      running = false;
    }
  };
  void retryPending();
  setInterval(() => void retryPending(), MESSAGE_INDEX_RETRY_MS).unref();
  if (APP_ENV.OPENSEARCH_URL) {
    startImportedEmbeddingDispatcher(api);
    startLegacyPhotoRecovery(database, api);
  }
}

function startImportedEmbeddingDispatcher(api?: Api): void {
  let running = false;
  const drain = async () => {
    if (running) return;
    running = true;
    try {
      // Keep going while full batches embed cleanly; failures wait for the
      // next tick.
      for (;;) {
        const { due, embedded } = await embedImportedMessages(
          IMPORTED_EMBEDDING_BATCH_SIZE,
          (messages) => embedMessagesForHistory(messages, api),
          MESSAGE_INDEX_RETRY_MS,
        );
        if (due < IMPORTED_EMBEDDING_BATCH_SIZE || embedded < due) break;
      }
    } catch (error) {
      logError("Failed to embed imported messages", { error });
    } finally {
      running = false;
    }
  };
  void drain();
  setInterval(() => void drain(), MESSAGE_INDEX_RETRY_MS).unref();
}

function isChatMessage(
  message: RememberedMessage,
): message is RememberedMessage & {
  chat: ForwardChat & { id: number; type: string };
} {
  return (
    Number.isSafeInteger(message.chat?.id) &&
    Number.isSafeInteger(message.message_id) &&
    message.message_id > 0 &&
    Number.isFinite(message.date) &&
    message.date > 0 &&
    message.ephemeral_message_id === undefined &&
    message.receiver_user === undefined &&
    message.business_connection_id === undefined
  );
}

type RecordedMessage = { indexed: Promise<boolean> };

async function publishNewMessage(
  database: Database,
  chatId: number,
  messageId: number,
) {
  if (!APP_ENV.OPENSEARCH_URL) return;
  try {
    const row = await getPendingMessageIndex(database, chatId, messageId);
    if (row) await publishMessageRevision(row);
  } catch (error) {
    logError("Message is queued for OpenSearch publication", {
      chatId,
      messageId,
      error,
    });
  }
}

export async function rememberTelegramMessage(
  database: Database,
  message: RememberedMessage,
  fromReply = false,
  api?: Api,
  sentByAgent = false,
): Promise<RecordedMessage | undefined> {
  if (!isChatMessage(message)) return undefined;
  // Capture receipt order before resolving attachments, which can finish out
  // of order for two edits Telegram timestamps in the same second.
  const observedAt = Math.max(lastObservation + 1, Date.now() * 1_000);
  lastObservation = observedAt;
  const chatId = message.chat.id;
  try {
    const payload = await buildMessageMetadata(
      database,
      message,
      chatId,
      sentByAgent,
    );
    const saved = await saveMessageForIndexing(
      database,
      chatId,
      message.message_id,
      payload,
      message.edit_date ?? 0,
      fromReply,
      observedAt,
    );
    if (!saved) return undefined;
    await publishNewMessage(database, chatId, message.message_id);
    return {
      indexed: queueMessageIndex(database, chatId, message.message_id, api),
    };
  } catch (error) {
    logError("Failed to persist Telegram message", {
      chatId,
      messageId: message.message_id,
      error,
    });
    return undefined;
  }
}

async function forgetTelegramMessage(
  database: Database,
  chatId: number,
  messageId: number,
): Promise<void> {
  try {
    if (
      await saveMessageForIndexing(database, chatId, messageId, null, 0, false)
    ) {
      await publishNewMessage(database, chatId, messageId);
      void queueMessageIndex(database, chatId, messageId);
    }
  } catch (error) {
    logError("Failed to record Telegram message deletion", {
      chatId,
      messageId,
      error,
    });
  }
}

export function createMessageIndexTransformer(
  database: Database,
  api?: Api,
): Transformer {
  return async (prev, method, payload, signal) => {
    const response = await prev(method, payload, signal);
    const args: unknown = payload;
    if (!response.ok || !isRecord(args)) return response;

    if (method === "deleteMessage" || method === "deleteMessages") {
      const chatId =
        typeof args.chat_id === "number" || typeof args.chat_id === "string"
          ? Number(args.chat_id)
          : NaN;
      const ids =
        method === "deleteMessage" ? [args.message_id] : args.message_ids;
      if (Number.isSafeInteger(chatId) && Array.isArray(ids)) {
        await Promise.all(
          ids.flatMap((id) =>
            typeof id === "number" && id > 0
              ? [forgetTelegramMessage(database, chatId, id)]
              : [],
          ),
        );
      }
      return response;
    }

    if (
      !/^(?:send|editMessage|forwardMessage)/.test(method) ||
      args.ephemeral_message_parameters !== undefined ||
      args.business_connection_id !== undefined
    )
      return response;

    const result: unknown = response.result;
    const messages: unknown[] = Array.isArray(result) ? result : [result];
    await Promise.all(
      messages.flatMap((sent) => {
        if (!isRecord(sent) || !isRecord(sent.chat)) return [];
        const message = sent as unknown as RememberedMessage;
        const requestedTopic = args.message_thread_id;
        const hasReturnedContent =
          message.text !== undefined ||
          message.caption !== undefined ||
          message.rich_message !== undefined;
        return [
          rememberTelegramMessage(
            database,
            {
              ...message,
              ...(typeof requestedTopic === "number" && {
                message_thread_id: message.message_thread_id ?? requestedTopic,
                is_topic_message: true,
              }),
              ...(!hasReturnedContent &&
                isRecord(args.rich_message) && {
                  rich_message: args.rich_message,
                }),
            },
            false,
            api,
            true,
          ),
        ];
      }),
    );
    return response;
  };
}

function withVoiceTranscript<T extends MessageMetadata>(
  message: T,
  transcript: string,
): T {
  const { inaudible: _, ...rest } = message;
  return {
    ...rest,
    transcript,
    text: message.text.replace(INAUDIBLE_VOICE_MESSAGE, () => transcript),
  } as T;
}

async function storeVoiceTranscript(
  database: Database,
  chatId: number,
  messageId: number,
  transcript: string,
  api?: Api,
): Promise<void> {
  const updated = await updateRememberedMessage(
    database,
    chatId,
    messageId,
    (stored) =>
      stored.inaudible ? withVoiceTranscript(stored, transcript) : undefined,
  );
  if (updated) {
    await publishNewMessage(database, chatId, messageId);
    void queueMessageIndex(database, chatId, messageId, api);
  }
}

export async function rememberSentVoiceTranscript(
  database: Database,
  chatId: number,
  messageId: number,
  transcript: string,
  api?: Api,
): Promise<void> {
  const clean = transcript.trim();
  if (!clean) return;
  const updated = await updateRememberedMessage(
    database,
    chatId,
    messageId,
    (stored) => ({
      ...stored,
      transcript: clean,
      text: stored.text === "[voice]" ? clean : stored.text,
    }),
  );
  if (updated) {
    await publishNewMessage(database, chatId, messageId);
    void queueMessageIndex(database, chatId, messageId, api);
  }
}

// Stored voice messages that could not be transcribed get another paid
// attempt whenever they surface in search results or agent context.
export async function retryInaudibleVoiceMessages<T extends MessageMetadata>(
  database: Database,
  api: Api,
  messages: readonly T[],
  charge: VoiceTranscriptionCharge,
): Promise<T[]> {
  return await Promise.all(
    messages.map(async (message) => {
      const voice = message.inaudible
        ? message.media?.find((media) => media.type === "voice")
        : undefined;
      if (
        !voice?.file_id ||
        !voice.file_unique_id ||
        !(await getChatVoiceTranscriptionEnabled(database, message.chat_id))
      )
        return message;

      try {
        const transcript = await getVoiceTranscript(
          database,
          api,
          { file_id: voice.file_id, file_unique_id: voice.file_unique_id },
          charge,
        );
        if (!transcript) return message;
        await storeVoiceTranscript(
          database,
          message.chat_id,
          message.message_id,
          transcript,
          api,
        );
        return withVoiceTranscript(message, transcript);
      } catch (error) {
        logError("Failed to retry voice transcription", {
          chatId: message.chat_id,
          messageId: message.message_id,
          error,
        });
        return message;
      }
    }),
  );
}

function getRememberableUpdate(ctx: Context) {
  const { update } = ctx;
  return (
    update.message ??
    update.edited_message ??
    update.channel_post ??
    update.edited_channel_post ??
    (update.guest_message?.chat.type === "supergroup"
      ? update.guest_message
      : undefined)
  );
}

export async function rememberVoiceBeforeTranscription(
  ctx: Context,
  next: () => Promise<void>,
): Promise<void> {
  if (APP_ENV.OPENSEARCH_URL) {
    const message = getRememberableUpdate(ctx);
    if (message?.voice || message?.reply_to_message?.voice)
      await rememberIncomingMessages(ctx);
  }
  await next();
}

export async function rememberIncomingMessages(
  ctx: Context,
): Promise<RecordedMessage | undefined> {
  const message = getRememberableUpdate(ctx);
  if (!message) return undefined;

  const recorded = rememberTelegramMessage(
    ctx.database,
    message,
    false,
    ctx.api,
  );
  const reply = message.reply_to_message;
  // Recover older messages as Telegram exposes them. The reply snapshot can
  // omit information such as its own parent, so keep any existing record.
  if (reply?.chat?.id === message.chat.id) {
    await rememberTelegramMessage(ctx.database, reply, true, ctx.api);
    // A reply can transcribe a voice whose stored copy is still inaudible.
    const voice = reply.voice;
    const transcript =
      voice &&
      isTranscribedVoiceMessage(reply) &&
      !isInaudibleVoiceMessage(reply)
        ? await getCachedVoiceTranscript(ctx.database, voice.file_unique_id)
        : undefined;
    if (transcript !== undefined) {
      await storeVoiceTranscript(
        ctx.database,
        reply.chat.id,
        reply.message_id,
        transcript,
        ctx.api,
      ).catch((error) =>
        logError("Failed to store a reply's voice transcript", { error }),
      );
    }
  }
  return recorded;
}

export function setIndexedTextMessageHandler(
  handler: IndexedTextMessageHandler,
) {
  indexedTextMessageHandler = handler;
}

messagesComposer.use(async (ctx, next) => {
  const recorded = await rememberIncomingMessages(ctx);
  await next();

  const message: RememberedMessage | undefined = ctx.message;
  const sender = ctx.from;
  if (
    !message ||
    !sender ||
    sender.is_bot ||
    message.via_bot ||
    !ctx.chat ||
    hasCommandEntity(message) ||
    startsWithCommandPrefix(getMessageText(message)) ||
    (!getMessageText(message)?.trim() &&
      !message.sticker &&
      getMessageImageAttachments(message).length === 0)
  )
    return;

  const chatId = ctx.chat.id;
  void recorded?.indexed
    .then(async (indexed) => {
      if (indexed)
        await indexedTextMessageHandler?.(ctx, message, sender, chatId);
    })
    .catch((error) =>
      logError("Failed to handle indexed Telegram message", { error }),
    );
});
