import { APP_ENV } from "../features/env.ts";
import {
  formatImageMarkdown,
  type SavedImageMediaType,
} from "../features/images.ts";
import type { MessageMetadata } from "../features/messages.ts";
import {
  ARCHIVE_MIGRATION_ID,
  type ArchiveMessage,
  archiveRequest,
  extractArchiveMediaTypes,
  messageArchiveMapping,
  messageHasCaptionText,
} from "../features/opensearch-messages.ts";

type StoredImageRow = {
  id: string;
  file_id: string;
  media_type: SavedImageMediaType;
};

type ExistingTargetMeta = {
  revision?: string;
  observed_at?: number;
  edit_date?: number;
  deleted?: boolean;
};

export type UpgradeArchiveOptions = {
  sourceIndex: string;
  targetIndex: string;
  imagesIndex: string;
  markVerified?: boolean;
  batchSize?: number;
  onProgress?: (stats: UpgradeArchiveStats) => void;
};

export type UpgradeArchiveStats = {
  scanned: number;
  written: number;
  skipped: number;
  imagesRestored: number;
  withMediaTypes: number;
};

const DEFAULT_BATCH_SIZE = 400;
const IMAGE_REF_PATTERN = /tg:\/\/(photo|document)\?id=([A-Za-z0-9_-]{1,64})/g;

function indexPath(index: string, suffix = ""): string {
  return `/${encodeURIComponent(index)}${suffix}`;
}

async function loadStoredImages(
  imagesIndex: string,
): Promise<Map<string, StoredImageRow>> {
  const images = new Map<string, StoredImageRow>();
  let searchAfter: unknown[] | undefined;
  for (;;) {
    let result: {
      hits: {
        hits: { _id: string; _source: StoredImageRow; sort: unknown[] }[];
      };
      timed_out: boolean;
    };
    try {
      result = await archiveRequest(
        indexPath(imagesIndex, "/_search?allow_partial_search_results=false"),
        {
          size: 1000,
          sort: [{ _id: "asc" }],
          query: { match_all: {} },
          ...(searchAfter ? { search_after: searchAfter } : {}),
        },
      );
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "status" in error &&
        error.status === 404
      ) {
        return images;
      }
      throw error;
    }
    if (result.timed_out)
      throw new Error(`OpenSearch timed out reading ${imagesIndex}.`);
    const hits = result.hits.hits;
    if (hits.length === 0) break;
    for (const { _source } of hits) {
      if (_source?.id && _source.file_id) {
        images.set(_source.id, {
          id: _source.id,
          file_id: _source.file_id,
          media_type: _source.media_type === "document" ? "document" : "photo",
        });
      }
    }
    searchAfter = hits.at(-1)?.sort;
  }
  return images;
}

async function ensureTargetIndex(targetIndex: string): Promise<void> {
  try {
    await archiveRequest(
      indexPath(targetIndex),
      messageArchiveMapping(),
      "PUT",
    );
  } catch (error) {
    if (
      !(
        error &&
        typeof error === "object" &&
        "type" in error &&
        error.type === "resource_already_exists_exception"
      )
    ) {
      throw error;
    }
  }
}

