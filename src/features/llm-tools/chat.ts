import { normalizeWhitespace } from "../../utils/text.ts";
import {
  MAX_LAST_MESSAGES_COUNT,
  readLastMessages,
  readMessageWindow,
} from "../last-messages.ts";
import {
  type MessageSearchWindow,
  searchMessageWindows,
} from "../message-search.ts";
import {
  type MessageMediaTypeFilter,
  type MessageMetadata,
  type MessageSearchResult,
  type MessageThreadScope,
  retryInaudibleVoiceMessages,
  waitForMessageIndexes,
} from "../messages.ts";
import { ARCHIVE_MEDIA_TYPES } from "../opensearch-messages.ts";
import { formatPdfReference, savePdfFileId } from "../pdfs.ts";
import { isPdfDocument } from "../telegram-message-content.ts";
import { toVoiceTranscriptionCharge } from "../voice-transcription.ts";
import type { FunctionToolRunner, LlmToolContext } from "./types.ts";
import {
  getFiniteNumber,
  getMissingContextResponse,
  getOptionalDate,
} from "./utils.ts";

export const stopPendingThreadsToolDefinition = {
  type: "function",
  name: "stop_pending_threads",
  description:
    "Stop all other pending threads across this Telegram chat and react 👌 to the current message. Use this when someone tells you to shut up or stop responding. If the user did not ask for anything else to respond to, call this before ignore. Otherwise continue with their remaining request.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  strict: true,
} as const;

export const executeStopPendingThreads: FunctionToolRunner = async (
  _,
  context,
) => {
  if (!context?.stopPendingThreads)
    throw new Error("Stopping threads is unavailable for this request.");
  return JSON.stringify({ stopped: await context.stopPendingThreads() });
};

export const likeToolDefinition = {
  type: "function",
  name: "like",
  description:
    "React with 👍 to the current Telegram message. Use together with ignore to like the message without sending a text reply.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  strict: true,
} as const;

export const executeLike: FunctionToolRunner = async (_, context) => {
  if (!context?.likeMessage)
    throw new Error("Liking messages is unavailable for this request.");
  if (!(await context.likeMessage()))
    throw new Error("Telegram could not add the 👍 reaction.");
  return JSON.stringify({ liked: true });
};

const chatTarget = {
  type: "string",
  enum: ["topic_thread", "group"],
  description:
    "Default to topic_thread for the current topic in a group or threaded private chat. Use group when the request calls for the entire chat, including all topics.",
} as const;

const SEARCH_CHAT_MEDIA_TYPES = ["none", ...ARCHIVE_MEDIA_TYPES] as const;
const SEARCH_CHAT_MEDIA_TYPE_SET = new Set<string>(SEARCH_CHAT_MEDIA_TYPES);
const DEFAULT_SEARCH_CHAT_LIMIT = 10;
const MAX_SEARCH_CHAT_LIMIT = 20;

export const searchChatToolDefinition = {
  type: "function",
  name: "search_chat",
  description:
    "Find remembered Telegram messages, including the bot's replies, by hybrid semantic (EmbeddingGemma 2) and bilingual lexical search. Returns matching messages with nearby messages and their reply parent when available. Photos and image documents appear as reusable tg://photo or tg://document Markdown. Pass exact IDs to read_image (in parallel) to inspect multiple top visual candidates—including captionless photos—before answering. PDF documents include pdf_... IDs readable via read_pdf. Album messages share media_group_id. Other attachments are labeled with their type and filename when available.",
  parameters: {
    type: "object",
    properties: {
      queries: {
        type: "array",
        description:
          "One or more short, focused queries (2-8 words each) for hybrid semantic and lexical search. Do not add embedding task prefixes (applied automatically). Put one topic or visual scene per query and split distinct angles into separate queries instead of one long sentence. Omit the sender's name when sender_id is set; include it only when searching by name without sender_id. For images/screenshots, pair with media_type='image' and describe visible content (an English visual query alongside Russian often helps match captionless screenshots).",
        items: {
          type: "string",
        },
      },
      target: chatTarget,
      exact_phrases: {
        type: "array",
        description:
          "Optional exact phrases for quoted wording, URLs, usernames, codes, hashes, or other identifiers. Do not use for ordinary conceptual searches.",
        items: {
          type: "string",
        },
      },
      from: {
        type: "string",
        description:
          "Optional inclusive ISO 8601 start date. Only use when the user explicitly asks for a date or time range.",
      },
      to: {
        type: "string",
        description:
          "Optional inclusive ISO 8601 end date. Only use when the user explicitly asks for a date or time range.",
      },
      sender_id: {
        type: "number",
        description:
          "Optional Telegram sender id. Only use when the user explicitly gives or requires a sender id filter.",
      },
      media_type: {
        type: "string",
        enum: SEARCH_CHAT_MEDIA_TYPES,
        description:
          "Optional media filter. Omit to search all messages. Use 'none' for text-only messages without media, 'image' for photos and image documents, or another type for specific attachments.",
      },
      limit: {
        type: "number",
        description:
          "Optional maximum number of matching conversation windows to return (1 to 20, default 10).",
        minimum: 1,
        maximum: MAX_SEARCH_CHAT_LIMIT,
      },
    },
    required: ["queries", "target"],
    additionalProperties: false,
  },
  strict: false,
} as const;

