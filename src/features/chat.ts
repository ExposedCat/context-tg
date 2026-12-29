import { createDebug } from "@grammyjs/debug";
import { type Api, Composer, InputFile } from "grammy";
import type { Context } from "../bot.ts";
import {
  getRichMarkdownVisualBlocks,
  normalizeRichMarkdown,
  stripRichMarkdownVisualBlocks,
} from "../utils/markdown.ts";
import {
  escapeHtml,
  normalizeWhitespace,
  truncateCodePoints,
} from "../utils/text.ts";
import {
  AGENTS,
  type AgentDefinition,
  getAgentById,
  guestAgent,
  normalAgent,
  referencesMessageAgent,
  resolveMessageAgent,
  resolveMessageAgentTrigger,
  stripMessageAgentName,
} from "./agents/index.ts";
import { isBotAdmin } from "./authorization.ts";
import { areAutomaticResponsesBanished } from "./banish.ts";
import { parseDanbooruOptions } from "./danbooru-options.ts";
import type { Database } from "./database.ts";
import { APP_ENV } from "./env.ts";
import {
  ForwardBatcher,
  type ForwardedMessage,
  isForwardedMessage,
  isSelfForward,
} from "./forwarded-replies.ts";
import {
  getGuestContentFingerprint,
  getGuestConversationKey,
  getGuestInlineMessageId,
  getGuestMessageScope,
} from "./guest-threads.ts";
import { insertHtmlVisuals, renderHtmlVisual } from "./html-visuals.ts";
import {
  downloadTelegramImageDataUrl,
  formatImageMarkdown,
  getImageById,
  getRichMessageImageIds,
  RICH_MESSAGE_IMAGE_MARKDOWN_PATTERN,
  resolveRichMessageImageMedia,
  saveImage,
  saveImageFileId,
  stripRichMessageImages,
} from "./images.ts";
import { readLastMessages, readMediaGroupMessages } from "./last-messages.ts";
import {
  createLlmSteeringInput,
  getLlmErrorCode,
  getLlmErrorLabel,
  type LlmCitation,
  type LlmDebugInfo,
  type LlmImageInput,
  type LlmProgressSegment,
  LlmRequestError,
  type LlmRequestInput,
  type LlmRequestMessageInput,
  type LlmRequestOptions,
  type LlmResponse,
  type LlmToolContext,
  type LlmToolError,
  type ModelRoutingGoal,
  requestLlm,
  requestModelRoute,
  requestThreadName,
  type ToolName,
} from "./llm.ts";
import { LlmToolBudget } from "./llm-budget.ts";
import { LLM_DEPLOYMENTS } from "./llm-deployments.ts";
import {
  getChatDebugMode,
  getChatProgressEnabled,
  getChatRouterEnabled,
} from "./llm-models.ts";
import { createProgressUpdates } from "./llm-progress.ts";
import {
  formatPromptMessageXml,
  formatSystemPromptMessageXml,
  getPromptDateTimeFromEpochSeconds,
  type PromptMessageAttributes,
  type PromptReplyReference,
} from "./llm-prompt.ts";
import { getMainProviderFailure } from "./llm-provider.ts";
import { LlmSteering } from "./llm-steering.ts";
import { MediaGroupCollector } from "./media-group-collector.ts";
import { startsWithCommandPrefix } from "./message-filter.ts";
import { advanceMessageInterval } from "./message-intervals.ts";
import { getRememberedMessage } from "./message-journal.ts";
import {
  type MessageMetadata,
  rememberTelegramMessage,
  retryInaudibleVoiceMessages,
} from "./messages.ts";
import { formatPdfReference, savePdfFileId } from "./pdfs.ts";
import {
  formatLivePollContextXml,
  linkPollsToThread,
  type PollWakeEvent,
  updatePollResponseId,
} from "./polls.ts";
import { PROACTIVE_TRIGGER_CHANCE } from "./proactive.ts";
import {
  AGENT_STOP_REASON,
  cancelTask,
  completeTask,
  createTask,
  createTaskAbortController,
  deleteTaskAbortController,
  getTask,
  hasResumableTask,
  notifyAgentStoppedTask,
  stopPendingThreads,
  type TaskStatus,
} from "./tasks.ts";
import {
  createMessageReactionTracker,
  getMessageTopicId,
  getMessageTopicScope,
  isImplicitTopicReply,
  disabledLinkPreviewOptions as linkPreviewOptions,
} from "./telegram.ts";
import {
  getMessageImageAttachments,
  getMessagePdfAttachments,
  getQuoteText,
  getRichMessageText,
  isRecord,
  joinTextParts,
  type PhotoSize,
  type TelegramDocument,
  type TelegramImageAttachment,
  type TelegramRichMessage,
  type TelegramTextQuote,
} from "./telegram-message-content.ts";
import { createLlmCallTelemetry } from "./telemetry.ts";
import { countTextTokens } from "./text-tokens.ts";
import {
  type CreateThread,
  getGuestThreadLink,
  getLatestTopicThread,
  getThread,
  getUniqueGuestResponseByContent,
  saveGuestResponseThread,
  saveGuestThreadLink,
  saveThread,
  type Thread,
} from "./threads.ts";
import {
  type CreditCharge,
  CreditLimitError,
  createChatCreditCharge,
  createChatTextCreditCharge,
  createCreditCharge,
  createTextCreditCharge,
  getUsageOwner,
  handleUsageCommand,
  hasUsageRemaining,
  parseGuestUsageCommand,
} from "./usage.ts";
import {
  isTranscribedVoiceMessage,
  toVoiceTranscriptionCharge,
} from "./voice-transcription.ts";

type LlmContextMessage = ForwardedMessage & {
  message_id?: number;
  date?: number;
  message_thread_id?: number;
  media_group_id?: string;
  text?: string;
  caption?: string;
  from?: TelegramUser;
  sender_chat?: TelegramChat;
  origin?: MessageOrigin;
  forward_origin?: MessageOrigin;
  forward_from?: TelegramUser;
  forward_from_chat?: TelegramChat;
  forward_signature?: string;
  animation?: unknown;
  audio?: unknown;
  photo?: PhotoSize[];
  document?: TelegramDocument;
  paid_media?: unknown;
  video?: unknown;
  voice?: unknown;
  sticker?: TelegramSticker;
  rich_message?: TelegramRichMessage;
  via_bot?: TelegramUser;
  guest_bot_caller_user?: TelegramUser;
  guest_bot_caller_chat?: TelegramChat;
};

type TextMessage = LlmContextMessage & {
  message_id: number;
  chat?: TelegramChat;
  message_thread_id?: number;
  is_topic_message?: boolean;
  forum_topic_created?: unknown;
  quote?: TelegramTextQuote;
  reply_to_message?: TextMessage;
  external_reply?: LlmContextMessage;
};

type ProactiveTriggerMessage = {
  message_id: number;
  chat?: TelegramChat;
  message_thread_id?: number;
  media_group_id?: string;
  is_topic_message?: boolean;
  text?: string;
  caption?: string;
  from?: TelegramUser;
  sender_chat?: TelegramChat;
  origin?: MessageOrigin;
  quote?: TelegramTextQuote;
  sticker?: TelegramSticker;
  reply_to_message?: {
    message_id: number;
    message_thread_id?: number;
    media_group_id?: string;
    is_topic_message?: boolean;
    from?: TelegramUser;
    text?: string;
    caption?: string;
    sticker?: TelegramSticker;
  };
  external_reply?: LlmContextMessage;
};

type TelegramUser = {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
};

type TelegramChat = {
  id?: number;
  type?: string;
  is_forum?: boolean;
  first_name?: string;
  last_name?: string;
  title?: string;
  username?: string;
};

type MessageOrigin = { date?: number } & (
  | { type: "user"; sender_user: TelegramUser }
  | { type: "hidden_user"; sender_user_name: string }
  | { type: "chat"; sender_chat: TelegramChat; author_signature?: string }
  | { type: "channel"; chat: TelegramChat; author_signature?: string }
);

type TelegramSticker = {
  emoji?: string;
};

type LlmRequestSourceMessage = {
  text: string;
  message: LlmContextMessage | undefined;
  imageMessages?: LlmContextMessage[];
  imageAttachments?: TelegramImageAttachment[];
  expandReplyAlbum?: boolean;
};

type SentRichMarkdownMessage = {
  message_id: number;
  text: string;
};

type GuestResponseReference = {
  inline_message_id: string;
  content_fingerprint?: string;
};

type GuestResponseDelivery = {
  sentMessages: SentRichMarkdownMessage[];
  responseReferences: GuestResponseReference[];
};

const logDebug = createDebug("app:chat:debug");
const logError = createDebug("app:chat:error");

export const chatComposer = new Composer<Context>();

const TELEGRAM_RICH_MESSAGE_CHUNK_SIZE_BYTES = 30_000;
const GUEST_RESULT_DESCRIPTION_LENGTH = 120;
const SLOW_RESPONSE_REACTION_DELAY_MS = 5_000;
const PROACTIVE_CONTEXT_MESSAGE_COUNT = 10;
const PROACTIVE_TASK_TEXT = "Proactive response";
const X_POST_BOT_ID = 6361268755;
const MEDIA_GROUP_IDLE_MS = 1_000;
const MEDIA_GROUP_MAX_AGE_MS = 30_000;
const MEDIA_GROUP_MAX_PENDING_GROUPS = 1_000;
const MEDIA_GROUP_MAX_ITEMS = 10;
const incomingMediaGroups = new MediaGroupCollector<TextMessage>({
  idleMs: MEDIA_GROUP_IDLE_MS,
  maxAgeMs: MEDIA_GROUP_MAX_AGE_MS,
  maxGroups: MEDIA_GROUP_MAX_PENDING_GROUPS,
  maxItemsPerGroup: MEDIA_GROUP_MAX_ITEMS,
});
const PROACTIVE_DISABLED_TOOLS = new Set<ToolName>([
  "stop_pending_threads",
  "generate_image",
  "schedule_message",
  "cron_message",
  "get_scheduled_messages",
  "cancel_scheduled_message",
  "remember",
  "forget",
  "create_poll",
  "close_poll",
  "update_poll_watch",
  "reply_with_voice",
]);
const UNSUPPORTED_CAPTIONED_MEDIA_TYPES = [
  { key: "animation", label: "animation" },
  { key: "audio", label: "audio" },
  { key: "document", label: "document" },
  { key: "paid_media", label: "paid" },
  { key: "video", label: "video" },
  { key: "voice", label: "voice" },
] as const satisfies ReadonlyArray<{
  key: keyof TextMessage;
  label: string;
}>;

function getMessageText(message: LlmContextMessage): string | undefined {
  const text =
    message.text ?? message.caption ?? getRichMessageText(message.rich_message);
  return text === undefined ? undefined : parseDanbooruOptions(text).text;
}

// Only the incoming message and its immediate reply count, never reply chains,
// thread history, model instructions, tool schemas, or downloaded media.
export function getUserInputLimitError(
  message: TextMessage,
): string | undefined {
  const reply = getReplyContext(message, getActualReply(message));
  const rawText = (item: LlmContextMessage | undefined) =>
    item?.text ?? item?.caption ?? getRichMessageText(item?.rich_message) ?? "";
  const tokens =
    countTextTokens(rawText(message)) +
    countTextTokens(rawText(reply) || getQuoteText(message.quote) || "");
  return tokens > APP_ENV.LLM_MAX_USER_INPUT_TOKENS
    ? `Your message and the message you replied to exceed the ${APP_ENV.LLM_MAX_USER_INPUT_TOKENS.toLocaleString("en-US")}-token input limit. Please shorten the message or quoted text.`
    : undefined;
}

function collectRichMessageXLinks(value: unknown, links: Set<string>): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(/https?:\/\/[^\s<>"'()[\]]+/gi)) {
      const url = URL.parse(match[0]);
      if (url?.hostname === "x.com" || url?.hostname === "www.x.com") {
        links.add(match[0]);
      }
    }
  } else if (Array.isArray(value)) {
    for (const item of value) collectRichMessageXLinks(item, links);
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) {
      collectRichMessageXLinks(item, links);
    }
  }
}

function getBotPostXLinks(ctx: Context, message: TextMessage) {
  if (
    ctx.from?.id !== X_POST_BOT_ID ||
    !ctx.from.is_bot ||
    ctx.me.id === X_POST_BOT_ID ||
    !message.rich_message ||
    isForwardedMessage(message)
  ) {
    return undefined;
  }
  const links = new Set<string>();
  collectRichMessageXLinks(message.rich_message, links);
  return links.size ? links : undefined;
}

function formatStickerMarker(emoji: string | undefined): string {
  const trimmedEmoji = emoji?.trim();
  return trimmedEmoji ? `[sticker ${trimmedEmoji}]` : "[sticker]";
}

function getStickerMarker(
  message: LlmContextMessage | undefined,
): string | undefined {
  return message?.sticker
    ? formatStickerMarker(message.sticker.emoji)
    : undefined;
}

function getUnsupportedCaptionedMediaLabel(
  message: LlmContextMessage,
): string | undefined {
  if (
    hasImageAttachments(message) ||
    hasPdfAttachments(message) ||
    isTranscribedVoiceMessage(message)
  ) {
    return undefined;
  }

  return UNSUPPORTED_CAPTIONED_MEDIA_TYPES.find(
    ({ key }) => message[key] !== undefined,
  )?.label;
}

function buildLlmMessageText(message: LlmContextMessage, text: string): string {
  const label = getUnsupportedCaptionedMediaLabel(message);

  return label ? `[Unsupported ${label} media]\n${text}` : text;
}

function getLlmContextText(
  message: LlmContextMessage | undefined,
): string | undefined {
  const text = message && getMessageText(message);
  return message && text && !startsWithCommandPrefix(text)
    ? buildLlmMessageText(message, text)
    : undefined;
}

function getTelegramChatName(
  chat: TelegramChat | undefined,
): string | undefined {
  if (!chat) {
    return undefined;
  }

  if (chat.title) {
    return chat.username ? `${chat.title} (@${chat.username})` : chat.title;
  }

  return getTelegramUserName(chat);
}

function getTelegramUserName(
  user: TelegramUser | TelegramChat | undefined,
): string | undefined {
  if (!user) {
    return undefined;
  }

  const name = [user.first_name, user.last_name].filter(Boolean).join(" ");
  if (name && user.username) {
    return `${name} (@${user.username})`;
  }

  return name || (user.username ? `@${user.username}` : String(user.id ?? ""));
}

function getMessageOriginSenderName(
  origin: MessageOrigin | undefined,
): string | undefined {
  switch (origin?.type) {
    case "user":
      return getTelegramUserName(origin.sender_user);
    case "hidden_user":
      return origin.sender_user_name;
    case "chat":
      return origin.author_signature ?? getTelegramChatName(origin.sender_chat);
    case "channel":
      return origin.author_signature ?? getTelegramChatName(origin.chat);
    default:
      return undefined;
  }
}

function getMessageSenderName(
  message: LlmContextMessage | undefined,
  fallback: string,
): string {
  const senderName =
    getTelegramChatName(message?.sender_chat) ??
    getTelegramUserName(message?.from) ??
    getMessageOriginSenderName(message?.origin);

  return senderName?.trim() ? senderName : fallback;
}

function getLlmMessageContent(
  message: LlmContextMessage | undefined,
  text?: string,
  photoMarkdown?: string,
): string | undefined {
  const messageText =
    message && text !== undefined
      ? buildLlmMessageText(message, text)
      : getLlmContextText(message);
  const parts = [getStickerMarker(message), photoMarkdown, messageText].filter(
    (part): part is string => part !== undefined && part.trim() !== "",
  );

  return parts.length > 0 ? parts.join("\n") : undefined;
}

