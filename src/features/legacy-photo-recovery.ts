import { createDebug } from "@grammyjs/debug";
import type { Api } from "grammy";
import { delay } from "../utils/async.ts";
import type { Database } from "./database.ts";
import { APP_ENV } from "./env.ts";
import {
  formatImageMarkdown,
  type SavedImageMediaType,
  saveImageFileId,
} from "./images.ts";
import {
  type ArchiveMessage,
  archiveMessageId,
  archivePath,
  archiveRequest,
  messageHasCaptionText,
} from "./opensearch-messages.ts";
import {
  getImageMimeTypeFromFilename,
  getLargestPhoto,
  isRecord,
  type PhotoSize,
  type TelegramDocument,
} from "./telegram-message-content.ts";

const logDebug = createDebug("app:messages:debug");
const logError = createDebug("app:messages:error");

const RECOVERY_BATCH_SIZE = 25;
// Stay under Telegram's ~20 messages/min supergroup limit for Media Cache.
const FORWARD_PACING_MS = 3_200;
const TRANSIENT_ERROR_DELAY_MS = 15_000;
const MAX_RETRY_AFTER_SECONDS = 300;
const PHOTO_ATTACHMENT_MARKER = /\[photo attachment\]/i;

type CandidateDoc = {
  chat_id: number;
  message_id: number;
};

type ForwardedMedia = {
  mediaType: SavedImageMediaType;
  fileId: string;
  fileUniqueId?: string;
  name?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  size?: number;
};

export function replacePhotoAttachmentMarker(
  text: string,
  markdown: string,
): string {
  if (PHOTO_ATTACHMENT_MARKER.test(text)) {
    return text.replace(PHOTO_ATTACHMENT_MARKER, markdown);
  }
  return text.trim() ? `${markdown}\n${text}` : markdown;
}

export function extractForwardedImageMedia(
  forwarded: unknown,
): ForwardedMedia | undefined {
  if (!isRecord(forwarded)) return undefined;
  if (Array.isArray(forwarded.photo)) {
    const largest = getLargestPhoto(forwarded.photo as PhotoSize[]) as
      | (PhotoSize & { file_unique_id?: string })
      | undefined;
    if (largest?.file_id) {
      return {
        mediaType: "photo",
        fileId: largest.file_id,
        ...(typeof largest.file_unique_id === "string"
          ? { fileUniqueId: largest.file_unique_id }
          : {}),
        ...(typeof largest.width === "number" ? { width: largest.width } : {}),
        ...(typeof largest.height === "number"
          ? { height: largest.height }
          : {}),
        ...(typeof largest.file_size === "number"
          ? { size: largest.file_size }
          : {}),
      };
    }
  }
  if (isRecord(forwarded.document)) {
    const doc = forwarded.document as TelegramDocument & {
      file_unique_id?: string;
      file_size?: number;
    };
    const mimeType =
      doc.mime_type ?? getImageMimeTypeFromFilename(doc.file_name);
    if (doc.file_id && mimeType?.toLowerCase().startsWith("image/")) {
      return {
        mediaType: "document",
        fileId: doc.file_id,
        ...(typeof doc.file_unique_id === "string"
          ? { fileUniqueId: doc.file_unique_id }
          : {}),
        ...(typeof doc.file_name === "string" ? { name: doc.file_name } : {}),
        mimeType,
        ...(typeof doc.file_size === "number" ? { size: doc.file_size } : {}),
      };
    }
  }
  return undefined;
}

function getTelegramErrorInfo(error: unknown): {
  errorCode?: number;
  retryAfter?: number;
  description?: string;
} {
  if (!isRecord(error)) return {};
  const errorCode =
    typeof error.error_code === "number" ? error.error_code : undefined;
  const description =
    typeof error.description === "string" ? error.description : undefined;
  const retryAfter =
    isRecord(error.parameters) &&
    typeof error.parameters.retry_after === "number"
      ? error.parameters.retry_after
      : undefined;
  return { errorCode, retryAfter, description };
}

function isPermanentForwardError(
  errorCode: number | undefined,
  description: string | undefined,
): boolean {
  if (errorCode === undefined) return false;
  if (errorCode === 403) return true;
  if (errorCode !== 400) return false;
  const lower = (description ?? "").toLowerCase();
  return (
    lower.includes("not found") ||
    lower.includes("message_id_invalid") ||
    lower.includes("protected content") ||
    lower.includes("can't be forwarded") ||
    lower.includes("chat_id_empty")
  );
}