export const readLastMessagesToolDefinition = {
  type: "function",
  name: "read_last_messages",
  description:
    "Read recent remembered messages for conversation context. Returns a JSON array of message objects.",
  parameters: {
    type: "object",
    properties: {
      count: {
        type: "number",
        description:
          "How many recent messages to read, up to and including the message that started this request. Maximum is 300.",
        minimum: 1,
        maximum: MAX_LAST_MESSAGES_COUNT,
      },
      target: chatTarget,
    },
    required: ["count", "target"],
    additionalProperties: false,
  },
  strict: true,
} as const;

export const getMessageContextToolDefinition = {
  type: "function",
  name: "get_message_context",
  description:
    "Read the exact chronological neighborhood around one remembered message in the current Telegram chat or forum topic. Use this after search_chat when a result is unclear or needs more surrounding discussion. Use a message_id returned by chat context or search results; do not guess IDs or use this for broad search.",
  parameters: {
    type: "object",
    properties: {
      message_id: {
        type: "number",
        description: "The Telegram message ID to read around.",
        minimum: 1,
      },
      radius: {
        type: "number",
        description:
          "How many remembered messages to return before and after the target message.",
        minimum: 1,
        maximum: 10,
      },
    },
    required: ["message_id", "radius"],
    additionalProperties: false,
  },
  strict: true,
} as const;

function parseCount(value: unknown): number {
  const count = getFiniteNumber(value);

  if (count === undefined) {
    return 1;
  }

  return Math.max(1, Math.min(MAX_LAST_MESSAGES_COUNT, Math.floor(count)));
}

function parseMessageId(value: unknown): number | undefined {
  const messageId = getFiniteNumber(value);
  if (messageId === undefined || messageId < 1) {
    return undefined;
  }

  return Math.floor(messageId);
}

function parseRadius(value: unknown): number {
  const radius = getFiniteNumber(value);
  return Math.max(1, Math.min(10, Math.floor(radius ?? 1)));
}

function getCurrentTopicScope(context: LlmToolContext): MessageThreadScope {
  return context.threadId ?? (context.generalTopic ? null : undefined);
}

function getTargetThreadId(
  target: unknown,
  context: LlmToolContext,
): MessageThreadScope {
  return target === "group" ? undefined : getCurrentTopicScope(context);
}

function formatMessageData(
  message: MessageMetadata | MessageSearchResult,
): Record<string, unknown> {
  const data: Record<string, unknown> = {
    id: message.message_id,
    date: message.date,
    sender_id: message.sender_id,
    sender: message.sender_name,
    text: normalizeWhitespace(message.text),
  };

  if (message.type !== undefined) {
    data.type = message.type;
  }
  if (message.forward_origin !== undefined)
    data.forward_origin = message.forward_origin;
  if (message.caption !== undefined) data.caption = message.caption;
  if (message.transcript !== undefined) data.transcript = message.transcript;
  if (message.sender_is_bot !== undefined)
    data.sender_is_bot = message.sender_is_bot;
  if (message.sent_by_agent !== undefined)
    data.sent_by_agent = message.sent_by_agent;
  if (message.edited_at !== undefined) data.edited_at = message.edited_at;

  if (message.thread_id !== undefined) {
    data.thread_id = message.thread_id;
  }

  if (message.media_group_id !== undefined) {
    data.media_group_id = message.media_group_id;
  }

  if (message.reply_to_message_id !== undefined) {
    data.reply_to_id = message.reply_to_message_id;
  }

  if (message.media) {
    data.media = message.media.map(
      ({ file_id: _, file_unique_id: __, ...media }) => media,
    );
  }

  if ("score" in message) {
    data.score = message.score;
  }

  if ("queries" in message) {
    data.queries = message.queries;
  }

  return data;
}