async function getMessageImageMarkdown(
  database: Database,
  message: LlmContextMessage | undefined,
): Promise<string | undefined> {
  const markdown = await Promise.all(
    getMessageImageAttachments(message).map(async ({ fileId, mediaType }) => {
      const image = await saveImageFileId(database, fileId, mediaType);
      return formatImageMarkdown(image.id, image.media_type);
    }),
  );
  return joinTextParts(markdown, "\n");
}

async function getMessagePdfReferences(
  database: Database,
  chatId: number | undefined,
  message: LlmContextMessage | undefined,
): Promise<string | undefined> {
  const references = await Promise.all(
    getMessagePdfAttachments(message).map(async (attachment) => {
      const pdf = await savePdfFileId(database, attachment.fileId, {
        chatId,
        fileName: attachment.fileName,
        fileSize: attachment.fileSize,
      });
      return formatPdfReference(pdf);
    }),
  );
  return joinTextParts(references, "\n");
}

async function getMessageAttachmentMarkdown(
  database: Database,
  chatId: number | undefined,
  message: LlmContextMessage | undefined,
): Promise<string | undefined> {
  const [imageMarkdown, pdfReferences] = await Promise.all([
    getMessageImageMarkdown(database, message),
    getMessagePdfReferences(database, chatId, message),
  ]);
  return joinTextParts([imageMarkdown, pdfReferences], "\n");
}

async function getMessagesAttachmentMarkdown(
  database: Database,
  chatId: number | undefined,
  messages: LlmContextMessage[],
): Promise<string | undefined> {
  const markdown = await Promise.all(
    messages.map((message) =>
      getMessageAttachmentMarkdown(database, chatId, message),
    ),
  );

  return joinTextParts(markdown, "\n");
}

function hasImageAttachments(message: LlmContextMessage | undefined): boolean {
  return getMessageImageAttachments(message).length > 0;
}

function hasPdfAttachments(message: LlmContextMessage | undefined): boolean {
  return getMessagePdfAttachments(message).length > 0;
}

function hasReadableAttachments(
  message: LlmContextMessage | undefined,
): boolean {
  return hasImageAttachments(message) || hasPdfAttachments(message);
}

export function getMessagesImageAttachments(
  messages: LlmContextMessage[],
): TelegramImageAttachment[] {
  return messages.flatMap(getMessageImageAttachments);
}

function hasMessagesImageAttachments(messages: LlmContextMessage[]): boolean {
  return getMessagesImageAttachments(messages).length > 0;
}

function hasMessagesPdfAttachments(messages: LlmContextMessage[]): boolean {
  return messages.some(hasPdfAttachments);
}

function hasMessagesReadableAttachments(
  messages: LlmContextMessage[],
): boolean {
  return (
    hasMessagesImageAttachments(messages) || hasMessagesPdfAttachments(messages)
  );
}

async function collectMediaGroupMessages(
  chatId: number,
  message: TextMessage,
): Promise<TextMessage[]> {
  if (!message.media_group_id) {
    return [message];
  }

  return await incomingMediaGroups.collect(
    `${chatId}:${message.media_group_id}`,
    message,
  );
}

function selectGuestMediaGroupMessage(
  messages: TextMessage[],
): TextMessage | undefined {
  return (
    messages.find((message) => getMessageText(message)?.trim()) ??
    messages.find(hasReadableAttachments)
  );
}

function selectNormalMediaGroupMessage(
  messages: TextMessage[],
  ownUsername: string,
  botId: number,
  privateChat: boolean,
  routerEnabled = false,
): TextMessage | undefined {
  const groupHasReadableMedia = hasMessagesReadableAttachments(messages);
  const normalMessage = messages.find((message) => {
    const text = getMessageText(message);
    const reply = getActualReply(message);
    const addressed = text ? isAddressed(text, ownUsername) : false;
    const directReply = isDirectReplyToBot(reply, botId);
    return (
      (Boolean(text?.trim()) ||
        ((directReply || privateChat) && groupHasReadableMedia)) &&
      !startsWithCommandPrefix(text) &&
      (addressed || directReply || privateChat)
    );
  });
  if (normalMessage || !routerEnabled) return normalMessage;

  // Smart replies add triggers after ordinary conversation handling.
  const eligible = messages.filter((message) => {
    const text = getMessageText(message);
    return (
      !startsWithCommandPrefix(text) &&
      (isForwardedMessage(message)
        ? !isSelfForward(message, botId)
        : text && referencesMessageAgent(text, ownUsername))
    );
  });
  return (
    eligible.find((message) => getMessageText(message)?.trim()) ??
    eligible.find(hasImageAttachments) ??
    eligible[0]
  );
}

function isAddressed(text: string, ownUsername: string): boolean {
  return Boolean(resolveMessageAgent(text, ownUsername));
}

function isDirectReplyToBot(
  reply: TextMessage | undefined,
  botId: number,
): boolean {
  return reply?.from?.id === botId;
}

async function smartRepliesEnabled(
  ctx: Context,
  database: Database,
  message: TextMessage,
  linkedBotPost = false,
): Promise<boolean> {
  return Boolean(
    ctx.chat &&
      LLM_DEPLOYMENTS.router.deploymentName &&
      (ctx.from?.is_bot !== true || linkedBotPost) &&
      (await getChatRouterEnabled(database, ctx.chat.id)) &&
      !(await areAutomaticResponsesBanished(database, ctx.chat.id, message)),
  );
}

export async function isSmartForwardUpdate(
  ctx: Context,
  database: Database,
): Promise<boolean> {
  const message = ctx.message as TextMessage | undefined;
  if (
    !message ||
    (ctx.chat?.type !== "group" && ctx.chat?.type !== "supergroup") ||
    !isForwardedMessage(message) ||
    isSelfForward(message, ctx.me.id)
  ) {
    return false;
  }
  const text = getMessageText(message);
  return (
    !startsWithCommandPrefix(text) &&
    !(text && isAddressed(text, ctx.me.username)) &&
    !isDirectReplyToBot(getActualReply(message), ctx.me.id) &&
    (await smartRepliesEnabled(ctx, database, message))
  );
}

function getActualReply(message: TextMessage): TextMessage | undefined {
  const reply = message.reply_to_message;

  return isImplicitTopicReply(message, reply) ? undefined : reply;
}

function getQuoteReplyContextText(message: TextMessage): string | undefined {
  const quote = getQuoteText(message.quote);

  return quote && !startsWithCommandPrefix(quote) ? quote : undefined;
}

function getReplyContext(
  message: TextMessage,
  reply: TextMessage | undefined,
): LlmContextMessage | undefined {
  if (reply) {
    return reply;
  }

  return message.external_reply;
}

function getMessageSenderId(
  message: LlmContextMessage | undefined,
): number | undefined {
  return message?.sender_chat?.id ?? message?.from?.id;
}

function getMessageLocalDateTime(
  message: LlmContextMessage | undefined,
): { date: string; time: string } | undefined {
  return getPromptDateTimeFromEpochSeconds(message?.date);
}

function getMessageXmlAttributes(
  message: LlmContextMessage | undefined,
  senderFallback: string,
): PromptMessageAttributes {
  const dateTime = getMessageLocalDateTime(message);

  return {
    id: message?.message_id,
    type: isTranscribedVoiceMessage(message) ? "voice" : undefined,
    sender: getMessageSenderName(message, senderFallback),
    sender_id: getMessageSenderId(message),
    media_group_id: message?.media_group_id,
    date: dateTime?.date,
    time: dateTime?.time,
  };
}

function getForwardedFromXmlAttributes(
  message: LlmContextMessage | undefined,
): PromptMessageAttributes | undefined {
  if (!message || !isForwardedMessage(message)) return undefined;

  const origin = message.forward_origin;
  const dateTime = getPromptDateTimeFromEpochSeconds(
    origin?.date ?? message.forward_date,
  );
  if (origin) {
    const chat =
      origin.type === "channel"
        ? origin.chat
        : origin.type === "chat"
          ? origin.sender_chat
          : undefined;
    const sender =
      getTelegramChatName(chat) || getMessageOriginSenderName(origin);
    return {
      sender: sender?.trim() || "Unknown",
      sender_id: origin.type === "user" ? origin.sender_user.id : chat?.id,
      ...dateTime,
    };
  }

  const legacyUser = message.forward_from;
  const hiddenName = message.forward_sender_name?.trim();
  const legacyChat = hiddenName ? undefined : message.forward_from_chat;
  const sender =
    getTelegramUserName(legacyUser) ||
    hiddenName ||
    getTelegramChatName(legacyChat) ||
    message.forward_signature;
  return {
    sender: sender?.trim() || "Unknown",
    sender_id: legacyUser?.id ?? legacyChat?.id,
    ...dateTime,
  };
}

function getPromptReplyReference(
  message: LlmContextMessage | undefined,
  excerpt: string | undefined,
): PromptReplyReference | undefined {
  if (!message && !excerpt) return undefined;

  return {
    attributes: getMessageXmlAttributes(message, "Unknown"),
    excerpt,
    forwardedFrom: getForwardedFromXmlAttributes(message),
  };
}

async function formatRegularLlmMessage(
  database: Database,
  message: LlmContextMessage | undefined,
  text?: string,
  replyToMessageId?: number,
  chatId?: number,
): Promise<string | undefined> {
  const content = getLlmMessageContent(
    message,
    text,
    await getMessageAttachmentMarkdown(database, chatId, message),
  );

  if (!content) {
    return undefined;
  }

  return formatPromptMessageXml(
    getMessageXmlAttributes(message, "Unknown"),
    content,
    {
      forwardedFrom: getForwardedFromXmlAttributes(message),
      ...(replyToMessageId !== undefined && {
        reply: { attributes: { id: replyToMessageId } },
      }),
    },
  );
}

async function formatCurrentLlmMessage(
  database: Database,
  message: TextMessage,
  text: string,
  replyContext: LlmContextMessage | undefined,
  imageMessages: LlmContextMessage[] = [message],
): Promise<string> {
  const content =
    getLlmMessageContent(
      message,
      text,
      await getMessagesAttachmentMarkdown(
        database,
        message.chat?.id,
        imageMessages,
      ),
    ) ?? text;
  return formatPromptMessageXml(
    getMessageXmlAttributes(message, "User"),
    content,
    {
      reply: getPromptReplyReference(
        replyContext,
        getQuoteReplyContextText(message),
      ),
      forwardedFrom: getForwardedFromXmlAttributes(message),
    },
  );
}

async function getRememberedReplyChain(
  database: Database,
  message: TextMessage,
  reply: TextMessage | undefined,
) {
  const chatId = message.chat?.id;
  if (!reply || chatId === undefined) return [];

  const topic = getMessageTopicId(message, reply);
  const chain: MessageMetadata[] = [];
  let messageId = reply.message_id;
  try {
    // The Bot API returns only the immediate parent. Follow stored reply IDs
    // for the two preceding turns and never cross a topic or follow a cycle.
    while (chain.length < 3) {
      const parent = await getRememberedMessage(database, chatId, messageId);
      if (!parent || parent.thread_id !== topic) break;
      chain.push(parent);
      if (
        parent.reply_to_message_id === undefined ||
        parent.reply_to_message_id >= messageId
      )
        break;
      messageId = parent.reply_to_message_id;
    }
  } catch (error) {
    logError("Could not read the remembered reply chain", {
      chatId,
      messageId,
      error,
    });
  }
  return chain;
}

async function buildReplyRequestMessages(
  database: Database,
  message: TextMessage,
  text: string,
  replyContext: LlmContextMessage | undefined,
  imageMessages: LlmContextMessage[] = [message],
  includeStoredReplyChain = true,
  voice?: { api: Api; charge: CreditCharge },
): Promise<LlmRequestSourceMessage[]> {
  const currentMessageText = await formatCurrentLlmMessage(
    database,
    message,
    text,
    replyContext,
    imageMessages,
  );
  const quoteText = getQuoteReplyContextText(message);
  const reply = getActualReply(message);
  const chain = includeStoredReplyChain
    ? await getRememberedReplyChain(database, message, reply)
    : [];
  const [storedReply, ...ancestors] = voice
    ? await retryInaudibleVoiceMessages(
        database,
        voice.api,
        chain,
        toVoiceTranscriptionCharge(voice.charge),
      )
    : chain;
  const deliveredReplyText =
    replyContext && (!quoteText || hasReadableAttachments(replyContext))
      ? await formatRegularLlmMessage(
          database,
          replyContext,
          quoteText ? "" : undefined,
          storedReply?.reply_to_message_id,
          message.chat?.id,
        )
      : undefined;
  const replyMessageText =
    deliveredReplyText ??
    (!quoteText && storedReply
      ? formatStoredMessageXml(storedReply)
      : undefined);

  const livePollContext =
    message.chat?.id !== undefined && reply?.message_id !== undefined
      ? await formatLivePollContextXml(
          database,
          message.chat.id,
          reply.message_id,
        )
      : undefined;

  return [
    ...ancestors.reverse().map((ancestor) => ({
      text: formatStoredMessageXml(ancestor),
      message: { message_id: ancestor.message_id },
    })),
    ...(replyMessageText
      ? [
          {
            text: replyMessageText,
            message: replyContext,
            expandReplyAlbum: replyContext === reply,
          },
        ]
      : []),
    ...(livePollContext ? [{ text: livePollContext, message: undefined }] : []),
    { text: currentMessageText, message, imageMessages },
  ];
}

function getLlmToolContext(
  chatId: number,
  message: TextMessage,
): LlmToolContext {
  const reply = getActualReply(message);
  const topicScope = getMessageTopicScope(message, reply);

  return {
    chatId,
    messageId: message.message_id,
    userId: message.from?.id,
    userName: getTelegramUserName(message.from),
    replyMessageId: reply?.message_id,
    threadId: topicScope ?? undefined,
    ...(topicScope === null ? { generalTopic: true } : {}),
    danbooru: parseDanbooruOptions(message.text ?? message.caption ?? "")
      .overrides,
  };
}

async function downloadImageDataUrl(
  ctx: Context,
  attachment: TelegramImageAttachment,
  signal?: AbortSignal,
): Promise<LlmImageInput> {
  return {
    image_url: await downloadTelegramImageDataUrl(
      ctx.api,
      attachment.fileId,
      attachment.mimeType,
      signal,
    ),
    detail: "auto",
  };
}

async function buildLlmRequestInput(
  ctx: Context,
  text: string,
  message: LlmContextMessage | undefined,
  signal?: AbortSignal,
  imageMessages: LlmContextMessage[] = message ? [message] : [],
  attachments = getMessagesImageAttachments(imageMessages),
): Promise<LlmRequestMessageInput> {
  if (attachments.length === 0) {
    return text;
  }

  return {
    text,
    images: await Promise.all(
      attachments.map((attachment) =>
        downloadImageDataUrl(ctx, attachment, signal),
      ),
    ),
  };
}

