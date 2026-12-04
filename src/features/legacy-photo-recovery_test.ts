import { test } from "bun:test";
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { Api, type Transformer } from "grammy";

Bun.env.BOT_TOKEN ??= "123:test";
Bun.env.ADMIN_ID ??= "1";
Bun.env.LLM_BASE_URL ??= "https://llm.test/v1";
Bun.env.LLM_API_KEY ??= "test";
Bun.env.KEENABLE_API_KEY ??= "test";
Bun.env.CLOUDFLARE_ACCOUNT_ID ??= "test-account";
Bun.env.CLOUDFLARE_API_TOKEN ??= "test-token";
Bun.env.OPENSEARCH_URL = "http://opensearch.test";
Bun.env.OPENSEARCH_MESSAGES_INDEX = "context-messages-test";

const [
  { initDatabase },
  { getImageById },
  {
    extractForwardedImageMedia,
    recoverOneLegacyPhoto,
    replacePhotoAttachmentMarker,
  },
] = await Promise.all([
  import("./database.ts"),
  import("./images.ts"),
  import("./legacy-photo-recovery.ts"),
]);

test("replacePhotoAttachmentMarker preserves captions and forwarded prefixes", () => {
  strictEqual(
    replacePhotoAttachmentMarker(
      "[photo attachment]\nпомните мой скин на вот этот танк?",
      "![](tg://photo?id=image_abc)",
    ),
    "![](tg://photo?id=image_abc)\nпомните мой скин на вот этот танк?",
  );
  strictEqual(
    replacePhotoAttachmentMarker(
      'Forwarded from "Alice"\n[photo attachment]',
      "![](tg://photo?id=image_abc)",
    ),
    'Forwarded from "Alice"\n![](tg://photo?id=image_abc)',
  );
  strictEqual(
    replacePhotoAttachmentMarker(
      "caption only",
      "![](tg://photo?id=image_abc)",
    ),
    "![](tg://photo?id=image_abc)\ncaption only",
  );
});

test("extractForwardedImageMedia selects largest photo or image document", () => {
  deepStrictEqual(
    extractForwardedImageMedia({
      photo: [
        { file_id: "small", file_unique_id: "u1", width: 100, height: 100 },
        {
          file_id: "big",
          file_unique_id: "u2",
          width: 1280,
          height: 720,
          file_size: 42000,
        },
      ],
    }),
    {
      mediaType: "photo",
      fileId: "big",
      fileUniqueId: "u2",
      width: 1280,
      height: 720,
      size: 42000,
    },
  );
  strictEqual(
    extractForwardedImageMedia({
      document: { file_id: "pdf", mime_type: "application/pdf" },
    }),
    undefined,
  );
});

test("recoverOneLegacyPhoto forwards, deletes cache copy, registers image, updates archive, and marks missing docs unavailable", async () => {
  const database = await initDatabase()();
  const originalFetch = globalThis.fetch;
  const chatId = -1001756869879;
  const cacheChatId = -100999;
  const deletedFromCache: number[] = [];
  const forwardCalls: Array<{ from: number; id: number }> = [];
  const osUpdates: Array<{ path: string; body: Record<string, unknown> }> = [];

  const api = new Api("123:test");
  api.config.use((async (_prev, method, payload) => {
    const p = payload as Record<string, unknown>;
    if (method === "forwardMessage") {
      const from = Number(p.from_chat_id);
      const id = Number(p.message_id);
      forwardCalls.push({ from, id });
      if (id === 1157699) {
        return {
          ok: true,
          result: {
            message_id: 9001,
            date: 1796400000,
            chat: { id: cacheChatId, type: "supergroup" },
            photo: [
              {
                file_id: "small-id",
                file_unique_id: "su",
                width: 90,
                height: 90,
              },
              {
                file_id: "recovered-file-id",
                file_unique_id: "ru",
                width: 1280,
                height: 720,
                file_size: 12345,
              },
            ],
          },
        };
      }
      if (id === 2) {
        return {
          ok: false,
          error_code: 400,
          description: "Bad Request: message to forward not found",
        };
      }
      if (from === -1001459050125) {
        return {
          ok: false,
          error_code: 400,
          description: "Bad Request: chat not found",
        };
      }
    }
    if (method === "deleteMessage") {
      deletedFromCache.push(Number(p.message_id));
      return { ok: true, result: true };
    }
    throw new Error(`Unexpected Telegram call: ${method}`);
  }) as Transformer);

  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.includes("/_doc/")) {
      return Response.json({
        _source: {
          record_type: "message",
          chat_id: chatId,
          message_id: 1157699,
          deleted: false,
          revision: "legacy:1157699",
          media_types: ["image"],
          message: {
            chat_id: chatId,
            message_id: 1157699,
            sender_id: 849670500,
            sender_name: "Artem",
            date: "2026-08-04T10:47:12.000Z",
            date_timestamp: 1785840432,
            text: "[photo attachment]\nпомните мой скин на вот этот танк?",
          },
        },
      });
    }
    if (url.pathname.includes("/_update/")) {
      osUpdates.push({
        path: url.pathname,
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return Response.json({ result: "updated" });
    }
    throw new Error(`Unexpected fetch: ${url.href}`);
  }) as typeof fetch;

  try {
    const inaccessible = new Set<number>();
    const r1 = await recoverOneLegacyPhoto(
      database,
      api,
      cacheChatId,
      chatId,
      1157699,
      inaccessible,
    );
    strictEqual(r1, "recovered");
    deepStrictEqual(deletedFromCache, [9001]);
    strictEqual(osUpdates.length, 1);

    const script = osUpdates[0].body.script as {
      params: {
        text: string;
        media: { file_id: string; reference: string };
        embedding_due_at: number;
      };
    };
    const match = /tg:\/\/photo\?id=(image_[a-f0-9]+)/.exec(script.params.text);
    ok(match);
    ok(script.params.text.endsWith("\nпомните мой скин на вот этот танк?"));
    strictEqual(script.params.media.file_id, "recovered-file-id");
    ok(script.params.embedding_due_at > 0);
    const stored = await getImageById(database, match[1]);
    strictEqual(stored?.file_id, "recovered-file-id");

    // Deleted message is marked unavailable.
    const r2 = await recoverOneLegacyPhoto(
      database,
      api,
      cacheChatId,
      chatId,
      2,
      inaccessible,
    );
    strictEqual(r2, "unavailable");

    // Inaccessible chat is cached so subsequent messages skip Telegram calls.
    const r3 = await recoverOneLegacyPhoto(
      database,
      api,
      cacheChatId,
      -1001459050125,
      10,
      inaccessible,
    );
    strictEqual(r3, "unavailable");
    ok(inaccessible.has(-1001459050125));
    const callsBefore = forwardCalls.length;
    const r4 = await recoverOneLegacyPhoto(
      database,
      api,
      cacheChatId,
      -1001459050125,
      11,
      inaccessible,
    );
    strictEqual(r4, "unavailable");
    strictEqual(forwardCalls.length, callsBefore);
  } finally {
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});
