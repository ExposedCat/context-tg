import { InputFile } from "grammy";
import { rememberSentVoiceTranscript } from "../messages.ts";
import {
  MAX_POLLY_VOICE_CHARS,
  PollyTtsConfigError,
  PollyTtsValidationError,
  synthesizePollyVoice,
} from "../polly-tts.ts";
import { cacheVoiceTranscript } from "../voice-transcription.ts";
import type { FunctionToolRunner } from "./types.ts";
import {
  getFiniteNumber,
  getJsonError,
  getMissingContextResponse,
  getString,
} from "./utils.ts";

export const replyWithVoiceToolDefinition = {
  type: "function",
  name: "reply_with_voice",
  description:
    "Synthesize and send a Telegram voice message using Amazon Polly (Maxim) in the current chat/topic. Pass plain spoken text without Markdown, code blocks, bullet lists, or raw URLs. If the voice message is your whole response, also call ignore (in the same step or next) so no duplicate text reply is sent.",
  parameters: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description: `Plain spoken text to voice aloud (1-${MAX_POLLY_VOICE_CHARS} characters).`,
      },
      reply_to_message_id: {
        type: ["integer", "null"],
        description:
          "Optional Telegram message ID to reply to. Omit to reply to the current message; pass null to send without replying.",
        minimum: 1,
      },
    },
    required: ["text"],
    additionalProperties: false,
  },
  strict: false,
} as const;

function resolveReplyTarget(
  raw: unknown,
  defaultMessageId: number,
): number | null {
  if (raw === null) return null;
  if (raw === undefined) return defaultMessageId;
  const parsed = getFiniteNumber(raw);
  if (parsed === undefined || !Number.isSafeInteger(parsed) || parsed < 1) {
    throw new PollyTtsValidationError(
      "reply_to_message_id must be a positive integer or null.",
    );
  }
  return parsed;
}

export const executeReplyWithVoice: FunctionToolRunner = async (
  args,
  context,
  options,
) => {
  const missingContext = getMissingContextResponse("send voice reply", context);
  if (missingContext || !context) return missingContext ?? "";

  if (!options?.api) {
    return getJsonError(
      "Cannot send voice reply: Telegram API is unavailable.",
    );
  }

  try {
    const text = getString(args?.text);
    const replyTarget = resolveReplyTarget(
      args?.reply_to_message_id,
      context.messageId,
    );

    const synthesized = await synthesizePollyVoice(text, {
      signal: options.signal,
    });

    const sent = await options.api.sendVoice(
      context.chatId,
      new InputFile(synthesized.audio, "voice.ogg"),
      {
        ...(synthesized.duration !== undefined
          ? { duration: synthesized.duration }
          : {}),
        ...(context.threadId !== undefined
          ? { message_thread_id: context.threadId }
          : {}),
        ...(replyTarget !== null
          ? {
              reply_parameters: {
                message_id: replyTarget,
                allow_sending_without_reply: true,
              },
            }
          : {}),
      },
      options.signal as Parameters<typeof options.api.sendVoice>[3],
    );

    context.onDeliveredMessageId?.(sent.message_id);

    if (options.database) {
      const fileUniqueId = sent.voice?.file_unique_id;
      if (fileUniqueId) {
        await cacheVoiceTranscript(options.database, fileUniqueId, text).catch(
          () => {},
        );
      }
      await rememberSentVoiceTranscript(
        options.database,
        context.chatId,
        sent.message_id,
        text,
        options.api,
      ).catch(() => {});
    }

    return JSON.stringify({
      sent: true,
      message_id: sent.message_id,
      ...(synthesized.duration !== undefined
        ? { duration: synthesized.duration }
        : {}),
      voice: synthesized.voice,
    });
  } catch (error) {
    if (
      error instanceof PollyTtsValidationError ||
      error instanceof PollyTtsConfigError
    ) {
      return getJsonError(`Cannot send voice reply: ${error.message}`);
    }
    const details = error instanceof Error ? error.message : String(error);
    return getJsonError(`Cannot send voice reply: ${details}`);
  }
};