async function expandReplyAlbum(
  ctx: Context,
  source: LlmRequestSourceMessage,
  includedMessageIds: ReadonlySet<number | undefined>,
): Promise<LlmRequestSourceMessage[]> {
  const albumId = source.message?.media_group_id;
  if (!source.expandReplyAlbum || !albumId || !ctx.chat) {
    return [source];
  }

  try {
    const album = await readMediaGroupMessages(albumId, {
      database: ctx.database,
      chatId: ctx.chat.id,
    });
    const siblings = await Promise.all(
      album
        .filter((message) => !includedMessageIds.has(message.message_id))
        .map(async (message): Promise<LlmRequestSourceMessage> => {
          const images = await Promise.all(
            getRichMessageImageIds(message.text).map((id) =>
              getImageById(ctx.database, id),
            ),
          );
          return {
            text: formatStoredMessageXml(message),
            message: { message_id: message.message_id },
            imageAttachments: images.flatMap((image) =>
              image
                ? [{ fileId: image.file_id, mediaType: image.media_type }]
                : [],
            ),
          };
        }),
    );
    return [...siblings, source].sort(
      (left, right) =>
        (left.message?.message_id ?? 0) - (right.message?.message_id ?? 0),
    );
  } catch (error) {
    logError("Reply album history unavailable; using the replied message", {
      error,
    });
    return [source];
  }
}

async function buildLlmRequestInputs(
  ctx: Context,
  messages: LlmRequestSourceMessage[],
  signal?: AbortSignal,
): Promise<LlmRequestInput> {
  const includedMessageIds = new Set(
    messages.flatMap((source) => [
      source.message?.message_id,
      ...(source.imageMessages?.map((message) => message.message_id) ?? []),
    ]),
  );
  const expandedMessages = (
    await Promise.all(
      messages.map((source) =>
        expandReplyAlbum(ctx, source, includedMessageIds),
      ),
    )
  ).flat();
  const inputs = await Promise.all(
    expandedMessages.map(({ text, message, imageMessages, imageAttachments }) =>
      buildLlmRequestInput(
        ctx,
        text,
        message,
        signal,
        imageMessages,
        imageAttachments,
      ),
    ),
  );

  return inputs.length === 1 ? inputs[0] : inputs;
}

async function submitTypingAction(ctx: Context): Promise<void> {
  try {
    await ctx.replyWithChatAction("typing");
  } catch (error) {
    logError("Failed to submit typing action:", error);
  }
}

async function sendLlmWarning(
  ctx: Context,
  message: TextMessage,
  error: unknown,
): Promise<void> {
  try {
    await ctx.reply(formatModelFailureMessage(error), {
      ...linkPreviewOptions,
      parse_mode: "HTML",
      ...getReplyDeliveryOptions(message, undefined),
    });
  } catch (error) {
    logError("Failed to send LLM warning:", error);
  }
}

async function withTypingAction<T>(
  ctx: Context,
  callback: () => Promise<T>,
): Promise<T> {
  await submitTypingAction(ctx);
  return await callback();
}

function getUtf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

const RICH_MESSAGE_CHUNK_TOKEN = new RegExp(
  `${RICH_MESSAGE_IMAGE_MARKDOWN_PATTERN.source}|.`,
  "gsu",
);

function splitRichMarkdownMessage(
  text: string,
  maxBytes = TELEGRAM_RICH_MESSAGE_CHUNK_SIZE_BYTES,
): string[] {
  const chunks: string[] = [];
  let chunk = "";
  let chunkBytes = 0;

  for (const [token] of text.matchAll(RICH_MESSAGE_CHUNK_TOKEN)) {
    const tokenBytes = getUtf8ByteLength(token);

    if (chunk && chunkBytes + tokenBytes > maxBytes) {
      chunks.push(chunk);
      chunk = "";
      chunkBytes = 0;
    }

    chunk += token;
    chunkBytes += tokenBytes;
  }

  if (chunk) {
    chunks.push(chunk);
  }

  return chunks.length > 0 ? chunks : [text];
}

type MarkdownLinkRange = {
  start: number;
  end: number;
};

function isEscapedMarkdownCharacter(text: string, index: number): boolean {
  let slashCount = 0;

  for (let cursor = index - 1; cursor >= 0 && text[cursor] === "\\"; cursor--) {
    slashCount++;
  }

  return slashCount % 2 === 1;
}

function findUnescapedMarkdownCharacter(
  text: string,
  character: string,
  startIndex: number,
): number {
  for (let index = startIndex; index < text.length; index++) {
    if (text[index] === character && !isEscapedMarkdownCharacter(text, index)) {
      return index;
    }
  }

  return -1;
}

function getMarkdownLinkRanges(text: string): MarkdownLinkRange[] {
  const ranges: MarkdownLinkRange[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const labelStart = findUnescapedMarkdownCharacter(text, "[", cursor);

    if (labelStart === -1) {
      break;
    }

    const labelEnd = findUnescapedMarkdownCharacter(text, "]", labelStart + 1);

    if (labelEnd === -1) {
      break;
    }

    if (text[labelEnd + 1] !== "(") {
      cursor = labelEnd + 1;
      continue;
    }

    const destinationEnd = findUnescapedMarkdownCharacter(
      text,
      ")",
      labelEnd + 2,
    );

    if (destinationEnd === -1) {
      break;
    }

    ranges.push({ start: labelStart, end: destinationEnd + 1 });
    cursor = destinationEnd + 1;
  }

  return ranges;
}

function getCitationReplacementRange(
  response: string,
  citation: LlmCitation,
  markdownLinks: MarkdownLinkRange[],
): Pick<LlmCitation, "start_index" | "end_index"> {
  const overlappingLinks = markdownLinks.filter(
    (range) =>
      citation.start_index < range.end && citation.end_index > range.start,
  );
  const link =
    overlappingLinks.find((range) =>
      response.slice(range.start, range.end).includes(citation.link),
    ) ?? overlappingLinks[0];

  const range = link
    ? { start_index: link.start, end_index: link.end }
    : citation;

  const nextSourceText = ` (${citation.link})`;

  if (response.startsWith(nextSourceText, range.end_index)) {
    return {
      start_index: range.start_index,
      end_index: range.end_index + nextSourceText.length,
    };
  }

  return range;
}

function getValidCitations(
  response: string,
  citations: LlmCitation[],
): LlmCitation[] {
  const markdownLinks = getMarkdownLinkRanges(response);

  return citations
    .map((citation) => ({
      ...citation,
      ...getCitationReplacementRange(response, citation, markdownLinks),
    }))
    .filter(
      (citation) =>
        citation.start_index >= 0 &&
        citation.end_index > citation.start_index &&
        citation.end_index <= response.length,
    )
    .sort((left, right) => left.start_index - right.start_index)
    .filter((citation, index, sortedCitations) => {
      const previous = sortedCitations[index - 1];
      return !previous || citation.start_index >= previous.end_index;
    });
}

function escapeMarkdownLinkDestination(url: string): string {
  return url.replaceAll("\\", "\\\\").replaceAll(")", "\\)");
}

function formatMarkdownCitations(
  response: string,
  citations: LlmCitation[],
): string {
  if (citations.length === 0) return response;
  const visuals = getRichMarkdownVisualBlocks(response);
  let cursor = 0;
  let formatted = "";

  for (const citation of getValidCitations(response, citations)) {
    if (
      visuals.some(
        ({ start, end }) =>
          citation.start_index < end && citation.end_index > start,
      )
    ) {
      continue;
    }
    formatted += response.slice(cursor, citation.start_index);
    formatted += `[ℹ️](${escapeMarkdownLinkDestination(citation.link)})`;
    cursor = citation.end_index;
  }

  return formatted + response.slice(cursor);
}

const TOOL_USAGE_EMOJIS: Partial<
  Record<ToolName, { id: string; fallback: string }>
> = {
  web_search: { id: "5879585266426973039", fallback: "🌐" },
  read_web_page: { id: "5960551395730919906", fallback: "📝" },
  search_images: { id: "5776134897429122849", fallback: "🌐" },
  search_danbooru: { id: "5764747792371160364", fallback: "🖼" },
  search_danbooru_tags: { id: "5764747792371160364", fallback: "🖼" },
  read_image: { id: "5775949822993371030", fallback: "🖼" },
  read_pdf: { id: "5960551395730919906", fallback: "📄" },
  search_chat: { id: "5874960879434338403", fallback: "🔎" },
  get_message_context: { id: "5886330010054168711", fallback: "💬" },
  read_last_messages: { id: "5891169510483823323", fallback: "💬" },
  stop_pending_threads: { id: "6269316311172518259", fallback: "❌" },
  set_reply_message_id: { id: "5877468380125990242", fallback: "↩️" },
  read_youtube_video: { id: "6005986106703613755", fallback: "▶️" },
  generate_image: { id: "5814690801665446789", fallback: "🖼️" },
  schedule_message: { id: "5967412305338568701", fallback: "⏰" },
  cron_message: { id: "5967412305338568701", fallback: "⏰" },
  get_scheduled_messages: { id: "5967782394080530708", fallback: "📅" },
  cancel_scheduled_message: { id: "5967382867632722656", fallback: "📅" },
  remember: { id: "5778168620278354602", fallback: "💾" },
  forget: { id: "5877738786971979125", fallback: "🗑️" },
  create_poll: { id: "5913702317667913862", fallback: "📊" },
  close_poll: { id: "5913702317667913862", fallback: "📊" },
  get_poll: { id: "5913702317667913862", fallback: "📊" },
  update_poll_watch: { id: "5913702317667913862", fallback: "📊" },
  calendar_list_calendars: { id: "5967782394080530708", fallback: "📅" },
  calendar_list_instances: { id: "5967782394080530708", fallback: "📅" },
  calendar_cancel_event: { id: "5967782394080530708", fallback: "📅" },
  calendar_restore_event: { id: "5967782394080530708", fallback: "📅" },
  calendar_split_series: { id: "5967782394080530708", fallback: "📅" },
  calendar_respond_to_event: { id: "5967782394080530708", fallback: "📅" },
  calendar_free_busy: { id: "5967782394080530708", fallback: "📅" },
  calendar_get_colors: { id: "5967782394080530708", fallback: "📅" },
  calendar_import_event: { id: "5967782394080530708", fallback: "📅" },
  calendar_export_events: { id: "5967782394080530708", fallback: "📅" },
  calendar_move_event: { id: "5967782394080530708", fallback: "📅" },
  calendar_update_calendar: { id: "5967782394080530708", fallback: "📅" },
  calendar_create_calendar: { id: "5967782394080530708", fallback: "📅" },
  calendar_list_sharing: { id: "5967782394080530708", fallback: "📅" },
  calendar_set_sharing: { id: "5967782394080530708", fallback: "📅" },
  calendar_unlink_calendar: { id: "5967782394080530708", fallback: "📅" },
  calendar_watch_calendar: { id: "5967782394080530708", fallback: "📅" },
  calendar_unwatch_calendar: { id: "5967782394080530708", fallback: "📅" },
  calendar_batch_update_events: { id: "5967782394080530708", fallback: "📅" },
  calendar_get_calendar: { id: "5967782394080530708", fallback: "📅" },
  calendar_list_events: { id: "5967782394080530708", fallback: "📅" },
  calendar_get_event: { id: "5967782394080530708", fallback: "📅" },
  calendar_create_event: { id: "5967782394080530708", fallback: "📅" },
  calendar_update_event: { id: "5967782394080530708", fallback: "📅" },
  finance_number: { id: "5913702317667913862", fallback: "📈" },
  finance_allnumber: { id: "5994378914636500516", fallback: "📊" },
  finance_perf: { id: "5913702317667913862", fallback: "📈" },
  finance_alltime: { id: "5994378914636500516", fallback: "📊" },
  finance_worth: { id: "5992430854909989581", fallback: "💰" },
  finance_worthnumber: { id: "5992430854909989581", fallback: "💰" },
  finance_stocks: { id: "5913702317667913862", fallback: "📈" },
  finance_options: { id: "5913702317667913862", fallback: "📈" },
  finance_sold: { id: "6028226658543082010", fallback: "💵" },
  finance_dpnl: { id: "5913702317667913862", fallback: "📈" },
  finance_history: { id: "5778311685638984859", fallback: "🗂️" },
  finance_when: { id: "5987880246865565644", fallback: "🔮" },
  finance_portfolio: { id: "5875291072225087249", fallback: "📊" },
  finance_chart: { id: "5875291072225087249", fallback: "📊" },
  finance_buckets: { id: "5778311685638984859", fallback: "🗂️" },
  finance_integrations: { id: "5778311685638984859", fallback: "🗂️" },
  finance_rsu: { id: "5897958754267174109", fallback: "🎁" },
  finance_rsu_at: { id: "5897958754267174109", fallback: "🎁" },
  housik_list_trips: { id: "5994370062708904465", fallback: "🏠" },
  housik_get_trip: { id: "5994370062708904465", fallback: "🏠" },
  housik_update_trip_settings: { id: "5994370062708904465", fallback: "🏠" },
  housik_add_member: { id: "5994370062708904465", fallback: "🏠" },
  housik_save_tag: { id: "5994370062708904465", fallback: "🏠" },
  housik_delete_tag: { id: "5994370062708904465", fallback: "🏠" },
  housik_get_lists: { id: "5877597667231534929", fallback: "🛒" },
  housik_save_shopping_list: { id: "5877597667231534929", fallback: "🛒" },
  housik_delete_shopping_list: { id: "5877597667231534929", fallback: "🛒" },
  housik_save_shopping_item: { id: "5877597667231534929", fallback: "🛒" },
  housik_update_shopping_item_quantity: {
    id: "5877597667231534929",
    fallback: "🛒",
  },
  housik_toggle_shopping_item: { id: "5877597667231534929", fallback: "🛒" },
  housik_set_shopping_item_portion: {
    id: "5877597667231534929",
    fallback: "🛒",
  },
  housik_set_shopping_item_image: {
    id: "5877597667231534929",
    fallback: "🛒",
  },
  housik_delete_shopping_item: { id: "5877597667231534929", fallback: "🛒" },
  housik_save_bring_item: { id: "5877597667231534929", fallback: "🛒" },
  housik_toggle_bring_item: { id: "5877597667231534929", fallback: "🛒" },
  housik_claim_bring_item: { id: "5877597667231534929", fallback: "🛒" },
  housik_delete_bring_item: { id: "5877597667231534929", fallback: "🛒" },
  housik_list_receipts: { id: "5967390100357648692", fallback: "🧾" },
  housik_update_receipt: { id: "5967390100357648692", fallback: "🧾" },
  housik_delete_receipt: { id: "5967390100357648692", fallback: "🧾" },
  housik_list_expenses: { id: "5967390100357648692", fallback: "🧾" },
  housik_save_expense: { id: "5967390100357648692", fallback: "🧾" },
  housik_delete_expense: { id: "5967390100357648692", fallback: "🧾" },
  housik_set_expense_choice: { id: "5967390100357648692", fallback: "🧾" },
  housik_list_payments: { id: "5967390100357648692", fallback: "🧾" },
  housik_record_payment: { id: "5967390100357648692", fallback: "🧾" },
  housik_confirm_payment: { id: "5967390100357648692", fallback: "🧾" },
  housik_undo_payment: { id: "5967390100357648692", fallback: "🧾" },
};
const HOUSIK_DEFAULT_EMOJI = {
  id: "5994370062708904465",
  fallback: "🏠",
} as const;
const ERROR_USAGE_EMOJI = {
  id: "5881702736843511327",
  fallback: "⚠️",
} as const;