type ToolOptions = Parameters<FunctionToolRunner>[2];

async function retryVoiceMessages<T extends MessageMetadata>(
  messages: T[],
  options: ToolOptions,
): Promise<T[]> {
  if (!options?.database || !options.api || !options.chargeCredits)
    return messages;
  return await retryInaudibleVoiceMessages(
    options.database,
    options.api,
    messages,
    toVoiceTranscriptionCharge(options.chargeCredits),
  );
}

async function enrichLegacyPdfMedia<T extends MessageMetadata>(
  messages: T[],
  options: ToolOptions,
): Promise<T[]> {
  const database = options?.database;
  if (!database) return messages;

  return await Promise.all(
    messages.map(async (message) => {
      if (!message.media?.length) return message;
      let changed = false;
      const media = await Promise.all(
        message.media.map(async (item) => {
          if (
            item.reference ||
            item.type !== "document" ||
            !item.file_id ||
            !isPdfDocument({ mime_type: item.mime_type, file_name: item.name })
          ) {
            return item;
          }
          const pdf = await savePdfFileId(database, item.file_id, {
            chatId: message.chat_id,
            fileName: item.name,
            fileSize: item.size,
          });
          changed = true;
          return { ...item, reference: formatPdfReference(pdf) };
        }),
      );
      return changed ? { ...message, media } : message;
    }),
  );
}

async function prepareMessagesForTool<T extends MessageMetadata>(
  messages: T[],
  options: ToolOptions,
): Promise<T[]> {
  return await enrichLegacyPdfMedia(
    await retryVoiceMessages(messages, options),
    options,
  );
}

function formatMessagesJson(
  messages: readonly MessageMetadata[] | readonly MessageSearchResult[],
): string {
  return JSON.stringify(messages.map(formatMessageData), null, 2);
}

const SEARCH_WINDOWS_MAX_BYTES = 15_000;
const ANCHOR_TEXT_MAX_CHARS = 800;
const NEIGHBOR_TEXT_MAX_CHARS = 240;
const utf8Encoder = new TextEncoder();

function truncateSearchText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const refs = text.match(
    /!\[[^\]]*\]\(tg:\/\/(?:photo|document)\?id=[A-Za-z0-9_-]{1,64}\)/g,
  );
  const head = `${text.slice(0, maxChars - 1).trimEnd()}…`;
  if (!refs) return head;
  const missing = refs.filter((ref) => !head.includes(ref));
  return missing.length > 0 ? `${missing.join(" ")} ${head}` : head;
}

function formatSearchWindowMessage(
  message: MessageSearchWindow["messages"][number],
): Record<string, unknown> {
  const data = formatMessageData(message);
  const text = String(data.text ?? "");
  data.text = truncateSearchText(
    text,
    message.is_anchor ? ANCHOR_TEXT_MAX_CHARS : NEIGHBOR_TEXT_MAX_CHARS,
  );
  if (data.type === "text") delete data.type;
  if (data.sender_is_bot === false) delete data.sender_is_bot;
  if (Array.isArray(data.media)) {
    const remaining = data.media.filter(
      (item) =>
        !(
          typeof item === "object" &&
          item !== null &&
          "reference" in item &&
          typeof item.reference === "string" &&
          String(data.text).includes(item.reference)
        ),
    );
    if (remaining.length === 0) delete data.media;
    else data.media = remaining;
  }
  if (message.is_anchor) data.is_anchor = true;
  if (message.is_reply_context) data.is_reply_context = true;
  return data;
}

export function formatSearchWindowsJson(
  windows: readonly MessageSearchWindow[],
  maxBytes = SEARCH_WINDOWS_MAX_BYTES,
): string {
  const formatted = windows.map((window) => ({
    anchor_ids: window.anchor_ids,
    score: Number(window.score.toFixed(4)),
    queries: window.queries,
    matched_by: window.matched_by,
    messages: window.messages.map(formatSearchWindowMessage),
  }));

  let json = JSON.stringify(formatted);
  if (utf8Encoder.encode(json).length <= maxBytes) return json;

  // Trim non-anchor neighbors from lowest-ranked windows first so every anchor fits.
  for (let i = formatted.length - 1; i >= 0; i--) {
    formatted[i].messages = formatted[i].messages.filter(
      (message) => message.is_anchor === true,
    );
    json = JSON.stringify(formatted);
    if (utf8Encoder.encode(json).length <= maxBytes) return json;
  }

  for (const window of formatted) {
    for (const message of window.messages) {
      message.text = truncateSearchText(
        String(message.text ?? ""),
        NEIGHBOR_TEXT_MAX_CHARS,
      );
    }
  }
  return JSON.stringify(formatted);
}