async function ensureRecoveryMapping(): Promise<void> {
  await archiveRequest(
    archivePath("/_mapping"),
    { properties: { legacy_photo_recovery_status: { type: "keyword" } } },
    "PUT",
  );
}

async function fetchLegacyPhotoCandidates(
  limit: number,
): Promise<CandidateDoc[]> {
  const result = await archiveRequest<{
    hits: {
      hits: { _source: Pick<ArchiveMessage, "chat_id" | "message_id"> }[];
    };
    timed_out: boolean;
  }>(archivePath("/_search?allow_partial_search_results=false"), {
    size: limit,
    _source: ["chat_id", "message_id"],
    sort: [{ "message.date_timestamp": "desc" }, { message_id: "desc" }],
    query: {
      bool: {
        filter: [
          { term: { record_type: "message" } },
          { term: { deleted: false } },
          { term: { media_types: "image" } },
        ],
        must_not: [
          { exists: { field: "message.media.type" } },
          { exists: { field: "legacy_photo_recovery_status" } },
          { match_phrase: { "message.text": "tg://photo" } },
          { match_phrase: { "message.text": "tg://document" } },
        ],
      },
    },
  });
  if (result.timed_out)
    throw new Error("OpenSearch legacy photo candidate query timed out.");
  return result.hits.hits.map(({ _source }) => ({
    chat_id: _source.chat_id,
    message_id: _source.message_id,
  }));
}

const markUnavailableScript = `
  if (!ctx._source.deleted && (ctx._source.message == null || ctx._source.message.media == null || ctx._source.message.media.isEmpty())) {
    ctx._source.legacy_photo_recovery_status = 'unavailable';
  } else {
    ctx.op = 'noop';
  }
`;

async function markPhotoUnavailable(
  chatId: number,
  messageId: number,
): Promise<void> {
  await archiveRequest(
    archivePath(
      `/_update/${archiveMessageId(chatId, messageId)}?retry_on_conflict=5&refresh=wait_for`,
    ),
    { script: { source: markUnavailableScript } },
  );
}

const attachRecoveredPhotoScript = `
  if (ctx._source.deleted || ctx._source.message == null) {
    ctx.op = 'noop';
    return;
  }
  if (ctx._source.message.media != null && !ctx._source.message.media.isEmpty()) {
    ctx.op = 'noop';
    return;
  }
  ctx._source.message.text = params.text;
  ctx._source.message.media = [params.media];
  ctx._source.literal = params.literal;
  ctx._source.media_types = params.media_types;
  ctx._source.has_caption_text = params.has_caption_text;
  if (ctx._source.revision == null) {
    ctx._source.revision = params.fallback_revision;
  }
  ctx._source.embedding_due_at = params.embedding_due_at;
  ctx._source.remove('legacy_photo_recovery_status');
`;

async function updateRecoveredPhotoDoc(
  chatId: number,
  messageId: number,
  database: Database,
  media: ForwardedMedia,
): Promise<boolean> {
  const docId = archiveMessageId(chatId, messageId);
  const current = await archiveRequest<{ _source: ArchiveMessage }>(
    archivePath(`/_doc/${docId}`),
  );
  const existing = current._source;
  if (existing.deleted || !existing.message || existing.message.media?.length) {
    return false;
  }

  const saved = await saveImageFileId(database, media.fileId, media.mediaType);
  const reference = formatImageMarkdown(saved.id, saved.media_type);
  const updatedText = replacePhotoAttachmentMarker(
    existing.message.text,
    reference,
  );
  const mediaTypes = new Set(existing.media_types ?? []);
  mediaTypes.add("image");
  if (saved.media_type === "document") mediaTypes.add("document");

  const mediaEntry = {
    type: saved.media_type,
    file_id: saved.file_id,
    reference,
    ...(media.fileUniqueId !== undefined
      ? { file_unique_id: media.fileUniqueId }
      : {}),
    ...(media.name !== undefined ? { name: media.name } : {}),
    ...(media.mimeType !== undefined ? { mime_type: media.mimeType } : {}),
    ...(media.width !== undefined ? { width: media.width } : {}),
    ...(media.height !== undefined ? { height: media.height } : {}),
    ...(media.size !== undefined ? { size: media.size } : {}),
  };

  await archiveRequest(
    archivePath(`/_update/${docId}?retry_on_conflict=5&refresh=wait_for`),
    {
      script: {
        source: attachRecoveredPhotoScript,
        params: {
          text: updatedText,
          literal: updatedText.normalize("NFKC").toLowerCase(),
          media: mediaEntry,
          media_types: [...mediaTypes],
          has_caption_text: messageHasCaptionText({
            ...existing.message,
            text: updatedText,
          }),
          fallback_revision: `recovered:${chatId}:${messageId}`,
          embedding_due_at: Date.now(),
        },
      },
    },
  );
  return true;
}

