import { createDebug } from "@grammyjs/debug";
import { type Api, Composer } from "grammy";
import type { Context } from "../bot.ts";
import type { Database } from "./database.ts";
import { APP_ENV } from "./env.ts";
import { LLM_DEPLOYMENTS } from "./llm-deployments.ts";
import { getChatVoiceTranscriptionEnabled } from "./llm-models.ts";
import {
  fetchLlmProvider,
  isLlmProviderStatus,
  withLlmFallback,
} from "./llm-provider.ts";
import { isRecord, joinTextParts } from "./telegram-message-content.ts";
import {
  type CreditCharge,
  CreditLimitError,
  createCreditCharge,
} from "./usage.ts";

export const INAUDIBLE_VOICE_MESSAGE = "Inaudible voice message";

// Telegram bots can only download files up to 20 MB.
const MAX_VOICE_FILE_SIZE = 20 * 1024 * 1024;
const TRANSCRIPTION_TIMEOUT_MS = 120_000;
const AZURE_AUDIO_TRANSCRIPTIONS_API_VERSION = "2025-03-01-preview";

export type VoiceTranscriptionsTable = {
  file_unique_id: string;
  text: string;
  created_at: string;
};

export type TelegramVoice = {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  mime_type?: string;
};

// Pays for one new transcription; resolves false when credits ran out.
export type VoiceTranscriptionCharge = () => Promise<boolean>;

type VoiceMessage = {
  text?: string;
  caption?: string;
  voice?: unknown;
  reply_to_message?: VoiceMessage;
};

const logError = createDebug("app:voice:error");
const pendingTranscriptions = new Map<string, Promise<string | undefined>>();

function getVoice(
  message: VoiceMessage | undefined,
): TelegramVoice | undefined {
  const voice = message?.voice;
  return isRecord(voice) &&
    typeof voice.file_id === "string" &&
    typeof voice.file_unique_id === "string"
    ? (voice as TelegramVoice)
    : undefined;
}

// Voice messages never carry text, so a text field marks a transcribed one.
export function isTranscribedVoiceMessage(
  message: { text?: unknown; voice?: unknown } | undefined,
): boolean {
  return message?.voice !== undefined && typeof message.text === "string";
}

class TranscriptionProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

async function downloadVoice(
  api: Api,
  voice: TelegramVoice,
  signal: AbortSignal,
): Promise<File> {
  const file = await api.getFile(
    voice.file_id,
    signal as Parameters<Api["getFile"]>[1],
  );
  if (!file.file_path) throw new Error("Telegram voice file path is missing.");

  const path = file.file_path.split("/").map(encodeURIComponent).join("/");
  const response = await fetch(
    `https://api.telegram.org/file/bot${APP_ENV.BOT_TOKEN}/${path}`,
    { signal },
  );
  if (!response.ok) {
    throw new Error(`Telegram voice download failed: ${response.status}`);
  }

  return new File([await response.arrayBuffer()], "voice.ogg", {
    type: voice.mime_type ?? "audio/ogg",
  });
}

export function getTranscriptionUrl(baseURL: string, model: string): string {
  const normalized = baseURL.replace(/\/+$/, "");
  const url = new URL(normalized);
  if (
    (url.hostname.endsWith(".openai.azure.com") ||
      url.hostname.endsWith(".services.ai.azure.com")) &&
    url.pathname === "/openai/v1"
  ) {
    return `${url.origin}/openai/deployments/${encodeURIComponent(model)}/audio/transcriptions?api-version=${AZURE_AUDIO_TRANSCRIPTIONS_API_VERSION}`;
  }
  return `${normalized}/audio/transcriptions`;
}