export function formatMessageContextJson(
  targetMessageId: number,
  radius: number,
  messages: readonly MessageMetadata[],
): string {
  return JSON.stringify(
    {
      message_id: targetMessageId,
      radius,
      target_found: messages.some(
        (message) => message.message_id === targetMessageId,
      ),
      messages: messages.map((message) => ({
        ...formatMessageData(message),
        is_target: message.message_id === targetMessageId,
      })),
    },
    null,
    2,
  );
}

function parseMediaType(value: unknown): MessageMediaTypeFilter | undefined {
  return typeof value === "string" && SEARCH_CHAT_MEDIA_TYPE_SET.has(value)
    ? (value as MessageMediaTypeFilter)
    : undefined;
}

function parseSearchLimit(value: unknown): number {
  const limit = getFiniteNumber(value);
  if (limit === undefined) return DEFAULT_SEARCH_CHAT_LIMIT;
  return Math.max(1, Math.min(MAX_SEARCH_CHAT_LIMIT, Math.floor(limit)));
}

export const executeSearchChat: FunctionToolRunner = async (
  args,
  context,
  options,
) => {
  const missingContext = getMissingContextResponse("search chat", context);
  if (missingContext || !context) {
    return missingContext ?? "";
  }

  const queries = Array.isArray(args?.queries)
    ? args.queries.filter((query): query is string => typeof query === "string")
    : [];
  const exactPhrases = Array.isArray(args?.exact_phrases)
    ? args.exact_phrases.filter(
        (phrase): phrase is string => typeof phrase === "string",
      )
    : [];
  await waitForMessageIndexes(options?.database, context.chatId);
  const results = await searchMessageWindows(
    {
      queries,
      exactPhrases,
      from: getOptionalDate(args?.from),
      to: getOptionalDate(args?.to),
      chatId: context.chatId,
      threadId: getTargetThreadId(args?.target, context),
      senderId: getFiniteNumber(args?.sender_id),
      mediaType: parseMediaType(args?.media_type),
      ...(context.messageId > 0 ? { excludeMessageId: context.messageId } : {}),
      limit: parseSearchLimit(args?.limit),
    },
    options?.database,
  );
  const windows = await Promise.all(
    results.map(async (window) => ({
      ...window,
      messages: await prepareMessagesForTool(window.messages, options),
    })),
  );

  return formatSearchWindowsJson(windows);
};

export const executeGetMessageContext: FunctionToolRunner = async (
  args,
  context,
  options,
) => {
  const missingContext = getMissingContextResponse(
    "get message context",
    context,
  );
  if (missingContext || !context) {
    return missingContext ?? "";
  }

  const messageId = parseMessageId(args?.message_id);
  if (messageId === undefined) {
    return JSON.stringify({
      error: "message_id must be a positive finite number",
    });
  }

  const radius = parseRadius(args?.radius);
  const messages = await readMessageWindow({
    database: options?.database,
    chatId: context.chatId,
    anchorMessageId: messageId,
    before: radius,
    after: radius,
    threadId: getCurrentTopicScope(context),
  });

  return formatMessageContextJson(
    messageId,
    radius,
    await prepareMessagesForTool(messages, options),
  );
};

export const executeReadLastMessages: FunctionToolRunner = async (
  args,
  context,
  options,
) => {
  const missingContext = getMissingContextResponse(
    "read last messages",
    context,
  );
  if (missingContext || !context) {
    return missingContext ?? "";
  }

  const anchorMessageId = context.messageId;
  const messages = await readLastMessages(parseCount(args?.count), {
    database: options?.database,
    chatId: context.chatId,
    ...(anchorMessageId > 0 ? { messageId: anchorMessageId } : {}),
    threadId: getTargetThreadId(args?.target, context),
  });

  return formatMessagesJson(await prepareMessagesForTool(messages, options));
};
