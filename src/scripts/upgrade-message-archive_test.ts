import { test } from "bun:test";
import { deepStrictEqual, ok, strictEqual } from "node:assert";

const testUrl = Bun.env.OPENSEARCH_TEST_URL;

test.skipIf(!testUrl)(
  "bilingual analyzer, media_type filter, and archive upgrade with image backfill work end to end",
  async () => {
    if (!testUrl) throw new Error("OPENSEARCH_TEST_URL is required.");
    const runId = crypto.randomUUID();
    const sourceIndex = `context-upgrade-src-${runId}`;
    const targetIndex = `context-upgrade-dst-${runId}`;
    const imagesIndex = `context-upgrade-img-${runId}`;
    const chatId = -100999888777;
    const vector = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
    const otherVector = Array.from({ length: 768 }, (_, i) =>
      i === 1 ? 1 : 0,
    );

    Bun.env.OPENSEARCH_URL = testUrl;
    Bun.env.OPENSEARCH_MESSAGES_INDEX = targetIndex;

    const {
      archiveRequest,
      messageArchiveMapping,
      requireVerifiedMessageArchive,
    } = await import("../features/opensearch-messages.ts");
    const { executeSearchChat } = await import("../features/llm-tools/chat.ts");
    const { search, getCloudflareEmbeddingUrl } = await import(
      "../features/messages.ts"
    );
    const { upgradeMessageArchive } = await import(
      "./upgrade-message-archive.ts"
    );

    const actualFetch = globalThis.fetch;
    try {
      await archiveRequest(`/${sourceIndex}`, messageArchiveMapping(), "PUT");
      await archiveRequest(`/${imagesIndex}`, {}, "PUT");

      await archiveRequest(
        `/${imagesIndex}/_doc/image_oldphoto?refresh=true`,
        {
          id: "image_oldphoto",
          file_id: "tg-file-old-photo",
          media_type: "photo",
          created_at: "2026-09-30T10:00:00.000Z",
        },
        "PUT",
      );
      await archiveRequest(
        `/${imagesIndex}/_doc/image_olddoc?refresh=true`,
        {
          id: "image_olddoc",
          file_id: "tg-file-old-doc",
          media_type: "document",
          created_at: "2026-09-30T10:01:00.000Z",
        },
        "PUT",
      );

      const makeDoc = (
        id: number,
        text: string,
        extra: Record<string, unknown> = {},
      ) => ({
        record_type: "message",
        chat_id: chatId,
        message_id: id,
        deleted: false,
        revision: `legacy:${id}`,
        vector: id === 5 ? otherVector : vector,
        literal: text.toLowerCase(),
        message: {
          chat_id: chatId,
          message_id: id,
          date: "2026-10-01T12:00:00.000Z",
          date_timestamp: 1790856000 + id,
          sender_id: 42,
          sender_name: "Artem",
          text,
          ...extra,
        },
      });

      const seedDocs: [string, Record<string, unknown>][] = [
        [
          `message:${chatId}:1`,
          makeDoc(1, "в танках раньше был отличный баланс"),
        ],
        [`message:${chatId}:2`, makeDoc(2, "World of Tanks Online")],
        [`message:${chatId}:3`, makeDoc(3, "это было не просто обсуждение")],
        [
          `message:${chatId}:4`,
          makeDoc(4, "![](tg://photo?id=image_oldphoto)\nангар танков"),
        ],
        [
          `message:${chatId}:5`,
          makeDoc(5, "![](tg://document?id=image_olddoc)"),
        ],
        [`message:${chatId}:6`, makeDoc(6, "[photo attachment] старый скрин")],
        [
          `message:${chatId}:7`,
          makeDoc(7, "![](tg://photo?id=image_newphoto)", {
            media: [
              {
                type: "photo",
                file_id: "already-has-file-id",
                reference: "![](tg://photo?id=image_newphoto)",
              },
            ],
          }),
        ],
        [
          `message:${chatId}:8`,
          makeDoc(8, "голосовое про танки", {
            type: "voice",
            media: [{ type: "voice", file_id: "v1" }],
          }),
        ],
        [
          "source:qdrant:legacy-bloat",
          { record_type: "qdrant_source", point: { id: "x" } },
        ],
      ];

      const bulkBody = `${seedDocs
        .flatMap(([id, doc]) => [
          JSON.stringify({ index: { _index: sourceIndex, _id: id } }),
          JSON.stringify(doc),
        ])
        .join("\n")}\n`;
      await archiveRequest("/_bulk?refresh=true", bulkBody);

      const firstRun = await upgradeMessageArchive({
        sourceIndex,
        targetIndex,
        imagesIndex,
        markVerified: true,
      });
      strictEqual(firstRun.scanned, 8);
      strictEqual(firstRun.written, 8);
      strictEqual(firstRun.skipped, 0);
      strictEqual(firstRun.imagesRestored, 2);
      strictEqual(firstRun.withMediaTypes, 5);
      await requireVerifiedMessageArchive(1, 0);

      // Idempotent catch-up skips unchanged documents.
      const secondRun = await upgradeMessageArchive({
        sourceIndex,
        targetIndex,
        imagesIndex,
        markVerified: true,
      });
      strictEqual(secondRun.written, 0);
      strictEqual(secondRun.skipped, 8);

      // Restored old photo/doc gained media.file_id and embedding_due_at, while new photo was not re-queued.
      const doc4 = await archiveRequest<{
        _source: {
          embedding_due_at?: number;
          media_types?: string[];
          message: { media?: { type: string; file_id?: string }[] };
        };
      }>(`/${targetIndex}/_doc/message:${chatId}:4`);
      ok((doc4._source.embedding_due_at ?? 0) > 0);
      deepStrictEqual(doc4._source.media_types, ["image"]);
      strictEqual(
        doc4._source.message.media?.[0]?.file_id,
        "tg-file-old-photo",
      );

      const doc5 = await archiveRequest<{
        _source: {
          embedding_due_at?: number;
          media_types?: string[];
          message: { media?: { type: string; file_id?: string }[] };
        };
      }>(`/${targetIndex}/_doc/message:${chatId}:5`);
      ok((doc5._source.embedding_due_at ?? 0) > 0);
      deepStrictEqual(doc5._source.media_types?.sort(), ["document", "image"]);
      strictEqual(doc5._source.message.media?.[0]?.file_id, "tg-file-old-doc");

      const doc7 = await archiveRequest<{
        _source: { embedding_due_at?: number };
      }>(`/${targetIndex}/_doc/message:${chatId}:7`);
      strictEqual(doc7._source.embedding_due_at, undefined);

      // Verify ru_en stemming & stopword/minimum_should_match filtering on lexical branch, plus media_type filter.
      globalThis.fetch = Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          if (String(input) === getCloudflareEmbeddingUrl()) {
            return Response.json({
              success: true,
              result: { data: [{ embedding: vector }] },
            });
          }
          return actualFetch(input, init);
        },
        { preconnect: actualFetch.preconnect },
      ) as typeof fetch;

      // Russian stemming: "танки" lexically matches "в танках" (message 1).
      const tankHits = await search({
        chatId,
        queries: ["танки"],
        mediaType: "none",
      });
      ok(
        tankHits.some(
          (m) => m.message_id === 1 && m.matched_by.includes("lexical"),
        ),
      );
      // mediaType: "none" must exclude images (4, 5, 6, 7) and voice (8).
      ok(tankHits.every((m) => [1, 2, 3].includes(m.message_id)));

      // Multi-word query "Обсуждение World of Tanks" must match "World of Tanks Online" (2), NOT "это было не просто обсуждение" (3) lexically.
      const wotHits = await search({
        chatId,
        queries: ["Обсуждение World of Tanks"],
        mediaType: "none",
      });
      ok(
        wotHits.some(
          (m) => m.message_id === 2 && m.matched_by.includes("lexical"),
        ),
      );
      const noiseHit = wotHits.find((m) => m.message_id === 3);
      ok(!noiseHit || !noiseHit.matched_by.includes("lexical"));

      // media_type: "image" returns only images (4, 5, 6, 7), excluding plain text and voice.
      const imageWindows = JSON.parse(
        String(
          await executeSearchChat(
            {
              queries: ["танк"],
              target: "group",
              media_type: "image",
              limit: 10,
            },
            { chatId, messageId: 100 },
          ),
        ),
      ) as Array<{ anchor_ids: number[] }>;
      const imageAnchors = imageWindows.flatMap((w) => w.anchor_ids);
      ok(imageAnchors.length > 0);
      ok(imageAnchors.every((id) => [4, 5, 6, 7].includes(id)));

      // media_type: "voice" returns only voice (8).
      const voiceHits = await search({
        chatId,
        queries: ["танки"],
        mediaType: "voice",
      });
      deepStrictEqual(
        voiceHits.map((m) => m.message_id),
        [8],
      );
    } finally {
      globalThis.fetch = actualFetch;
      await actualFetch(`${testUrl}/${sourceIndex}`, { method: "DELETE" });
      await actualFetch(`${testUrl}/${targetIndex}`, { method: "DELETE" });
      await actualFetch(`${testUrl}/${imagesIndex}`, { method: "DELETE" });
    }
  },
  60_000,
);