export async function recoverOneLegacyPhoto(
  database: Database,
  api: Api,
  cacheChatId: number,
  chatId: number,
  messageId: number,
  inaccessibleChats: Set<number>,
): Promise<"recovered" | "unavailable" | "retry"> {
  if (inaccessibleChats.has(chatId)) {
    await markPhotoUnavailable(chatId, messageId);
    return "unavailable";
  }

  let forwardedId: number | undefined;
  try {
    const forwarded = await api.forwardMessage(cacheChatId, chatId, messageId, {
      disable_notification: true,
    });
    forwardedId = forwarded.message_id;
    const media = extractForwardedImageMedia(forwarded);
    if (!media) {
      await markPhotoUnavailable(chatId, messageId);
      return "unavailable";
    }
    await updateRecoveredPhotoDoc(chatId, messageId, database, media);
    return "recovered";
  } catch (error) {
    const { errorCode, retryAfter, description } = getTelegramErrorInfo(error);
    if (errorCode === 429 && retryAfter !== undefined) {
      const waitSeconds = Math.min(MAX_RETRY_AFTER_SECONDS, retryAfter + 1);
      logDebug("Rate limited during legacy photo recovery; pausing", {
        waitSeconds,
      });
      await delay(waitSeconds * 1_000);
      return "retry";
    }
    if (isPermanentForwardError(errorCode, description)) {
      if ((description ?? "").toLowerCase().includes("chat not found")) {
        inaccessibleChats.add(chatId);
      }
      await markPhotoUnavailable(chatId, messageId);
      return "unavailable";
    }
    logError("Transient failure recovering legacy photo", {
      chatId,
      messageId,
      error,
    });
    await delay(TRANSIENT_ERROR_DELAY_MS);
    return "retry";
  } finally {
    if (forwardedId !== undefined) {
      await api.deleteMessage(cacheChatId, forwardedId).catch((error) => {
        logError("Failed to delete forwarded legacy photo from Media Cache", {
          cacheChatId,
          forwardedId,
          error,
        });
      });
    }
  }
}

export function startLegacyPhotoRecovery(database: Database, api?: Api): void {
  const cacheChatId = APP_ENV.MEDIA_CACHE_CHAT_ID;
  if (!APP_ENV.OPENSEARCH_URL || !api || cacheChatId === undefined) return;

  void (async () => {
    try {
      await ensureRecoveryMapping();
    } catch (error) {
      logError("Failed to prepare legacy photo recovery mapping", { error });
      return;
    }

    const inaccessibleChats = new Set<number>();
    let recovered = 0;
    let unavailable = 0;

    for (;;) {
      let candidates: CandidateDoc[];
      try {
        candidates = await fetchLegacyPhotoCandidates(RECOVERY_BATCH_SIZE);
      } catch (error) {
        logError("Failed to query legacy photo recovery candidates", { error });
        await delay(TRANSIENT_ERROR_DELAY_MS);
        continue;
      }

      if (candidates.length === 0) {
        if (recovered > 0 || unavailable > 0) {
          logDebug("Legacy photo recovery finished", {
            recovered,
            unavailable,
          });
        }
        return;
      }

      for (const candidate of candidates) {
        const started = Date.now();
        let outcome = await recoverOneLegacyPhoto(
          database,
          api,
          cacheChatId,
          candidate.chat_id,
          candidate.message_id,
          inaccessibleChats,
        );
        if (outcome === "retry") {
          outcome = await recoverOneLegacyPhoto(
            database,
            api,
            cacheChatId,
            candidate.chat_id,
            candidate.message_id,
            inaccessibleChats,
          );
        }
        if (outcome === "recovered") recovered += 1;
        else if (outcome === "unavailable") unavailable += 1;

        if (
          (recovered + unavailable) % 25 === 0 &&
          recovered + unavailable > 0
        ) {
          logDebug("Legacy photo recovery progress", {
            recovered,
            unavailable,
          });
        }

        const elapsed = Date.now() - started;
        if (!inaccessibleChats.has(candidate.chat_id)) {
          const targetDelay =
            outcome === "unavailable" ? 200 : FORWARD_PACING_MS;
          if (elapsed < targetDelay) {
            await delay(targetDelay - elapsed);
          }
        }
      }
    }
  })();
}