function formatToolUsageMarkdown(
  tools: ToolName[],
  includeErrorIcon: boolean,
): string {
  const usedEmojiIds = new Set<string>();
  const emojis: string[] = [];

  if (includeErrorIcon) {
    usedEmojiIds.add(ERROR_USAGE_EMOJI.id);
    emojis.push(
      `![${ERROR_USAGE_EMOJI.fallback}](tg://emoji?id=${ERROR_USAGE_EMOJI.id})`,
    );
  }

  for (const tool of tools) {
    const emoji =
      TOOL_USAGE_EMOJIS[tool] ??
      (tool.startsWith("housik_") ? HOUSIK_DEFAULT_EMOJI : undefined);

    if (!emoji) {
      if (!emojis.includes(`\`${tool}\``)) emojis.push(`\`${tool}\``);
      continue;
    }
    if (usedEmojiIds.has(emoji.id)) continue;

    usedEmojiIds.add(emoji.id);
    emojis.push(`![${emoji.fallback}](tg://emoji?id=${emoji.id})`);
  }

  return emojis.join(" ");
}

const PROGRESS_USAGE_EMOJI = "![⏳](tg://emoji?id=5427181942934088912)";

export function formatProgressSegments(segments: LlmProgressSegment[]): string {
  const text = segments
    .map((segment) => segment.text?.trim())
    .filter(Boolean)
    .join("\n\n");
  const tools = formatToolUsageMarkdown(
    segments.flatMap((segment) => segment.tools),
    false,
  );
  const footer = [tools, PROGRESS_USAGE_EMOJI].filter(Boolean).join(" ");
  return [text, footer].filter(Boolean).join("\n\n");
}

/** Reserve space for the full icon footer before splitting oversized progress text. */
export function splitProgressSegments(
  segments: LlmProgressSegment[],
): LlmProgressSegment[] {
  return segments.flatMap((segment) => {
    const footerBytes = getUtf8ByteLength(
      formatProgressSegments([{ tools: segment.tools }]),
    );
    const content = normalizeRichMarkdown(
      stripRichMarkdownVisualBlocks(segment.text ?? ""),
    );
    return splitRichMarkdownMessage(
      content,
      TELEGRAM_RICH_MESSAGE_CHUNK_SIZE_BYTES - footerBytes - 2,
    ).map((text, index) => ({ text, tools: index === 0 ? segment.tools : [] }));
  });
}

function formatMarkdownBlockquote(text: string): string {
  const trimmedText = text.trim();

  if (!trimmedText) {
    return "";
  }

  return trimmedText
    .split(/\r?\n/)
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

function getUniqueNonEmptyLines(values: string[]): string[] {
  const lines = values.map((value) => value.trim()).filter(Boolean);
  return [...new Set(lines)];
}

export function formatLlmToolError(
  error: LlmToolError,
  includeDetails: boolean,
): string {
  const summary = `Tool ${error.tool} failed`;
  return includeDetails ? `${summary}: ${error.details}` : `${summary}.`;
}

function formatDebugValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatDebugSetting(value: string | null | undefined): string {
  return value ?? "unset";
}

function formatDebugBoolean(value: boolean): string {
  return value ? "yes" : "no";
}

function formatDebugUsage(debug: LlmDebugInfo["responses"][number]): string[] {
  const usage = debug.usage;

  if (!usage) {
    return [];
  }

  const lines: string[] = [];

  if (usage.input_tokens !== undefined) {
    lines.push(`input_tokens: ${usage.input_tokens}`);
  }
  if (usage.output_tokens !== undefined) {
    lines.push(`output_tokens: ${usage.output_tokens}`);
  }
  if (usage.reasoning_tokens !== undefined) {
    lines.push(`reasoning_tokens: ${usage.reasoning_tokens}`);
  }
  if (usage.cached_tokens !== undefined) {
    lines.push(`cached_tokens: ${usage.cached_tokens}`);
  }
  if (usage.total_tokens !== undefined) {
    lines.push(`total_tokens: ${usage.total_tokens}`);
  }

  return lines;
}

function formatDebugModelResponse(
  response: LlmDebugInfo["responses"][number],
  index: number,
): string {
  const lines = [
    `${index + 1}. ${response.deployment}`,
    `requested_model: ${response.requested_model}`,
  ];

  if (
    response.response_model &&
    response.response_model !== response.requested_model
  ) {
    lines.push(`response_model: ${response.response_model}`);
  }

  lines.push(
    `reasoning_effort: ${formatDebugSetting(response.reasoning_effort)}`,
    `reasoning_sent: ${formatDebugBoolean(response.reasoning_sent)}`,
  );

  if (response.status) {
    lines.push(`status: ${response.status}`);
  }

  if (response.incomplete_reason) {
    lines.push(`incomplete_reason: ${response.incomplete_reason}`);
  }

  lines.push(...formatDebugUsage(response));

  if (response.response_id) {
    lines.push(`response_id: ${response.response_id}`);
  }

  return lines.join("\n");
}

function formatDebugMarkdown(debug: LlmDebugInfo): string {
  const sections: string[] = ["Debug"];

  if (debug.responses.length > 0) {
    sections.push(
      [
        "Model responses",
        ...debug.responses.map(formatDebugModelResponse),
      ].join("\n\n"),
    );
  }

  if (debug.tool_calls.length > 0) {
    const lines = ["Tool calls"];

    for (const [index, toolCall] of debug.tool_calls.entries()) {
      lines.push(
        `${index + 1}. ${toolCall.name}`,
        formatDebugValue(toolCall.input),
      );
    }

    sections.push(lines.join("\n"));
  }

  if (sections.length === 1) {
    return "";
  }

  return `<blockquote expandable>${escapeHtml(
    sections.join("\n\n"),
  )}</blockquote>`;
}

type FormattedLlmResponse = {
  richMarkdown: string;
  toolFooter: string;
  expandedPlots?: ReadonlyMap<string, string>;
};

function formatLlmResponse(
  llmResponse: LlmResponse,
  options: { debug?: boolean; errors?: string[] } = {},
): FormattedLlmResponse {
  const response = llmResponse.response ?? "";
  const richMarkdown = formatMarkdownCitations(
    response,
    llmResponse.web_search.citations,
  );
  const errors = getUniqueNonEmptyLines([
    ...llmResponse.errors.map((error) =>
      formatLlmToolError(error, options.debug === true),
    ),
    ...(options.errors ?? []),
  ]);
  const debugMarkdown = options.debug
    ? formatDebugMarkdown(llmResponse.debug)
    : "";

  return {
    expandedPlots: llmResponse.expandedPlots,
    richMarkdown: [
      debugMarkdown,
      richMarkdown.trimEnd(),
      ...errors.map(formatMarkdownBlockquote),
    ]
      .filter(Boolean)
      .join("\n\n"),
    toolFooter: formatToolUsageMarkdown(llmResponse.tools, errors.length > 0),
  };
}

async function prepareRichMarkdownResponse(
  response: string | FormattedLlmResponse,
  insertImage: (html: string) => Promise<string>,
  signal?: AbortSignal,
): Promise<string> {
  const { richMarkdown, toolFooter, expandedPlots } =
    typeof response === "string" ? { richMarkdown: response } : response;
  const markdown = await insertHtmlVisuals(
    richMarkdown,
    insertImage,
    signal,
    expandedPlots,
  );
  return [markdown, toolFooter].filter(Boolean).join("\n\n");
}

function getErrorDetails(error: unknown): string {
  if (error instanceof LlmRequestError) {
    return error.details;
  }

  return error instanceof Error ? error.message : String(error);
}

function formatModelFailureMessage(error: unknown): string {
  const label = getLlmErrorLabel(error);
  const mainError = getMainProviderFailure(error);
  return mainError
    ? [
        "Failed to generate response",
        `<blockquote>Main: ${getLlmErrorLabel(mainError.error)}</blockquote>`,
        `<blockquote>Fallback: ${label}</blockquote>`,
      ].join("\n\n")
    : `Failed to generate response (${label})`;
}

export function formatModelFailureResponse(
  error: unknown,
  resumeCommand: string | undefined,
  tools: ToolName[] = [],
  pendingProgress: LlmProgressSegment[] = [],
): string {
  const parts = [
    ...pendingProgress.map((segment) => segment.text?.trim()).filter(Boolean),
    formatModelFailureMessage(error),
  ];

  if (resumeCommand && getLlmErrorCode(error) !== "401") {
    parts.push(resumeCommand);
  }

  parts.push(formatToolUsageMarkdown(tools, true));

  return parts.join("\n\n");
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function getReplyDeliveryOptions(
  message: TextMessage,
  replyMessageId: number | null | undefined,
): {
  message_thread_id?: number;
  reply_parameters?: {
    message_id: number;
    allow_sending_without_reply: true;
  };
} {
  const targetMessageId =
    replyMessageId === undefined ? message.message_id : replyMessageId;

  const threadId = getMessageTopicId(message, getActualReply(message));
  return {
    ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
    ...(targetMessageId === null
      ? {}
      : {
          reply_parameters: {
            message_id: targetMessageId,
            allow_sending_without_reply: true,
          },
        }),
  };
}

type TelegramAbortSignal = Parameters<Context["api"]["sendRichMessage"]>[3];

type DeliveredThread = Omit<CreateThread, "message_id">;
type PendingDelivery = Promise<{ message_id: number }>;
const pendingThreadDeliveries = new WeakMap<
  Database,
  Map<number, Set<PendingDelivery>>
>();
const THREAD_DELIVERY_WAIT_MS = 1_000;

async function sendAndLinkThread<T extends { message_id: number }>(
  database: Database,
  thread: DeliveredThread | undefined,
  send: () => Promise<T>,
): Promise<T> {
  if (!thread?.response_id) return send();

  let chats = pendingThreadDeliveries.get(database);
  if (!chats) {
    chats = new Map();
    pendingThreadDeliveries.set(database, chats);
  }
  let pending = chats.get(thread.chat_id);
  if (!pending) {
    pending = new Set();
    chats.set(thread.chat_id, pending);
  }

  const delivery = (async () => {
    const sent = await send();
    // Telegram can return zero for a message that is only scheduled.
    if (sent.message_id > 0) {
      try {
        await saveThread(database, { ...thread, message_id: sent.message_id });
      } catch (error) {
        logError("Failed to link delivered message to its checkpoint", {
          messageId: sent.message_id,
          responseId: thread.response_id,
          error,
        });
      }
    }
    return sent;
  })();
  pending.add(delivery);
  try {
    return await delivery;
  } finally {
    pending.delete(delivery);
    if (pending.size === 0) chats.delete(thread.chat_id);
  }
}

async function getDeliveredReplyThread(
  database: Database,
  chatId: number,
  reply: TextMessage,
  botId: number,
): Promise<Thread | undefined> {
  if (reply.message_id <= 0) return undefined;
  const key = { chat_id: chatId, message_id: reply.message_id };
  // Snapshot before the read so a delivery finishing during the lookup is
  // covered by either the lookup or its pending confirmation.
  const pending = isDirectReplyToBot(reply, botId)
    ? [...(pendingThreadDeliveries.get(database)?.get(chatId) ?? [])]
    : [];
  const thread = await getThread(database, key);
  if (thread?.response_id || !pending.length) return thread;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const matched = await Promise.race([
      Promise.any(
        pending.map(async (delivery) => {
          if ((await delivery).message_id !== reply.message_id)
            throw new Error("Unrelated Telegram delivery");
          return true;
        }),
      ).catch(() => false),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), THREAD_DELIVERY_WAIT_MS);
      }),
    ]);
    return matched ? ((await getThread(database, key)) ?? thread) : thread;
  } finally {
    clearTimeout(timer);
  }
}

async function sendRichMarkdownToChat(
  database: Database,
  api: Api,
  chatId: number,
  deliveryOptions: {
    message_thread_id?: number;
    reply_parameters?: {
      message_id: number;
      allow_sending_without_reply: true;
    };
  },
  response: string | FormattedLlmResponse,
  signal?: AbortSignal,
  thread?: DeliveredThread,
): Promise<SentRichMarkdownMessage[]> {
  const sentMessages: SentRichMarkdownMessage[] = [];
  const uploads = new Map<string, InputFile>();
  const markdown = await prepareRichMarkdownResponse(
    response,
    async (html) => {
      const id = `visual_${crypto.randomUUID()}`;
      const png = await renderHtmlVisual(html, signal);
      uploads.set(id, new InputFile(png, "visual.png"));
      return formatImageMarkdown(id);
    },
    signal,
  );
  const content = normalizeRichMarkdown(markdown.trim() ? markdown : "Done.");

  for (const chunk of splitRichMarkdownMessage(content)) {
    const media = await resolveRichMessageImageMedia(database, chunk, uploads);
    signal?.throwIfAborted();
    const sentMessage = await sendAndLinkThread(database, thread, () =>
      api.sendRichMessage(
        chatId,
        {
          markdown: chunk,
          ...(media.length > 0 ? { media } : {}),
        },
        deliveryOptions,
        signal as unknown as TelegramAbortSignal,
      ),
    );

    sentMessages.push({
      message_id: sentMessage.message_id,
      text: chunk,
    });
  }

  return sentMessages;
}

async function sendRichMarkdownResponse(
  ctx: Context,
  message: TextMessage,
  response: string | FormattedLlmResponse,
  replyMessageId?: number | null,
  signal?: AbortSignal,
  thread?: DeliveredThread,
): Promise<SentRichMarkdownMessage[]> {
  if (!ctx.chat) {
    return [];
  }

  return await sendRichMarkdownToChat(
    ctx.database,
    ctx.api,
    ctx.chat.id,
    getReplyDeliveryOptions(message, replyMessageId),
    response,
    signal,
    thread,
  );
}

async function finalizeCreatedPolls(
  database: Database,
  pollIds: Set<string>,
  link: {
    threadId: number;
    agentId: AgentDefinition["id"];
    agentName: string;
    responseId?: string;
  },
): Promise<void> {
  if (pollIds.size === 0) return;
  const ids = [...pollIds];
  pollIds.clear();
  try {
    const linked = await linkPollsToThread(database, ids, link);
    for (const poll of linked) {
      if (!poll.response_id) continue;
      await saveThread(database, {
        chat_id: poll.chat_id,
        message_id: poll.message_id,
        thread_id: poll.thread_id,
        agent_id: poll.agent_id,
        agent_name: poll.agent_name,
        response_id: poll.response_id,
      });
    }
  } catch (error) {
    logError("Failed to link created polls to thread:", { ids, error });
  }
}

async function linkDeliveredToolMessages(
  database: Database,
  chatId: number,
  messageIds: Set<number>,
  link: {
    threadId: number;
    agentId: AgentDefinition["id"];
    agentName: string;
    responseId?: string;
  },
): Promise<void> {
  if (messageIds.size === 0 || !link.responseId) return;
  const ids = [...messageIds];
  messageIds.clear();
  for (const messageId of ids) {
    if (messageId <= 0) continue;
    try {
      await saveThread(database, {
        chat_id: chatId,
        message_id: messageId,
        thread_id: link.threadId,
        agent_id: link.agentId,
        agent_name: link.agentName,
        response_id: link.responseId,
      });
    } catch (error) {
      logError("Failed to link tool-delivered message to thread:", {
        chatId,
        messageId,
        error,
      });
    }
  }
}