function extractImageReferenceIds(text: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(IMAGE_REF_PATTERN)) {
    const id = match[2];
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function hasEmbeddableImageMedia(message: MessageMetadata): boolean {
  return (message.media ?? []).some(
    (item) =>
      Boolean(item.file_id) &&
      (item.type === "photo" ||
        (item.type === "document" &&
          (item.mime_type?.toLowerCase().startsWith("image/") ||
            item.reference?.includes("tg://document?id=") ||
            item.reference?.includes("tg://photo?id=")))),
  );
}

export function upgradeArchiveDocument(
  source: ArchiveMessage,
  images: ReadonlyMap<string, StoredImageRow>,
  now: number,
): { doc: ArchiveMessage; restoredImage: boolean } {
  if (source.deleted || !source.message) {
    return { doc: { ...source }, restoredImage: false };
  }

  let message = source.message;
  let restoredImage = false;
  let embeddingDueAt = source.embedding_due_at;
  let revision = source.revision;

  if (!hasEmbeddableImageMedia(message)) {
    const refIds = extractImageReferenceIds(message.text);
    const existingFileIds = new Set(
      (message.media ?? [])
        .map((item) => item.file_id)
        .filter((id): id is string => Boolean(id)),
    );
    const restoredMedia = refIds.flatMap((imageId) => {
      const stored = images.get(imageId);
      if (!stored || existingFileIds.has(stored.file_id)) return [];
      existingFileIds.add(stored.file_id);
      return [
        {
          type: stored.media_type,
          file_id: stored.file_id,
          reference: formatImageMarkdown(stored.id, stored.media_type),
          ...(stored.media_type === "document"
            ? { mime_type: "image/png" }
            : {}),
        },
      ];
    });

    if (restoredMedia.length > 0) {
      message = {
        ...message,
        media: [...(message.media ?? []), ...restoredMedia],
      };
      restoredImage = true;
      embeddingDueAt = now;
      revision ??= `upgrade:${source.chat_id}:${source.message_id}`;
    }
  }

  const mediaTypes = extractArchiveMediaTypes(message);
  const upgraded: ArchiveMessage = {
    ...source,
    message,
    literal: source.literal ?? message.text.normalize("NFKC").toLowerCase(),
    has_caption_text: messageHasCaptionText(message),
    ...(revision !== undefined ? { revision } : {}),
    ...(embeddingDueAt !== undefined
      ? { embedding_due_at: embeddingDueAt }
      : {}),
    ...(mediaTypes.length > 0 ? { media_types: mediaTypes } : {}),
  };
  if (mediaTypes.length === 0) delete upgraded.media_types;
  return { doc: upgraded, restoredImage };
}

function isUnchangedInTarget(
  source: ArchiveMessage,
  target: ExistingTargetMeta | undefined,
): boolean {
  if (!target) return false;
  if (Boolean(source.deleted) !== Boolean(target.deleted)) return false;
  if (source.revision !== undefined) {
    return source.revision === target.revision;
  }
  if (
    target.revision !== undefined &&
    !target.revision.startsWith("upgrade:")
  ) {
    return false;
  }
  return (
    source.edit_date === target.edit_date &&
    source.observed_at === target.observed_at
  );
}

async function fetchExistingTargetMeta(
  targetIndex: string,
  ids: string[],
): Promise<Map<string, ExistingTargetMeta>> {
  const existing = new Map<string, ExistingTargetMeta>();
  if (ids.length === 0) return existing;
  const result = await archiveRequest<{
    docs: { _id: string; found?: boolean; _source?: ExistingTargetMeta }[];
  }>(
    indexPath(
      targetIndex,
      "/_mget?_source_includes=revision,observed_at,edit_date,deleted",
    ),
    { ids },
  );
  for (const doc of result.docs) {
    if (doc.found && doc._source) existing.set(doc._id, doc._source);
  }
  return existing;
}

async function bulkWrite(
  targetIndex: string,
  writes: { id: string; doc: ArchiveMessage }[],
): Promise<void> {
  if (writes.length === 0) return;
  const body = `${writes
    .flatMap(({ id, doc }) => [
      JSON.stringify({ index: { _index: targetIndex, _id: id } }),
      JSON.stringify(doc),
    ])
    .join("\n")}\n`;
  const result = await archiveRequest<{
    errors: boolean;
    items: {
      index: { _id: string; status: number; error?: { type: string } };
    }[];
  }>("/_bulk", body);
  const failed = result.items.filter(({ index }) => index.status >= 300);
  if (result.errors || failed.length > 0) {
    const first = failed[0]?.index;
    throw new Error(
      `Bulk write to ${targetIndex} failed for ${failed.length} docs (first: ${first?._id} ${first?.status} ${first?.error?.type ?? ""}).`,
    );
  }
}

async function countMessages(
  index: string,
  deleted?: boolean,
): Promise<number> {
  const filter: Record<string, unknown>[] = [
    { term: { record_type: "message" } },
  ];
  if (deleted !== undefined) filter.push({ term: { deleted } });
  const result = await archiveRequest<{ count: number }>(
    indexPath(index, "/_count"),
    { query: { bool: { filter } } },
  );
  return result.count;
}

export async function upgradeMessageArchive(
  options: UpgradeArchiveOptions,
): Promise<UpgradeArchiveStats> {
  const {
    sourceIndex,
    targetIndex,
    imagesIndex,
    markVerified = true,
    batchSize = DEFAULT_BATCH_SIZE,
    onProgress,
  } = options;
  if (sourceIndex === targetIndex)
    throw new Error("Source and target indices must differ.");

  const images = await loadStoredImages(imagesIndex);
  await ensureTargetIndex(targetIndex);

  const stats: UpgradeArchiveStats = {
    scanned: 0,
    written: 0,
    skipped: 0,
    imagesRestored: 0,
    withMediaTypes: 0,
  };
  const now = Date.now();
  let searchAfter: unknown[] | undefined;

  for (;;) {
    const page = await archiveRequest<{
      hits: {
        hits: { _id: string; _source: ArchiveMessage; sort: unknown[] }[];
      };
      timed_out: boolean;
    }>(indexPath(sourceIndex, "/_search?allow_partial_search_results=false"), {
      size: batchSize,
      sort: [{ chat_id: "asc" }, { message_id: "asc" }],
      query: { term: { record_type: "message" } },
      ...(searchAfter ? { search_after: searchAfter } : {}),
    });
    if (page.timed_out)
      throw new Error(`OpenSearch timed out scanning ${sourceIndex}.`);
    const hits = page.hits.hits;
    if (hits.length === 0) break;

    const existing = await fetchExistingTargetMeta(
      targetIndex,
      hits.map(({ _id }) => _id),
    );
    const writes: { id: string; doc: ArchiveMessage }[] = [];

    for (const { _id, _source } of hits) {
      stats.scanned += 1;
      if (isUnchangedInTarget(_source, existing.get(_id))) {
        stats.skipped += 1;
        continue;
      }
      const { doc, restoredImage } = upgradeArchiveDocument(
        _source,
        images,
        now,
      );
      if (restoredImage) stats.imagesRestored += 1;
      if (doc.media_types && doc.media_types.length > 0)
        stats.withMediaTypes += 1;
      writes.push({ id: _id, doc });
    }

    await bulkWrite(targetIndex, writes);
    stats.written += writes.length;
    onProgress?.({ ...stats });
    searchAfter = hits.at(-1)?.sort;
  }

  await archiveRequest(indexPath(targetIndex, "/_refresh"), {});

  if (markVerified) {
    const [sourceAll, targetAll, sourceLive, targetLive] = await Promise.all([
      countMessages(sourceIndex),
      countMessages(targetIndex),
      countMessages(sourceIndex, false),
      countMessages(targetIndex, false),
    ]);
    if (targetAll < sourceAll || targetLive < sourceLive) {
      throw new Error(
        `Archive verification failed: source=(${sourceAll} total, ${sourceLive} live) vs target=(${targetAll} total, ${targetLive} live).`,
      );
    }
    await archiveRequest(
      indexPath(targetIndex, `/_doc/${ARCHIVE_MIGRATION_ID}?refresh=wait_for`),
      {
        record_type: "migration",
        verified: true,
        upgraded_from: sourceIndex,
        upgraded_at: new Date().toISOString(),
        messages: targetAll,
        live_messages: targetLive,
        images_queued: stats.imagesRestored,
      },
      "PUT",
    );
  }

  return stats;
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const flag = (name: string) => {
    const idx = args.indexOf(name);
    return idx !== -1 ? args[idx + 1] : undefined;
  };
  const sourceIndex = flag("--source") ?? "context-messages-v1";
  const targetIndex = flag("--target") ?? APP_ENV.OPENSEARCH_MESSAGES_INDEX;
  const imagesIndex =
    flag("--images-index") ?? `${APP_ENV.OPENSEARCH_STORE_PREFIX}-images`;
  const markVerified = !args.includes("--no-verify");

  let lastLogged = 0;
  const result = await upgradeMessageArchive({
    sourceIndex,
    targetIndex,
    imagesIndex,
    markVerified,
    onProgress(stats) {
      if (stats.scanned - lastLogged >= 10_000) {
        lastLogged = stats.scanned;
        console.log(JSON.stringify(stats));
      }
    },
  });
  console.log("Upgrade complete:", JSON.stringify(result));
}