async function requestTranscription(
  model: string,
  audio: File,
  signal: AbortSignal,
): Promise<string> {
  return await withLlmFallback(
    async (fallback) => {
      const form = new FormData();
      form.append("model", model);
      form.append("file", audio);
      form.append("response_format", "json");
      const baseURL = fallback?.baseURL ?? APP_ENV.LLM_BASE_URL;
      const response = await fetchLlmProvider(
        getTranscriptionUrl(baseURL, model),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${fallback?.apiKey ?? APP_ENV.LLM_API_KEY}`,
            Accept: "application/json",
          },
          body: form,
          signal,
        },
      ).catch((error) => {
        if (signal.aborted) throw error;
        throw new TranscriptionProviderError(String(error), undefined, {
          cause: error,
        });
      });
      const body = await response.text();
      if (!response.ok) {
        throw new TranscriptionProviderError(
          `Transcription API returned HTTP ${response.status}: ${body.slice(0, 200)}`,
          response.status,
        );
      }
      const payload: unknown = JSON.parse(body);
      if (!isRecord(payload) || typeof payload.text !== "string") {
        throw new Error("Transcription API response did not include text.");
      }
      return payload.text.trim();
    },
    {
      operation: "transcription",
      model,
      signal,
      shouldFallback: (error) =>
        error instanceof TranscriptionProviderError &&
        (error.status === undefined || isLlmProviderStatus(error.status)),
    },
  );
}

export async function cacheVoiceTranscript(
  database: Database,
  fileUniqueId: string,
  text: string,
): Promise<void> {
  const clean = text.trim();
  if (!clean) return;
  await database
    .insertInto("voice_transcriptions")
    .values({
      file_unique_id: fileUniqueId,
      text: clean,
      created_at: new Date().toISOString(),
    })
    .onConflict((conflict) =>
      conflict.column("file_unique_id").doUpdateSet({ text: clean }),
    )
    .execute();
}

async function transcribe(
  database: Database,
  api: Api,
  voice: TelegramVoice,
  model: string,
): Promise<string | undefined> {
  try {
    const signal = AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS);
    const audio = await downloadVoice(api, voice, signal);
    const text = await requestTranscription(model, audio, signal);
    if (!text) return undefined;

    await cacheVoiceTranscript(database, voice.file_unique_id, text);
    return text;
  } catch (error) {
    logError("Failed to transcribe voice message", {
      fileUniqueId: voice.file_unique_id,
      error,
    });
    return undefined;
  }
}

// Returns the transcript, or undefined when transcription failed. Concurrent
// updates for the same voice (e.g. a reply snapshot) share one request.
function transcribeVoice(
  database: Database,
  api: Api,
  voice: TelegramVoice,
  model: string,
): Promise<string | undefined> {
  const pending = pendingTranscriptions.get(voice.file_unique_id);
  if (pending) return pending;

  const transcription = transcribe(database, api, voice, model).finally(() =>
    pendingTranscriptions.delete(voice.file_unique_id),
  );
  pendingTranscriptions.set(voice.file_unique_id, transcription);
  return transcription;
}

// Messages whose voice could not be transcribed. Storage marks them so a
// later read can retry once the chat has credits again.
const inaudibleVoiceMessages = new WeakSet<object>();

export function isInaudibleVoiceMessage(message: object): boolean {
  return inaudibleVoiceMessages.has(message);
}

export async function getCachedVoiceTranscript(
  database: Database,
  fileUniqueId: string,
): Promise<string | undefined> {
  const cached = await database
    .selectFrom("voice_transcriptions")
    .select("text")
    .where("file_unique_id", "=", fileUniqueId)
    .executeTakeFirst();
  return cached?.text;
}

// Resolves a transcript from the cache or a newly paid request. Returns null
// without an STT deployment and undefined when transcription failed or the
// chat could not pay for it.
export async function getVoiceTranscript(
  database: Database,
  api: Api,
  voice: TelegramVoice,
  charge?: VoiceTranscriptionCharge,
): Promise<string | null | undefined> {
  const cached = await getCachedVoiceTranscript(database, voice.file_unique_id);
  if (cached !== undefined) return cached;

  const model = LLM_DEPLOYMENTS.stt.deploymentName;
  if (!model) return null;
  // Check what can fail for free before charging for the attempt.
  if ((voice.file_size ?? 0) > MAX_VOICE_FILE_SIZE) return undefined;
  if (charge && !(await charge())) return undefined;
  return await transcribeVoice(database, api, voice, model);
}

// Gives a voice message its transcript as text so every downstream feature
// (storage, embeddings, agent name triggers, replies) treats it as text.
export async function applyVoiceTranscription(
  database: Database,
  api: Api,
  message: VoiceMessage | undefined,
  charge?: VoiceTranscriptionCharge,
): Promise<void> {
  const voice = getVoice(message);
  if (!message || !voice || typeof message.text === "string") return;

  const transcript = await getVoiceTranscript(database, api, voice, charge);
  // Without an STT deployment, voice messages stay plain media.
  if (transcript === null) return;

  message.text = joinTextParts(
    [transcript ?? INAUDIBLE_VOICE_MESSAGE, message.caption],
    "\n\n",
  );
  if (transcript === undefined) inaudibleVoiceMessages.add(message);
}

export function toVoiceTranscriptionCharge(
  charge: CreditCharge,
): VoiceTranscriptionCharge {
  return async () => {
    try {
      await charge("voice_transcription");
      return true;
    } catch (error) {
      if (error instanceof CreditLimitError) return false;
      throw error;
    }
  };
}

export const voiceTranscriptionComposer = new Composer<Context>();

voiceTranscriptionComposer.use(async (ctx, next) => {
  const { update } = ctx;
  const message =
    update.message ??
    update.edited_message ??
    update.channel_post ??
    update.edited_channel_post ??
    update.guest_message;
  const voiceMessages = [message, message?.reply_to_message].filter(
    (item) => getVoice(item) !== undefined,
  );
  if (
    message &&
    ctx.chat &&
    voiceMessages.length > 0 &&
    (await getChatVoiceTranscriptionEnabled(ctx.database, ctx.chat.id))
  ) {
    const charge = toVoiceTranscriptionCharge(
      createCreditCharge(ctx, update.guest_message !== undefined),
    );
    await Promise.all(
      voiceMessages.map((item) =>
        applyVoiceTranscription(ctx.database, ctx.api, item, charge),
      ),
    );
  }
  await next();
});