export async function handlePollWakeRequest(
  database: Database,
  api: Api,
  event: PollWakeEvent,
): Promise<void> {
  const { poll } = event;
  const chatId = poll.chat_id;

  if (!(await hasUsageRemaining(database, chatId))) {
    return;
  }

  const chargeCredits = createChatCreditCharge(database, chatId);
  const textCredits = createChatTextCreditCharge(database, chatId);
  try {
    await chargeCredits("request");
  } catch (error) {
    if (error instanceof CreditLimitError) return;
    throw error;
  }

  const agent = getAgentById(poll.agent_id) ?? normalAgent;
  const agentName = poll.agent_name ?? agent.name[0];
  const createdPollIds = new Set<string>();
  const deliveredToolMessageIds = new Set<number>();
  let latestResponseId = poll.response_id ?? undefined;

  const toolContext: LlmToolContext = {
    chatId,
    messageId: poll.message_id,
    threadId: poll.topic_id ?? undefined,
    conversationThreadId: poll.thread_id,
    agentName,
    onPollCreated: (pollId) => {
      createdPollIds.add(pollId);
    },
    onDeliveredMessageId: (messageId) => {
      deliveredToolMessageIds.add(messageId);
    },
  };

  try {
    const llmResponse = await requestLlm(
      event.eventXml,
      agent.tools,
      poll.response_id ?? undefined,
      {
        toolBudget: new LlmToolBudget(),
        textCredits,
        chargeCredits,
        database,
        api,
        context: toolContext,
        agentId: agent.id,
        preparePlots: true,
        suppressRequestMarker: true,
      },
      agent.buildInstructions(chatId, agentName),
      agent.MODEL,
    );

    for (const pollId of llmResponse.createdPollIds) {
      createdPollIds.add(pollId);
    }

    if (llmResponse.response_id) {
      latestResponseId = llmResponse.response_id;
      await updatePollResponseId(
        database,
        poll.poll_id,
        llmResponse.response_id,
      );
      await saveThread(database, {
        chat_id: chatId,
        message_id: poll.message_id,
        thread_id: poll.thread_id,
        agent_id: agent.id,
        agent_name: agentName,
        response_id: llmResponse.response_id,
      });
    }

    await finalizeCreatedPolls(database, createdPollIds, {
      threadId: poll.thread_id,
      agentId: agent.id,
      agentName,
      responseId: latestResponseId,
    });
    await linkDeliveredToolMessages(database, chatId, deliveredToolMessageIds, {
      threadId: poll.thread_id,
      agentId: agent.id,
      agentName,
      responseId: latestResponseId,
    });

    if (llmResponse.ignored) {
      return;
    }

    const formattedResponse = formatLlmResponse(llmResponse, {
      debug: await getChatDebugMode(database, chatId),
    });
    const replyTarget =
      llmResponse.replyMessageId === undefined
        ? poll.message_id
        : llmResponse.replyMessageId;
    const deliveredThread: DeliveredThread = {
      chat_id: chatId,
      thread_id: poll.thread_id,
      response_id: llmResponse.response_id,
      agent_id: agent.id,
      agent_name: agentName,
    };

    await sendRichMarkdownToChat(
      database,
      api,
      chatId,
      {
        ...(poll.topic_id !== null ? { message_thread_id: poll.topic_id } : {}),
        ...(replyTarget === null
          ? {}
          : {
              reply_parameters: {
                message_id: replyTarget,
                allow_sending_without_reply: true,
              },
            }),
      },
      formattedResponse,
      undefined,
      deliveredThread,
    );
  } catch (error) {
    if (error instanceof CreditLimitError) return;
    logError("Failed to handle poll wake request:", {
      pollId: poll.poll_id,
      chatId,
      error,
    });
  } finally {
    await finalizeCreatedPolls(database, createdPollIds, {
      threadId: poll.thread_id,
      agentId: agent.id,
      agentName,
      responseId: latestResponseId,
    });
    await linkDeliveredToolMessages(database, chatId, deliveredToolMessageIds, {
      threadId: poll.thread_id,
      agentId: agent.id,
      agentName,
      responseId: latestResponseId,
    });
  }
}

function formatGuestResultDescription(richMarkdown: string): string {
  const normalized = normalizeWhitespace(
    richMarkdown
      .replaceAll(/!\[[^\]]*]\([^)]+\)/g, "")
      .replaceAll(/\[[^\]]*]\(([^)]+)\)/g, "$1")
      .replaceAll(/[`*_~>#|[\]()]/g, " "),
  );

  return truncateCodePoints(normalized, GUEST_RESULT_DESCRIPTION_LENGTH);
}

function getGuestArticleRichMarkdown(richMarkdown: string): string {
  const content = normalizeRichMarkdown(
    richMarkdown.trim() ? richMarkdown : "Done.",
  );

  return splitRichMarkdownMessage(content)[0] ?? content;
}

export async function buildGuestRichMessage(
  database: Database,
  richMarkdown: string,
) {
  const markdown = getGuestArticleRichMarkdown(richMarkdown);
  const media = await resolveRichMessageImageMedia(database, markdown);

  return {
    markdown,
    ...(media.length > 0 ? { media } : {}),
  };
}

async function buildGuestArticleResult(
  database: Database,
  message: TextMessage,
  richMarkdown: string,
): Promise<Parameters<Context["answerGuestQuery"]>[0]> {
  const content = getGuestArticleRichMarkdown(richMarkdown);

  return {
    type: "article",
    id: `guest-${message.message_id}`,
    title: "Laylo",
    description: formatGuestResultDescription(content),
    input_message_content: {
      rich_message: await buildGuestRichMessage(database, content),
    },
  };
}

async function answerGuestQuery(
  ctx: Context,
  message: TextMessage,
  result: Parameters<Context["answerGuestQuery"]>[0],
) {
  const sent = await ctx.answerGuestQuery(result);
  const chat = message.chat;
  // Only supergroup inline IDs refer to the same message for every viewer.
  if (chat?.type !== "supergroup" || chat.id === undefined) return sent;

  const topic = getMessageTopicId(message, getActualReply(message));
  const messageId = getGuestInlineMessageId({
    inline_message_id: sent.inline_message_id,
    chat_id: chat.id,
    conversation_key: getGuestConversationKey(message, topic) ?? null,
    caller_id: message.sender_chat?.id ?? message.from?.id ?? null,
  });
  if (messageId === undefined || result.type !== "article") return sent;

  const content = result.input_message_content;
  await rememberTelegramMessage(
    ctx.database,
    {
      message_id: messageId,
      chat: { ...chat, id: chat.id, type: chat.type },
      from: ctx.me,
      date: Math.floor(Date.now() / 1_000),
      reply_to_message: { message_id: message.message_id },
      ...(topic !== undefined && {
        message_thread_id: topic,
        is_topic_message: true,
      }),
      ...("rich_message" in content
        ? { rich_message: content.rich_message }
        : {
            text:
              "message_text" in content ? content.message_text : result.title,
          }),
    },
    false,
    ctx.api,
  );
  return sent;
}

async function sendGuestLlmResponse(
  ctx: Context,
  message: TextMessage,
  llmResponse: LlmResponse,
): Promise<GuestResponseDelivery> {
  const formattedResponse = formatLlmResponse(llmResponse);
  const richMarkdown = await prepareRichMarkdownResponse(
    formattedResponse,
    async (html) => {
      if (APP_ENV.MEDIA_CACHE_CHAT_ID === undefined) {
        throw new Error("MEDIA_CACHE_CHAT_ID is required for guest visuals.");
      }
      const png = await renderHtmlVisual(html);
      const image = await saveImage(
        ctx.database,
        ctx.api,
        new InputFile(png, "visual.png"),
      );
      return formatImageMarkdown(image.id);
    },
  );
  const result = await buildGuestArticleResult(
    ctx.database,
    message,
    richMarkdown,
  );

  try {
    const sentGuestMessage = await answerGuestQuery(ctx, message, result);
    return {
      sentMessages: [],
      responseReferences: [
        {
          inline_message_id: sentGuestMessage.inline_message_id,
          content_fingerprint: getGuestContentFingerprint(
            getGuestArticleRichMarkdown(richMarkdown),
            "markdown",
          ),
        },
      ],
    };
  } catch (error) {
    logError("Failed to answer guest query:", error);

    const sentMessages = await sendRichMarkdownResponse(
      ctx,
      message,
      richMarkdown,
    );

    return {
      sentMessages,
      responseReferences: [],
    };
  }
}

async function sendGuestMarkdownResponse(
  ctx: Context,
  message: TextMessage,
  richMarkdown: string,
): Promise<void> {
  try {
    await answerGuestQuery(
      ctx,
      message,
      await buildGuestArticleResult(ctx.database, message, richMarkdown),
    );
  } catch (error) {
    logError("Failed to answer guest query:", error);
    await sendRichMarkdownResponse(ctx, message, richMarkdown);
  }
}

async function sendGuestTextResponse(
  ctx: Context,
  message: TextMessage,
  text: string,
): Promise<void> {
  try {
    await answerGuestQuery(ctx, message, {
      type: "article",
      id: `guest-${message.message_id}`,
      title: "Laylo",
      description: formatGuestResultDescription(text),
      input_message_content: {
        rich_message: {
          blocks: text
            .split(/\r?\n/)
            .filter((line) => line.trim())
            .map((line) => ({ type: "paragraph", text: line })),
        },
      },
    });
  } catch (error) {
    logError("Failed to answer guest query:", error);
    await ctx.reply(text, getReplyDeliveryOptions(message, undefined));
  }
}

function getResumeCommand(messageId: number): string {
  return `/resume_${messageId}`;
}

function getResumePrompt(taskText: string): string {
  return [
    "Continue the previous failed or canceled task and produce the final answer.",
    "",
    `Original task: ${taskText}`,
  ].join("\n");
}

export function getErrorRecoveryPrompt(
  taskText: string,
  error: unknown,
): string {
  if (isUnavailableRichMessagePhotoError(error)) {
    return [
      "Some image in your previous response cannot be sent.",
      "Retry the complete user-facing answer without that image. Do not include or reference it again.",
      "",
      "Original request:",
      taskText.trim() || "No text message was available.",
    ].join("\n");
  }

  return [
    "The previous attempt to handle this Telegram message failed because of an application or tool error.",
    "Use the original request and the error below to produce the best user-facing response you can.",
    "If the task cannot be completed because of the error, explain that briefly. Do not include the diagnostic blockquote or footer icon; the app will append those.",
    "",
    "Original request:",
    taskText.trim() || "No text message was available.",
    "",
    "Error:",
    getErrorDetails(error),
  ].join("\n");
}

export function isUnavailableRichMessagePhotoError(error: unknown): boolean {
  return /RICH_MESSAGE_PHOTO_NO_MEDIA_FOUND/i.test(getErrorDetails(error));
}

function getResumableResponseId(
  error: unknown,
  progressResponseId: string | undefined,
): string | undefined {
  return error instanceof LlmRequestError
    ? (error.lastResponseId ?? progressResponseId)
    : progressResponseId;
}

async function saveResumableTaskThread(
  ctx: Context,
  chatId: number,
  message: TextMessage,
  threadId: number,
  agent: AgentDefinition,
  agentName: string,
  responseId: string | undefined,
  taskCreated: boolean,
): Promise<boolean> {
  if (!responseId || !taskCreated) {
    return false;
  }

  try {
    await saveThread(ctx.database, {
      chat_id: chatId,
      message_id: message.message_id,
      thread_id: threadId,
      response_id: responseId,
      agent_id: agent.id,
      agent_name: agentName,
    });
    return true;
  } catch (error) {
    logError("Failed to save resumable task thread:", { responseId, error });
    return false;
  }
}

async function saveContinuationMessageThread(
  ctx: Context,
  chatId: number,
  messageId: number,
  threadId: number,
  agent: AgentDefinition,
  agentName: string,
  responseId: string | undefined,
): Promise<void> {
  if (!responseId) {
    return;
  }

  try {
    await saveThread(ctx.database, {
      chat_id: chatId,
      message_id: messageId,
      thread_id: threadId,
      response_id: responseId,
      agent_id: agent.id,
      agent_name: agentName,
    });
  } catch (error) {
    logError("Failed to link continuation message to thread:", {
      messageId,
      responseId,
      error,
    });
  }
}

async function sendRecoveredErrorResponse(
  ctx: Context,
  chatId: number,
  message: TextMessage,
  taskText: string,
  threadId: number,
  agent: AgentDefinition,
  agentName: string,
  error: unknown,
  responseId: string | undefined,
  signal: AbortSignal,
  saveOriginalMessageThread: boolean,
  toolBudget: LlmToolBudget,
): Promise<void> {
  const toolContext = getLlmToolContext(chatId, message);
  const llmResponse = await withTypingAction(
    ctx,
    async () =>
      await requestLlm(
        formatSystemPromptMessageXml(getErrorRecoveryPrompt(taskText, error)),
        [],
        responseId,
        {
          toolBudget,
          textCredits: createTextCreditCharge(ctx),
          database: ctx.database,
          context: toolContext,
          agentId: agent.id,
          preparePlots: true,
          signal,
          telemetry: createLlmCallTelemetry(
            ctx.chat?.type,
            "normal",
            ctx.telemetry.event,
          ),
        },
        agent.buildInstructions(chatId, agentName),
        agent.MODEL,
      ),
  );
  const formattedResponse = formatLlmResponse(llmResponse, {
    debug: await getChatDebugMode(ctx.database, chatId),
    errors: isUnavailableRichMessagePhotoError(error)
      ? []
      : [getErrorDetails(error)],
  });
  const thread: DeliveredThread = {
    chat_id: chatId,
    thread_id: threadId,
    response_id: llmResponse.response_id,
    agent_id: agent.id,
    agent_name: agentName,
  };

  try {
    await sendRichMarkdownResponse(
      ctx,
      message,
      formattedResponse,
      undefined,
      signal,
      thread,
    );
  } catch (deliveryError) {
    if (!isUnavailableRichMessagePhotoError(deliveryError)) {
      throw deliveryError;
    }

    logError("Recovered response still contained unavailable image media", {
      error: deliveryError,
    });
    await sendRichMarkdownResponse(
      ctx,
      message,
      {
        ...formattedResponse,
        richMarkdown:
          stripRichMessageImages(
            stripRichMarkdownVisualBlocks(formattedResponse.richMarkdown),
          ) ||
          (formattedResponse.toolFooter ? "" : "I couldn't send that image."),
      },
      undefined,
      signal,
      thread,
    );
  }

  if (saveOriginalMessageThread) {
    await saveContinuationMessageThread(
      ctx,
      chatId,
      message.message_id,
      threadId,
      agent,
      agentName,
      llmResponse.response_id,
    );
  }
}

async function safelyNamePrivateThread(
  ctx: Context,
  topicId: number,
  text: string,
  agent: AgentDefinition,
  signal: AbortSignal,
): Promise<void> {
  if (!ctx.chat) return;

  try {
    const name = await requestThreadName(text, agent.MODEL, {
      database: ctx.database,
      context: { chatId: ctx.chat.id, messageId: ctx.message?.message_id ?? 0 },
      signal,
    });
    await ctx.api.editForumTopic(ctx.chat.id, topicId, { name });
  } catch (error) {
    logError("Failed to set private thread name:", { topicId, error });
  }
}

type HandleChatRequestOptions = {
  silentQuota?: boolean;
  reply?: TextMessage;
  replyContext?: LlmContextMessage;
  requestMessages?: LlmRequestSourceMessage[];
  imageMessages?: LlmContextMessage[];
  thread?: Thread;
  threadId?: number;
  nameThread?: boolean;
  taskText?: string;
  tools?: ToolName[];
  routeModel?: boolean;
  forwardBatch?: SmartForward[];
  linkedBotPost?: boolean;
  /** Set for responses the bot starts on its own, which /stop leaves alone. */
  proactive?: boolean;
  onUnhandledError?: () => Promise<void>;
};

type ActiveChatRequest = {
  message: TextMessage;
  /** The request message plus the album or forwarded posts it answers. */
  triggerMessageIds: Set<number>;
  topicId?: number;
  privateTopic: boolean;
  proactive: boolean;
  steering: LlmSteering;
  signal: AbortSignal;
  /** User messages steered into this request. */
  messageIds: Set<number>;
  /** The stored conversation message this request continues, if any. */
  continuedMessageId?: number;
  /** Bot messages posted while this request is still running. */
  deliveredMessageIds: Set<number>;
};

const activeChatRequests = new WeakMap<Database, Set<ActiveChatRequest>>();

function getSteeringTarget(ctx: Context, message: TextMessage) {
  const reply = getActualReply(message);
  const topicId = getMessageTopicId(message, reply);
  const author = getMessageSenderId(message);
  return [...(activeChatRequests.get(ctx.database) ?? [])]
    .reverse()
    .find(
      (active) =>
        !active.signal.aborted &&
        active.message.chat?.id === ctx.chat?.id &&
        active.topicId === topicId &&
        ((author !== undefined &&
          author === getMessageSenderId(active.message) &&
          Boolean(message.sender_chat) ===
            Boolean(active.message.sender_chat) &&
          reply?.message_id === active.message.message_id) ||
          (ctx.chat?.type === "private" &&
            active.privateTopic &&
            topicId !== undefined)),
    );
}

async function trySteerChatRequest(
  ctx: Context,
  message: TextMessage,
  text: string,
  imageMessages: TextMessage[],
): Promise<boolean> {
  if (
    startsWithCommandPrefix(text) ||
    (!text.trim() && !hasMessagesReadableAttachments(imageMessages))
  )
    return false;
  const target = getSteeringTarget(ctx, message);
  const submit = target?.steering.reserve();
  if (!target || !submit) return false;
  try {
    const inputError = getUserInputLimitError(message);
    if (inputError) {
      await ctx.reply(inputError, getReplyDeliveryOptions(message, undefined));
      return true;
    }
    const chargeCredits = createCreditCharge(ctx, false);
    await chargeCredits("request");
    const request = await buildLlmRequestInputs(
      ctx,
      await buildReplyRequestMessages(
        ctx.database,
        message,
        text,
        getReplyContext(message, getActualReply(message)),
        imageMessages,
        true,
        { api: ctx.api, charge: chargeCredits },
      ),
      target.signal,
    );
    target.messageIds.add(message.message_id);
    submit(createLlmSteeringInput(request));
    return true;
  } catch (error) {
    if (!target.signal.aborted)
      await ctx.reply(
        getErrorDetails(error),
        getReplyDeliveryOptions(message, undefined),
      );
    return true;
  } finally {
    submit();
  }
}

type SmartForward = {
  ctx: Context;
  message: TextMessage;
  text: string;
  options: HandleChatRequestOptions;
};

const smartForwardBatchers = new WeakMap<
  Database,
  ForwardBatcher<SmartForward>
>();

async function handleSmartForwardBatch(
  forwards: SmartForward[],
): Promise<void> {
  const posts = forwards.filter(
    ({ message, text, options }) =>
      (text.trim() ||
        hasMessagesImageAttachments(options.imageMessages ?? [])) &&
      !getUserInputLimitError(message),
  );
  if (!posts.length) return;
  posts.sort(
    (left, right) => left.message.message_id - right.message.message_id,
  );
  // Charge the group when a batch includes forwards from regular users.
  const anchor = posts.find(({ ctx }) => !isBotAdmin(ctx)) ?? posts[0];
  await handleChatRequest(anchor.ctx, anchor.message, anchor.text, {
    ...anchor.options,
    ...(posts.length > 1 && {
      thread: undefined,
      forwardBatch: posts,
    }),
  });
}

const FACTCHECK_REQUEST_TEXT =
  "Fact-check the following post(s); address those with factual claims in order, identifying each by number or short quote. Report only claims that are wrong, exaggerated or misleading in a way that matters to the post's point (including headline figures the sources don't support); say nothing about supported, unverifiable or subjective claims. Answer a genuine standalone question briefly. For a joke, opinion, prediction or discussion with nothing to fact-check, use ignore tool; if the post is essentially correct, use like + ignore tools. For each error write one or two concise sentences of correction with hyperlinks on relevant words, without mentioning what is correct.";

function addRoutingGoalInput(
  request: LlmRequestInput,
  message: TextMessage,
  goal: ModelRoutingGoal,
  postCount = 1,
): LlmRequestInput {
  if (goal === "answer") return request;
  const inputs = Array.isArray(request) ? request : [request];
  return [
    ...inputs.slice(0, -postCount),
    formatPromptMessageXml(
      getMessageXmlAttributes(message, "Unknown"),
      FACTCHECK_REQUEST_TEXT,
    ),
    ...inputs.slice(-postCount),
  ];
}

function formatRoutingMessage(
  message: TextMessage,
  text: string,
  replyContext: LlmContextMessage | undefined,
): string {
  return formatPromptMessageXml(
    getMessageXmlAttributes(message, "User"),
    buildLlmMessageText(message, text),
    {
      reply: replyContext
        ? getPromptReplyReference(
            replyContext,
            getQuoteReplyContextText(message) ??
              getLlmContextText(replyContext),
          )
        : undefined,
      forwardedFrom: getForwardedFromXmlAttributes(message),
    },
  );
}

async function buildForwardBatchRequestMessages(
  database: Database,
  forwards: SmartForward[],
): Promise<LlmRequestSourceMessage[]> {
  return await Promise.all(
    forwards.map(async ({ message, text, options }) => ({
      text: await formatCurrentLlmMessage(
        database,
        message,
        text,
        options.replyContext,
        options.imageMessages,
      ),
      message,
      imageMessages: options.imageMessages,
    })),
  );
}

async function handleChatRequest(
  ctx: Context,
  message: TextMessage,
  text: string,
  options: HandleChatRequestOptions = {},
): Promise<void> {
  if (!ctx.chat) {
    return;
  }

  const inputError = getUserInputLimitError(message);
  if (inputError) {
    if (!options.silentQuota && !options.routeModel)
      await ctx.reply(inputError, getReplyDeliveryOptions(message, undefined));
    return;
  }

  const chatId = ctx.chat.id;
  const toolBudget = new LlmToolBudget();
  const reply = options.reply;
  const replyContext = options.replyContext ?? reply;
  const trigger = options.linkedBotPost
    ? undefined
    : resolveMessageAgentTrigger(text, ctx.me.username);
  const forwardBatch = options.forwardBatch;
  let routedModel: AgentDefinition["MODEL"] | undefined;
  let routingGoal: ModelRoutingGoal = "answer";
  if (options.routeModel) {
    const forwarded = isForwardedMessage(message);
    // Context and attachments cannot supply an address or request missing
    // from the triggering message. Reject these before any model call.
    if (
      !forwarded &&
      !options.linkedBotPost &&
      !referencesMessageAgent(text, ctx.me.username)
    )
      return;
    if (!(await hasUsageRemaining(ctx.database, chatId, ctx.from?.id))) return;
    try {
      const decision = await requestModelRoute(
        forwardBatch?.map((post) =>
          formatRoutingMessage(
            post.message,
            post.text,
            post.options.replyContext,
          ),
        ) ?? [formatRoutingMessage(message, text, replyContext)],
        [
          ...new Set([
            ...AGENTS.flatMap((agent) => agent.name),
            `@${ctx.me.username}`,
          ]),
        ],
        {
          forwarded,
          forwardBatch: Boolean(forwardBatch),
          linkedBotPost: options.linkedBotPost,
          telemetry: createLlmCallTelemetry(
            ctx.chat.type,
            "normal",
            ctx.telemetry.event,
          ),
        },
      );
      logDebug("Model routing decision", {
        chatId,
        messageId: message.message_id,
        ...decision,
      });
      if (
        !decision.respond ||
        (options.linkedBotPost && decision.goal !== "factcheck")
      )
        return;
      routingGoal = decision.goal;
      // Direct name-prefixed requests use the ordinary agent path instead.
      if (!trigger || trigger.agent.id === normalAgent.id)
        routedModel =
          decision.model === "large"
            ? LLM_DEPLOYMENTS.big
            : LLM_DEPLOYMENTS.small;
    } catch (error) {
      logError("Model routing failed; skipping response", {
        chatId,
        messageId: message.message_id,
        error,
      });
      return;
    }
  }
  const isFactCheck = routingGoal === "factcheck";
  const thread = options.thread;
  const taskText =
    options.taskText ??
    (forwardBatch
      ? `${isFactCheck ? "Fact-check" : "Review"} ${forwardBatch.length} forwarded posts`
      : stripMessageAgentName(text, ctx.me.username));
  const threadId =
    thread?.thread_id ??
    options.threadId ??
    message.message_thread_id ??
    message.message_id;
  const chargeCredits = createCreditCharge(ctx, false);
  try {
    await chargeCredits("request");
  } catch (error) {
    if (!options.silentQuota)
      await ctx.reply(getErrorDetails(error), {
        ...getReplyDeliveryOptions(message, undefined),
      });
    return;
  }

  const taskKey = {
    chat_id: chatId,
    message_id: message.message_id,
  };
  let taskCreated = false;
  let taskStatus: Exclude<TaskStatus, "working"> = "finished";
  let responseSent = false;
  let progressResponseId: string | undefined;
  let activeAgent: AgentDefinition = normalAgent;
  let activeAgentName = normalAgent.name[0];
  let threadNaming: Promise<void> | undefined;
  let progressUpdates: ReturnType<typeof createProgressUpdates> | undefined;
  let pendingProgress: LlmProgressSegment[] = [];
  const usedTools = new Set<ToolName>();
  const createdPollIds = new Set<string>();
  const deliveredToolMessageIds = new Set<number>();
  const taskAbortController = createTaskAbortController(taskKey);
  const steering = new LlmSteering();
  const activeRequest: ActiveChatRequest = {
    message,
    triggerMessageIds: new Set([
      message.message_id,
      ...(options.imageMessages ?? []).flatMap(({ message_id }) =>
        message_id === undefined ? [] : [message_id],
      ),
      ...(options.forwardBatch ?? []).map((item) => item.message.message_id),
    ]),
    topicId: getMessageTopicId(message, reply),
    privateTopic:
      ctx.chat.type === "private" &&
      getMessageTopicId(message, reply) !== undefined,
    proactive: options.proactive === true,
    steering,
    signal: taskAbortController.signal,
    messageIds: new Set(),
    continuedMessageId: thread?.message_id,
    deliveredMessageIds: new Set(),
  };
  let activeRequests = activeChatRequests.get(ctx.database);
  if (!activeRequests) {
    activeRequests = new Set();
    activeChatRequests.set(ctx.database, activeRequests);
  }
  activeRequests.add(activeRequest);

  try {
    await createTask(ctx.database, {
      ...taskKey,
      thread_id: threadId,
      task_text: taskText,
    });
    taskCreated = true;
  } catch (error) {
    logError("Failed to create task:", { error });
  }

  try {
    const explicitAgent = trigger?.agent;
    const threadAgent = getAgentById(thread?.agent_id) ?? normalAgent;
    const agent: AgentDefinition = explicitAgent ?? threadAgent;
    const savedAgentName =
      thread?.agent_id === "tofu" ? undefined : thread?.agent_name;
    const agentName = trigger?.name ?? savedAgentName ?? agent.name[0];
    const responseModel = routedModel ?? agent.MODEL;
    activeAgent = agent;
    activeAgentName = agentName;
    const topicId = getMessageTopicId(message, reply);
    if (options.nameThread && topicId !== undefined) {
      threadNaming = safelyNamePrivateThread(
        ctx,
        topicId,
        text,
        agent,
        taskAbortController.signal,
      );
    }
    const requestedTools = options.tools ?? agent.tools;
    const responseId =
      thread?.response_id &&
      (threadAgent.id === guestAgent.id ||
        !explicitAgent ||
        explicitAgent.id === threadAgent.id)
        ? thread.response_id
        : undefined;
    progressResponseId = responseId;
    const agentTools = options.routeModel
      ? requestedTools.filter((tool) => tool !== "set_reply_message_id")
      : requestedTools;
    const responseInstructions = agent.buildInstructions(chatId, agentName);
    const toolContext = getLlmToolContext(chatId, message);
    toolContext.conversationThreadId = threadId;
    toolContext.agentName = agentName;
    toolContext.onPollCreated = (pollId) => {
      createdPollIds.add(pollId);
    };
    toolContext.onDeliveredMessageId = (messageId) => {
      deliveredToolMessageIds.add(messageId);
      activeRequest.deliveredMessageIds.add(messageId);
    };
    const reactions = createMessageReactionTracker(
      ctx.api,
      chatId,
      message.message_id,
      SLOW_RESPONSE_REACTION_DELAY_MS,
    );
    if (agentTools.includes("like")) {
      toolContext.likeMessage = reactions.like;
    }
    if (agentTools.includes("stop_pending_threads")) {
      toolContext.stopPendingThreads = async () => {
        const [stopped] = await Promise.all([
          stopPendingThreads(ctx.database, taskKey),
          reactions.acknowledge(),
        ]);
        return stopped;
      };
    }
    if (
      !isFactCheck &&
      !(options.routeModel && isForwardedMessage(message)) &&
      (await getChatProgressEnabled(ctx.database, chatId))
    ) {
      progressUpdates = createProgressUpdates({
        signal: taskAbortController.signal,
        batchSize: (segments) => {
          let count = 0;
          while (
            count < segments.length &&
            getUtf8ByteLength(
              normalizeRichMarkdown(
                formatProgressSegments(segments.slice(0, count + 1)),
              ),
            ) <= TELEGRAM_RICH_MESSAGE_CHUNK_SIZE_BYTES
          )
            count++;
          return count;
        },
        send: async (segments) => {
          const sent = await sendAndLinkThread(
            ctx.database,
            {
              chat_id: chatId,
              thread_id: threadId,
              response_id: progressResponseId,
              agent_id: agent.id,
              agent_name: agentName,
            },
            () =>
              ctx.api.sendRichMessage(
                chatId,
                {
                  markdown: normalizeRichMarkdown(
                    formatProgressSegments(segments),
                  ),
                },
                getReplyDeliveryOptions(message, undefined),
                taskAbortController.signal as unknown as TelegramAbortSignal,
              ),
          );
          activeRequest.deliveredMessageIds.add(sent.message_id);
        },
        onError: (error) =>
          logError("Failed to send progress update", { error }),
      });
    }
    const llmResponse = await (async () => {
      try {
        return await withTypingAction(ctx, async () => {
          const requestOptions: LlmRequestOptions = {
            steering,
            toolBudget,
            textCredits: createTextCreditCharge(ctx),
            chargeCredits,
            database: ctx.database,
            api: ctx.api,
            context: toolContext,
            agentId: agent.id,
            preparePlots: true,
            telemetry: createLlmCallTelemetry(
              ctx.chat?.type,
              "normal",
              ctx.telemetry.event,
            ),
            onProgress: async (progress) => {
              progressResponseId = progress.responseId ?? progressResponseId;
              for (const segment of progress.segments ?? []) {
                for (const tool of segment.tools) usedTools.add(tool);
              }
              if (progress.segments)
                progressUpdates?.add(splitProgressSegments(progress.segments));
            },
            onWarning: isFactCheck
              ? undefined
              : (error) => sendLlmWarning(ctx, message, error),
            signal: taskAbortController.signal,
          };

          if (responseId) {
            const request = await buildLlmRequestInputs(
              ctx,
              await buildReplyRequestMessages(
                ctx.database,
                message,
                text,
                replyContext,
                options.imageMessages,
                true,
                { api: ctx.api, charge: chargeCredits },
              ),
              taskAbortController.signal,
            );

            return await requestLlm(
              addRoutingGoalInput(request, message, routingGoal),
              agentTools,
              responseId,
              requestOptions,
              responseInstructions,
              responseModel,
            );
          }

          const request = await buildLlmRequestInputs(
            ctx,
            forwardBatch
              ? await buildForwardBatchRequestMessages(
                  ctx.database,
                  forwardBatch,
                )
              : (options.requestMessages ??
                  (await buildReplyRequestMessages(
                    ctx.database,
                    message,
                    text,
                    replyContext,
                    options.imageMessages,
                    true,
                    { api: ctx.api, charge: chargeCredits },
                  ))),
            taskAbortController.signal,
          );

          return await requestLlm(
            addRoutingGoalInput(
              request,
              message,
              routingGoal,
              forwardBatch?.length,
            ),
            agentTools,
            undefined,
            requestOptions,
            responseInstructions,
            responseModel,
          );
        });
      } finally {
        reactions.stop();
        pendingProgress = (await progressUpdates?.stop()) ?? [];
      }
    })();

    taskAbortController.signal.throwIfAborted();
    for (const pollId of llmResponse.createdPollIds) {
      createdPollIds.add(pollId);
    }
    if (llmResponse.response_id) {
      progressResponseId = llmResponse.response_id;
    }
    if (llmResponse.ignored) {
      await reactions.acknowledge();
      await saveContinuationMessageThread(
        ctx,
        chatId,
        message.message_id,
        threadId,
        agent,
        agentName,
        llmResponse.response_id,
      );
      await finalizeCreatedPolls(ctx.database, createdPollIds, {
        threadId,
        agentId: agent.id,
        agentName,
        responseId: llmResponse.response_id,
      });
      await linkDeliveredToolMessages(
        ctx.database,
        chatId,
        deliveredToolMessageIds,
        {
          threadId,
          agentId: agent.id,
          agentName,
          responseId: llmResponse.response_id,
        },
      );
      return;
    }

    const responseReplyMessageId = options.routeModel
      ? message.message_id
      : llmResponse.replyMessageId;
    const formattedResponse = formatLlmResponse(llmResponse, {
      debug: await getChatDebugMode(ctx.database, chatId),
    });

    if (pendingProgress.some((segment) => segment.text?.trim())) {
      formattedResponse.richMarkdown = [
        pendingProgress
          .map((segment) => segment.text?.trim())
          .filter(Boolean)
          .join("\n\n"),
        formattedResponse.richMarkdown,
      ].join("\n\n");
    }

    const deliveredThread: DeliveredThread = {
      chat_id: chatId,
      thread_id: threadId,
      response_id: llmResponse.response_id,
      agent_id: agent.id,
      agent_name: agentName,
    };
    await sendRichMarkdownResponse(
      ctx,
      message,
      formattedResponse,
      responseReplyMessageId,
      taskAbortController.signal,
      deliveredThread,
    );

    responseSent = true;

    if (!llmResponse.response_id) {
      return;
    }

    await saveThread(ctx.database, {
      ...deliveredThread,
      message_id: message.message_id,
    });
    await finalizeCreatedPolls(ctx.database, createdPollIds, {
      threadId,
      agentId: agent.id,
      agentName,
      responseId: llmResponse.response_id,
    });
    await linkDeliveredToolMessages(
      ctx.database,
      chatId,
      deliveredToolMessageIds,
      {
        threadId,
        agentId: agent.id,
        agentName,
        responseId: llmResponse.response_id,
      },
    );
  } catch (error) {
    taskStatus =
      taskAbortController.signal.aborted || isAbortError(error)
        ? "canceled"
        : "failed";
    logError("Error handling message:", error);
    progressResponseId = getResumableResponseId(error, progressResponseId);
    if (taskAbortController.signal.reason === AGENT_STOP_REASON) return;
    const resumable = await saveResumableTaskThread(
      ctx,
      chatId,
      message,
      threadId,
      activeAgent,
      activeAgentName,
      progressResponseId,
      taskCreated,
    );

    if (taskStatus === "canceled") {
      const canceledResponse = resumable
        ? `Canceled. Resume: ${getResumeCommand(message.message_id)}`
        : "Canceled.";

      await sendAndLinkThread(
        ctx.database,
        {
          chat_id: chatId,
          thread_id: threadId,
          response_id: progressResponseId,
          agent_id: activeAgent.id,
          agent_name: activeAgentName,
        },
        () =>
          ctx.reply(canceledResponse, {
            ...linkPreviewOptions,
            ...getReplyDeliveryOptions(message, undefined),
          }),
      );
      return;
    }

    if (isFactCheck) {
      return;
    }

    let responseError = error;

    if (!(error instanceof LlmRequestError) && !responseSent) {
      try {
        const unavailableRichMessagePhoto =
          isUnavailableRichMessagePhotoError(error);
        await sendRecoveredErrorResponse(
          ctx,
          chatId,
          message,
          taskText,
          threadId,
          activeAgent,
          activeAgentName,
          error,
          progressResponseId,
          taskAbortController.signal,
          !resumable || unavailableRichMessagePhoto,
          toolBudget,
        );

        if (unavailableRichMessagePhoto) {
          taskStatus = "finished";
        }

        responseSent = true;
        return;
      } catch (recoveryError) {
        if (taskAbortController.signal.reason === AGENT_STOP_REASON) {
          progressResponseId = getResumableResponseId(
            recoveryError,
            progressResponseId,
          );
          return;
        }
        responseError = recoveryError;
        logError("Failed to recover from non-model error:", {
          originalError: error,
          recoveryError,
        });
      }
    }

    await sendRichMarkdownResponse(
      ctx,
      message,
      formatModelFailureResponse(
        responseError,
        resumable ? getResumeCommand(message.message_id) : undefined,
        [...usedTools],
        pendingProgress,
      ),
      null,
      undefined,
      {
        chat_id: chatId,
        thread_id: threadId,
        response_id: progressResponseId,
        agent_id: activeAgent.id,
        agent_name: activeAgentName,
      },
    );
    await options.onUnhandledError?.();
  } finally {
    steering.close();
    activeRequests.delete(activeRequest);
    await finalizeCreatedPolls(ctx.database, createdPollIds, {
      threadId,
      agentId: activeAgent.id,
      agentName: activeAgentName,
      responseId: progressResponseId,
    });
    await linkDeliveredToolMessages(
      ctx.database,
      chatId,
      deliveredToolMessageIds,
      {
        threadId,
        agentId: activeAgent.id,
        agentName: activeAgentName,
        responseId: progressResponseId,
      },
    );
    for (const messageId of activeRequest.messageIds) {
      await saveContinuationMessageThread(
        ctx,
        chatId,
        messageId,
        threadId,
        activeAgent,
        activeAgentName,
        progressResponseId,
      );
    }
    await progressUpdates?.stop();
    if (taskCreated) {
      try {
        await completeTask(ctx.database, taskKey, taskStatus);
      } catch (error) {
        logError("Failed to finish task:", { error });
      }
    }
    deleteTaskAbortController(taskKey);
    if (taskAbortController.signal.reason === AGENT_STOP_REASON) {
      await notifyAgentStoppedTask(
        ctx.database,
        ctx.api,
        { ...taskKey, thread_id: threadId, task_text: taskText },
        {
          agent_id: activeAgent.id,
          agent_name: activeAgentName,
          response_id: progressResponseId,
        },
        getMessageTopicId(message, reply),
      );
    }
    await threadNaming;
  }
}

function getThreadResponseId(thread: Thread | undefined): string | undefined {
  return thread?.response_id ?? undefined;
}

async function getGuestReplyThread(
  ctx: Context,
  message: TextMessage,
  reply: TextMessage,
): Promise<Thread | undefined> {
  if (!ctx.chat) return undefined;
  const chatId = ctx.chat.id;
  const conversationKey = getGuestConversationKey(
    message,
    getMessageTopicId(message, reply),
  );
  if (!conversationKey) return undefined;
  const messageScope = getGuestMessageScope(
    conversationKey,
    chatId,
    message.from?.id ?? 0,
  );
  const thread = await getGuestThreadLink(ctx.database, {
    conversation_key: messageScope,
    chat_id: chatId,
    message_id: reply.message_id,
  });

  if (thread?.response_id) {
    return thread;
  }

  // Only supergroups have shared message IDs between guest callers and the bot.
  if (ctx.chat.type === "supergroup") {
    const groupThread = await getDeliveredReplyThread(
      ctx.database,
      chatId,
      reply,
      ctx.me.id,
    );
    // Older guest rows may have come from timestamp guesses. Member delivery
    // records an agent name; guest delivery must use the exact scoped links.
    if (
      groupThread?.response_id &&
      (groupThread.agent_id !== guestAgent.id ||
        groupThread.agent_name !== null)
    )
      return groupThread;
  }
  const callerId =
    reply.guest_bot_caller_user?.id ?? reply.guest_bot_caller_chat?.id;
  // Only another account's view needs content recovery. In the original view
  // the delivery ID is authoritative, even if the text has since been edited.
  if (
    ctx.chat.type === "supergroup" ||
    reply.from?.id !== ctx.me.id ||
    callerId === undefined ||
    callerId === message.from?.id ||
    hasImageAttachments(reply)
  )
    return thread;
  const text =
    reply.text ?? reply.caption ?? getRichMessageText(reply.rich_message);
  const contentFingerprint = text && getGuestContentFingerprint(text);
  if (!contentFingerprint) return thread;
  const response = await getUniqueGuestResponseByContent(ctx.database, {
    conversationKey,
    callerId,
    contentFingerprint,
  });
  if (!response) return thread;
  // Cache the second account's message ID. All later replies to this parent
  // resume by ID even when its text changes or another identical answer appears.
  return await saveGuestThreadLink(ctx.database, {
    conversation_key: messageScope,
    chat_id: chatId,
    message_id: reply.message_id,
    thread_id: response.thread_id,
    response_id: response.response_id,
    agent_id: response.agent_id ?? guestAgent.id,
  });
}

async function saveGuestChatResponseThread(
  ctx: Context,
  chatId: number,
  message: TextMessage,
  threadId: number,
  llmResponse: LlmResponse,
  delivery: GuestResponseDelivery,
): Promise<void> {
  if (!llmResponse.response_id) {
    return;
  }

  try {
    const conversationKey = getGuestConversationKey(
      message,
      getMessageTopicId(message, getActualReply(message)),
    );
    if (!conversationKey) return;
    const messageScope = getGuestMessageScope(
      conversationKey,
      chatId,
      message.from?.id ?? 0,
    );
    const link = {
      chat_id: chatId,
      thread_id: threadId,
      response_id: llmResponse.response_id,
      agent_id: guestAgent.id,
    };
    await saveGuestThreadLink(ctx.database, {
      ...link,
      conversation_key: messageScope,
      message_id: message.message_id,
    });
    if (ctx.chat?.type === "supergroup")
      await saveThread(ctx.database, {
        ...link,
        message_id: message.message_id,
      });

    for (const sentMessage of delivery.sentMessages) {
      await saveGuestThreadLink(ctx.database, {
        ...link,
        conversation_key: messageScope,
        message_id: sentMessage.message_id,
      });
      if (ctx.chat?.type === "supergroup")
        await saveThread(ctx.database, {
          ...link,
          message_id: sentMessage.message_id,
        });
    }

    for (const reference of delivery.responseReferences) {
      const responseThread = await saveGuestResponseThread(ctx.database, {
        chat_id: chatId,
        conversation_key: conversationKey,
        caller_id: message.sender_chat?.id ?? message.from?.id,
        response_fingerprint: llmResponse.response_id,
        trigger_message_id: message.message_id,
        thread_id: threadId,
        response_id: llmResponse.response_id,
        agent_id: guestAgent.id,
        inline_message_id: reference.inline_message_id,
        content_fingerprint: reference.content_fingerprint,
      });
      const messageId = getGuestInlineMessageId(responseThread);
      if (messageId !== undefined) {
        await saveGuestThreadLink(ctx.database, {
          ...link,
          conversation_key: messageScope,
          message_id: messageId,
        });
        if (ctx.chat?.type === "supergroup")
          await saveThread(ctx.database, { ...link, message_id: messageId });
      }
    }
  } catch (error) {
    logError("Failed to save guest response thread:", {
      responseId: llmResponse.response_id,
      error,
    });
  }
}

async function handleGuestChatRequest(
  ctx: Context,
  message: TextMessage,
  text: string,
  imageMessages: LlmContextMessage[] = [message],
): Promise<void> {
  if (!ctx.chat) {
    return;
  }

  const inputError = getUserInputLimitError(message);
  if (inputError) {
    await sendGuestMarkdownResponse(ctx, message, inputError);
    return;
  }

  const chatId = ctx.chat.id;
  const toolBudget = new LlmToolBudget();
  const chargeCredits = createCreditCharge(ctx, true);
  try {
    await chargeCredits("request");
  } catch (error) {
    await sendGuestMarkdownResponse(ctx, message, getErrorDetails(error));
    return;
  }

  try {
    const reply = getActualReply(message);
    const replyContext = getReplyContext(message, reply);
    const thread = reply
      ? await getGuestReplyThread(ctx, message, reply)
      : undefined;
    const threadId =
      thread?.thread_id ??
      getMessageTopicId(message, reply) ??
      message.message_thread_id ??
      message.message_id;
    const responseId = getThreadResponseId(thread);
    const agentTools = guestAgent.tools;
    const toolContext = getLlmToolContext(chatId, message);
    const request = await buildLlmRequestInputs(
      ctx,
      await buildReplyRequestMessages(
        ctx.database,
        message,
        text,
        replyContext,
        imageMessages,
        ctx.chat.type === "supergroup",
        { api: ctx.api, charge: chargeCredits },
      ),
    );
    let llmResponse = await requestLlm(
      request,
      agentTools,
      responseId,
      {
        toolBudget,
        textCredits: createTextCreditCharge(ctx, true),
        chargeCredits,
        database: ctx.database,
        api: ctx.api,
        context: toolContext,
        agentId: guestAgent.id,
        preparePlots: true,
        telemetry: createLlmCallTelemetry(
          ctx.chat.type,
          "guest",
          ctx.telemetry.event,
        ),
      },
      guestAgent.buildInstructions(chatId),
      guestAgent.MODEL,
    );

    let delivery: GuestResponseDelivery;

    try {
      delivery = await sendGuestLlmResponse(ctx, message, llmResponse);
    } catch (error) {
      if (!isUnavailableRichMessagePhotoError(error)) {
        throw error;
      }

      logError("Guest response contained unavailable image media", { error });
      llmResponse = await requestLlm(
        formatSystemPromptMessageXml(getErrorRecoveryPrompt(text, error)),
        [],
        llmResponse.response_id,
        {
          toolBudget,
          textCredits: createTextCreditCharge(ctx, true),
          database: ctx.database,
          context: toolContext,
          agentId: guestAgent.id,
          preparePlots: true,
          telemetry: createLlmCallTelemetry(
            ctx.chat.type,
            "guest",
            ctx.telemetry.event,
          ),
        },
        guestAgent.buildInstructions(chatId),
        guestAgent.MODEL,
      );

      try {
        delivery = await sendGuestLlmResponse(ctx, message, llmResponse);
      } catch (retryError) {
        if (!isUnavailableRichMessagePhotoError(retryError)) {
          throw retryError;
        }

        logError("Retried guest response still contained unavailable image", {
          error: retryError,
        });
        llmResponse = {
          ...llmResponse,
          response:
            stripRichMessageImages(
              stripRichMarkdownVisualBlocks(llmResponse.response ?? ""),
            ) || "I couldn't send that image.",
        };
        delivery = await sendGuestLlmResponse(ctx, message, llmResponse);
      }
    }

    await saveGuestChatResponseThread(
      ctx,
      chatId,
      message,
      threadId,
      llmResponse,
      delivery,
    );
  } catch (error) {
    logError("Error handling guest message:", error);

    await sendGuestMarkdownResponse(
      ctx,
      message,
      formatModelFailureMessage(error),
    );
  }
}

function getProactiveTools(): ToolName[] {
  return normalAgent.tools.filter(
    (tool) => !PROACTIVE_DISABLED_TOOLS.has(tool),
  );
}

function formatStoredMessageXml(message: MessageMetadata): string {
  const dateTime = getPromptDateTimeFromEpochSeconds(message.date_timestamp);

  return formatPromptMessageXml(
    {
      id: message.message_id,
      type: message.type,
      sender: message.sender_name,
      sender_id: message.sender_id,
      media_group_id: message.media_group_id,
      date: dateTime?.date,
      time: dateTime?.time,
    },
    normalizeWhitespace(message.text),
    {
      reply:
        message.reply_to_message_id === undefined
          ? undefined
          : { attributes: { id: message.reply_to_message_id } },
    },
  );
}

function buildProactiveRequestMessages(messages: MessageMetadata[]): Array<{
  text: string;
  message: undefined;
}> {
  const instructions = [
    "Automatic internal trigger: you were called into the chat after the configured message interval.",
    "Use the recent chat context in the following messages, equivalent to read_last_messages with count 10, and answer naturally as Laylo.",
    "Do not mention the automatic trigger, counters, or tools. Keep it short and make one useful, funny, or context-aware contribution to the current conversation.",
  ].join("\n");

  return [
    { text: formatSystemPromptMessageXml(instructions), message: undefined },
    ...messages.map((message) => ({
      text: formatStoredMessageXml(message),
      message: undefined,
    })),
  ];
}

function shouldSkipProactiveAgentResponse(
  ctx: Context,
  message: TextMessage,
): boolean {
  const text = getMessageText(message);
  const reply = getActualReply(message);

  return (
    !text ||
    ctx.chat?.type === "private" ||
    startsWithCommandPrefix(text) ||
    isAddressed(text, ctx.me.username) ||
    isDirectReplyToBot(reply, ctx.me.id)
  );
}

export async function prepareProactiveAgentResponse(
  ctx: Context,
  message: ProactiveTriggerMessage,
  chatId: number,
): Promise<(() => Promise<void>) | undefined> {
  if (await areAutomaticResponsesBanished(ctx.database, chatId, message))
    return;
  if (!(await hasUsageRemaining(ctx.database, chatId, ctx.from?.id))) return;
  const textMessage = message as TextMessage;

  if (shouldSkipProactiveAgentResponse(ctx, textMessage)) {
    return;
  }

  if (
    !(await advanceMessageInterval(ctx.database, "proactive", chatId)) ||
    Math.random() >= PROACTIVE_TRIGGER_CHANCE
  ) {
    return;
  }

  return () => sendProactiveAgentResponse(ctx, message, chatId);
}

async function sendProactiveAgentResponse(
  ctx: Context,
  message: ProactiveTriggerMessage,
  chatId: number,
): Promise<void> {
  if (await areAutomaticResponsesBanished(ctx.database, chatId, message))
    return;
  const textMessage = message as TextMessage;
  const reply = getActualReply(textMessage);
  const threadId = getMessageTopicId(textMessage, reply);
  const messages = await readLastMessages(PROACTIVE_CONTEXT_MESSAGE_COUNT, {
    database: ctx.database,
    chatId,
    messageId: message.message_id,
    threadId: getMessageTopicScope(textMessage, reply),
  });

  if (messages.length === 0) {
    return;
  }

  const contextMessages = await retryInaudibleVoiceMessages(
    ctx.database,
    ctx.api,
    messages,
    toVoiceTranscriptionCharge(createCreditCharge(ctx, false)),
  );
  await handleChatRequest(ctx, textMessage, PROACTIVE_TASK_TEXT, {
    silentQuota: true,
    proactive: true,
    requestMessages: buildProactiveRequestMessages(contextMessages),
    taskText: PROACTIVE_TASK_TEXT,
    threadId,
    tools: getProactiveTools(),
  });
}

export async function replyWithResumeTask(
  ctx: Context,
  messageId: number,
): Promise<void> {
  if (!ctx.chat) {
    return;
  }

  const taskKey = {
    chat_id: ctx.chat.id,
    message_id: messageId,
  };
  const task = await getTask(ctx.database, taskKey);

  if (!task) {
    await ctx.reply("Task not found.");
    return;
  }

  if (task.status === "working") {
    await ctx.reply("Task is still working.");
    return;
  }

  if (task.status === "finished") {
    await ctx.reply("Task already finished.");
    return;
  }

  if (!(await hasResumableTask(ctx.database, taskKey))) {
    await ctx.reply("Task has no progress to resume.");
    return;
  }

  const thread = await getThread(ctx.database, taskKey);

  if (!thread?.response_id) {
    await ctx.reply("Task has no progress to resume.");
    return;
  }

  const message = ctx.message as TextMessage;
  await handleChatRequest(ctx, message, getResumePrompt(task.task_text), {
    thread,
    taskText: `Resume: ${task.task_text}`,
  });
}

const STOP_REPLY_CHAIN_LIMIT = 200;

function isOwnStopMessage(request: ActiveChatRequest, messageId: number) {
  return (
    request.triggerMessageIds.has(messageId) ||
    request.messageIds.has(messageId) ||
    request.deliveredMessageIds.has(messageId)
  );
}

/** Whether the request continues a reply chain that passes through a message. */
async function continuesReplyChain(
  database: Database,
  request: ActiveChatRequest,
  messageId: number,
): Promise<boolean> {
  const chatId = request.message.chat?.id;
  if (chatId === undefined) return false;
  const reply = getActualReply(request.message);
  const topic = getMessageTopicId(request.message, reply);
  for (const start of new Set([
    reply?.message_id,
    request.continuedMessageId,
  ])) {
    let current = start;
    // Stored reply IDs only point backwards, which also rules out cycles.
    for (
      let step = 0;
      current !== undefined && step < STOP_REPLY_CHAIN_LIMIT;
      step++
    ) {
      if (current === messageId) return true;
      if (current < messageId) break;
      const parent = await getRememberedMessage(
        database,
        chatId,
        current,
      ).catch((error: unknown) => {
        logError("Could not read the remembered reply chain", {
          chatId,
          messageId: current,
          error,
        });
        return undefined;
      });
      if (!parent || parent.thread_id !== topic) break;
      const next: number | undefined = parent.reply_to_message_id;
      current = next !== undefined && next < current ? next : undefined;
    }
  }
  return false;
}

async function getStopThreadTargets(
  ctx: Context,
  stopMessage: TextMessage,
  reply: TextMessage,
  active: ActiveChatRequest[],
): Promise<ActiveChatRequest[]> {
  // Private chats carry history without replies, so the topic is the thread.
  const privateTopic =
    ctx.chat?.type === "private"
      ? getMessageTopicId(stopMessage, reply)
      : undefined;
  const targets = [];
  for (const request of active) {
    if (
      isOwnStopMessage(request, reply.message_id) ||
      (ctx.chat?.type === "private"
        ? request.topicId === privateTopic
        : // Group conversations continue through replies; a forum topic
          // holds many of them.
          await continuesReplyChain(ctx.database, request, reply.message_id))
    )
      targets.push(request);
  }
  return targets;
}

/**
 * Stops the sender's most recent running task, or every running task in the
 * thread of the replied message.
 */
export async function replyWithStopTask(ctx: Context): Promise<void> {
  const message = ctx.message as TextMessage | undefined;
  if (!ctx.chat || !message) return;
  const chatId = ctx.chat.id;
  const active = [...(activeChatRequests.get(ctx.database) ?? [])].filter(
    (request) => !request.signal.aborted && request.message.chat?.id === chatId,
  );
  const reply = getActualReply(message);
  let targets: ActiveChatRequest[];
  if (reply) {
    targets = await getStopThreadTargets(ctx, message, reply, active);
  } else {
    const author = getMessageSenderId(message);
    const latest = active.findLast(
      (request) =>
        !request.proactive &&
        author !== undefined &&
        author === getMessageSenderId(request.message) &&
        Boolean(message.sender_chat) === Boolean(request.message.sender_chat),
    );
    targets = latest ? [latest] : [];
  }

  let stopped = 0;
  for (const request of targets) {
    const result = await cancelTask(ctx.database, {
      chat_id: chatId,
      message_id: request.message.message_id,
    });
    if (result === "canceled") stopped++;
  }
  // Each stopped task answers with its own cancellation and resume command.
  if (stopped > 0) return;

  await ctx.reply(ctx.t(reply ? "stop-no-thread-task" : "stop-no-task"), {
    reply_parameters: {
      message_id: message.message_id,
      allow_sending_without_reply: true,
    },
  });
}

chatComposer.on("guest_message", async (ctx, next) => {
  if (
    !ctx.chat ||
    !ctx.guestMessage ||
    (ctx.chat.type === "private" && !ctx.from)
  ) {
    await next();
    return;
  }

  const incomingMessage = ctx.guestMessage as TextMessage;
  const incomingText = getMessageText(incomingMessage);
  ctx.telemetry.event("message_checked", {
    chat_type: ctx.chat.type === "private" ? "private" : "group",
    mode: "guest",
    mentioned: incomingText
      ? isAddressed(incomingText, ctx.me.username)
      : false,
  });
  const mediaGroupMessages = await collectMediaGroupMessages(
    ctx.chat.id,
    incomingMessage,
  );
  const message = selectGuestMediaGroupMessage(mediaGroupMessages);

  if (!message || message.message_id !== incomingMessage.message_id) {
    await next();
    return;
  }

  const text = getMessageText(message);
  const usageArgs = text
    ? parseGuestUsageCommand(text, ctx.me.username)
    : undefined;

  if (usageArgs !== undefined) {
    const response = await handleUsageCommand(
      ctx.database,
      getUsageOwner(ctx, true),
      usageArgs,
      isBotAdmin(ctx),
      ctx.t,
    );

    await sendGuestTextResponse(ctx, message, response);
    return;
  }

  if (
    (!text?.trim() && !hasMessagesReadableAttachments(mediaGroupMessages)) ||
    startsWithCommandPrefix(text)
  ) {
    await next();
    return;
  }

  await handleGuestChatRequest(ctx, message, text ?? "", mediaGroupMessages);
});

chatComposer.on("message", async (ctx, next) => {
  if (!ctx.chat) {
    await next();
    return;
  }

  const incomingMessage = ctx.message as TextMessage;
  const incomingText = getMessageText(incomingMessage);
  const topicId = getMessageTopicId(
    incomingMessage,
    getActualReply(incomingMessage),
  );
  const privateChat = ctx.chat.type === "private";
  const botPostLinks = privateChat
    ? undefined
    : getBotPostXLinks(ctx, incomingMessage);
  const routerEnabled = await smartRepliesEnabled(
    ctx,
    ctx.database,
    incomingMessage,
    Boolean(botPostLinks),
  );
  const xLinks = routerEnabled ? botPostLinks : undefined;
  const linkedBotPost = xLinks !== undefined;
  // Zero identifies the default DM conversation in storage, never delivery.
  const conversationTopicId = privateChat ? (topicId ?? 0) : topicId;
  // Count every incoming message before mention filtering or album selection.
  ctx.telemetry.event("message_checked", {
    chat_type: ctx.chat.type === "private" ? "private" : "group",
    mode: "normal",
    mentioned: incomingText
      ? isAddressed(incomingText, ctx.me.username)
      : false,
  });
  const mediaGroupMessages = await collectMediaGroupMessages(
    ctx.chat.id,
    incomingMessage,
  );
  const message = linkedBotPost
    ? incomingMessage
    : (mediaGroupMessages.find(
        (candidate) =>
          !startsWithCommandPrefix(getMessageText(candidate)) &&
          (Boolean(getMessageText(candidate)?.trim()) ||
            hasMessagesReadableAttachments(mediaGroupMessages)) &&
          getSteeringTarget(ctx, candidate),
      ) ??
      selectNormalMediaGroupMessage(
        mediaGroupMessages,
        ctx.me.username,
        ctx.me.id,
        privateChat,
        routerEnabled,
      ));

  if (!message || message.message_id !== incomingMessage.message_id) {
    await next();
    return;
  }

  const messageText = getMessageText(message);
  const text = xLinks
    ? joinTextParts(
        [
          messageText,
          ...[...xLinks].filter((link) => !messageText?.includes(link)),
        ],
        "\n",
      )
    : messageText;
  const reply = getActualReply(message);
  if (await trySteerChatRequest(ctx, message, text ?? "", mediaGroupMessages))
    return;
  const replyContext = getReplyContext(message, reply);
  const isDirectBotReply = isDirectReplyToBot(reply, ctx.me.id);
  const addressed = text ? isAddressed(text, ctx.me.username) : false;
  // Smart replies supplement name invocations, bot replies, and private chats.
  const routeModel =
    linkedBotPost ||
    (routerEnabled && !addressed && !isDirectBotReply && !privateChat);
  const smartForward = routeModel && isForwardedMessage(message);
  let thread = reply
    ? ctx.chat.type !== "private" &&
      (reply.guest_bot_caller_user || reply.guest_bot_caller_chat)
      ? await getGuestReplyThread(ctx, message, reply)
      : await getDeliveredReplyThread(
          ctx.database,
          ctx.chat.id,
          reply,
          ctx.me.id,
        )
    : undefined;
  // Only DMs inherit history without a reply. A forum topic scopes tools and
  // delivery, but does not make separate group requests one conversation.
  if (privateChat && !thread && !reply && conversationTopicId !== undefined) {
    thread = await getLatestTopicThread(ctx.database, {
      chatId: ctx.chat.id,
      threadId: conversationTopicId,
      beforeMessageId: message.message_id,
    });
  }
  const repliedTask =
    reply && !thread
      ? await getTask(ctx.database, {
          chat_id: ctx.chat.id,
          message_id: reply.message_id,
        })
      : undefined;
  if (
    (!text?.trim() &&
      !smartForward &&
      !(
        hasMessagesReadableAttachments(mediaGroupMessages) &&
        (isDirectBotReply || privateChat)
      )) ||
    (!linkedBotPost && startsWithCommandPrefix(text)) ||
    (!addressed && !isDirectBotReply && !privateChat && !routerEnabled)
  ) {
    await next();
    return;
  }

  const options: HandleChatRequestOptions = {
    silentQuota: routeModel,
    reply,
    replyContext,
    thread,
    threadId: repliedTask?.thread_id ?? conversationTopicId,
    nameThread:
      privateChat && topicId !== undefined && !thread && Boolean(text?.trim()),
    imageMessages: mediaGroupMessages,
    routeModel,
    linkedBotPost,
    onUnhandledError: next,
  };
  if (smartForward) {
    let batcher = smartForwardBatchers.get(ctx.database);
    if (!batcher) {
      batcher = new ForwardBatcher(handleSmartForwardBatch);
      smartForwardBatchers.set(ctx.database, batcher);
    }
    const scope = getMessageTopicScope(message, reply);
    await batcher.add(`${ctx.chat.id}:${scope ?? "general"}`, {
      ctx,
      message,
      text: text ?? "",
      options,
    });
  } else {
    await handleChatRequest(ctx, message, text ?? "", options);
  }
});
