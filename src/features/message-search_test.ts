import { test } from "bun:test";
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert";
import { Api, Context as GrammyContext, type Transformer } from "grammy";
import type { MessageEntity } from "grammy/types";
import type { Context } from "../bot.ts";

const TEST_VECTOR = [1, 0];
const TEST_ENV = {
  BOT_TOKEN: "test",
  ADMIN_ID: "1",
  SQLITE_PATH: ":memory:",
  MEDIA_CACHE_CHAT_ID: "-10042",
  LLM_BASE_URL: "https://llm.test/v1",
  LLM_API_KEY: "test",
  KEENABLE_API_KEY: "test",
  CLOUDFLARE_ACCOUNT_ID: "test-account",
  CLOUDFLARE_API_TOKEN: "test-cf-token",
  QDRANT_URL: "https://qdrant.test",
} as const;
const CF_EMBEDDING_URL = `https://api.cloudflare.com/client/v4/accounts/${TEST_ENV.CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/google/embeddinggemma-2`;

for (const [name, value] of Object.entries(TEST_ENV)) {
  Bun.env[name] = value;
}

const [
  { assembleMessageSearchWindows },
  {
    CLOUDFLARE_EMBEDDING_MODEL,
    containsExactPhrase,
    createMessageIndexTransformer,
    formatRememberedMessageContent,
    fuseRankedMessageLists,
    getCloudflareEmbeddingUrl,
    messagesComposer,
    rememberTelegramMessage,
    setIndexedTextMessageHandler,
    waitForMessageIndexes,
  },
  { formatMessageContextJson },
  { initDatabase },
] = await Promise.all([
  import("./message-search.ts"),
  import("./messages.ts"),
  import("./llm-tools/chat.ts"),
  import("./database.ts"),
]);

type MessageMetadata = import("./messages.ts").MessageMetadata;
type MessageSearchResult = import("./messages.ts").MessageSearchResult;

function createCloudflareEmbeddingResponse(
  vectors: number[][] = [TEST_VECTOR],
  promptTokens = 12,
) {
  return Response.json({
    success: true,
    errors: [],
    messages: [],
    result: {
      object: "list",
      model: CLOUDFLARE_EMBEDDING_MODEL,
      data: vectors.map((embedding, index) => ({
        object: "embedding",
        index,
        embedding,
      })),
      usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
    },
  });
}

test("semantic search queries Cloudflare EmbeddingGemma 2 with search prefixes and degrades gracefully on error", async () => {
  const { search } = await import("./messages.ts");
  const originalFetch = globalThis.fetch;
  strictEqual(getCloudflareEmbeddingUrl(), CF_EMBEDDING_URL);
  try {
    const requests: { url: string; key: string | null; body: unknown }[] = [];
    const searchVectors: number[][] = [];
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url === CF_EMBEDDING_URL) {
        requests.push({
          url,
          key: new Headers(init?.headers).get("authorization"),
          body: JSON.parse(String(init?.body)),
        });
        return createCloudflareEmbeddingResponse([
          [0.25, 0.75],
          [0.5, 0.5],
        ]);
      }
      ok(url.startsWith(TEST_ENV.QDRANT_URL));
      if (url.endsWith("/points/search")) {
        searchVectors.push(JSON.parse(String(init?.body)).vector);
        return Response.json({ result: [] });
      }
      if (url.endsWith("/points/scroll")) {
        return Response.json({ result: { points: [] } });
      }
      return Response.json({ result: { payload_schema: {} } });
    }) as typeof fetch;

    await search({ queries: ["sunset photo", "cat meme"] });
    strictEqual(requests.length, 1);
    strictEqual(requests[0].key, `Bearer ${TEST_ENV.CLOUDFLARE_API_TOKEN}`);
    deepStrictEqual(requests[0].body, {
      input: [
        "task: search result | query: sunset photo",
        "task: search result | query: cat meme",
      ],
    });
    deepStrictEqual(searchVectors, [
      [0.25, 0.75],
      [0.5, 0.5],
    ]);

    let lexicalCalls = 0;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url === CF_EMBEDDING_URL) {
        return Response.json(
          {
            success: false,
            errors: [{ code: 7000, message: "Service unavailable" }],
          },
          { status: 503 },
        );
      }
      ok(url.startsWith(TEST_ENV.QDRANT_URL));
      if (url.endsWith("/points/scroll")) {
        lexicalCalls++;
        return Response.json({ result: { points: [] } });
      }
      return Response.json({ result: { payload_schema: {} } });
    }) as typeof fetch;

    deepStrictEqual(await search({ queries: ["sunset photo"] }), []);
    strictEqual(lexicalCalls, 1);

    // Capacity errors are retried after a pause.
    let capacityAttempts = 0;
    const retriedVectors: number[][] = [];
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url === CF_EMBEDDING_URL) {
        capacityAttempts++;
        return capacityAttempts === 1
          ? Response.json(
              {
                success: false,
                errors: [
                  {
                    code: 3040,
                    message: "Capacity temporarily exceeded, please try again.",
                  },
                ],
              },
              { status: 429 },
            )
          : createCloudflareEmbeddingResponse([[0.25, 0.75]]);
      }
      if (url.endsWith("/points/search")) {
        retriedVectors.push(JSON.parse(String(init?.body)).vector);
        return Response.json({ result: [] });
      }
      if (url.endsWith("/points/scroll")) {
        return Response.json({ result: { points: [] } });
      }
      return Response.json({ result: { payload_schema: {} } });
    }) as typeof fetch;

    await search({ queries: ["sunset photo"] });
    strictEqual(capacityAttempts, 2);
    deepStrictEqual(retriedVectors, [[0.25, 0.75]]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("concurrent Cloudflare embedding requests share at most three slots", async () => {
  const { search } = await import("./messages.ts");
  const originalFetch = globalThis.fetch;
  let inFlight = 0;
  let peak = 0;
  try {
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url === CF_EMBEDDING_URL) {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await Bun.sleep(20);
        inFlight--;
        return createCloudflareEmbeddingResponse([[1, 0]]);
      }
      if (url.endsWith("/points/search")) return Response.json({ result: [] });
      if (url.endsWith("/points/scroll"))
        return Response.json({ result: { points: [] } });
      return Response.json({ result: { payload_schema: {} } });
    }) as typeof fetch;

    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        search({ queries: [`query ${index}`] }),
      ),
    );
    strictEqual(peak, 3);
    strictEqual(inFlight, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("photos, image documents, rich images, and static stickers are embedded multimodally via Cloudflare", async () => {
  const database = await initDatabase()();
  const originalFetch = globalThis.fetch;
  const cfPayloads: Array<Record<string, unknown>> = [];
  const points = new Map<
    string,
    { id: string; vector: unknown; payload: MessageMetadata }
  >();
  const filePaths = new Map<string, string>([
    ["photo-large", "photos/sunset.jpg"],
    ["photo-nocap", "photos/cat.jpg"],
    ["doc-png", "documents/diagram.png"],
    ["sticker-static", "stickers/wave.webp"],
    ["rich-photo", "photos/chart.jpg"],
    ["transient-photo", "photos/retry.jpg"],
  ]);
  const fileBytes = new Map<string, { bytes: number[]; contentType: string }>([
    ["photos/sunset.jpg", { bytes: [1, 2, 3], contentType: "image/jpeg" }],
    ["photos/cat.jpg", { bytes: [4, 5, 6], contentType: "image/jpeg" }],
    ["documents/diagram.png", { bytes: [7, 8, 9], contentType: "image/png" }],
    ["stickers/wave.webp", { bytes: [10, 11, 12], contentType: "image/webp" }],
    ["photos/chart.jpg", { bytes: [13, 14, 15], contentType: "image/jpeg" }],
  ]);
  const downloadedFileIds: string[] = [];

  const api = new Api("test");
  api.config.use((async (_prev, method, payload) => {
    if (method === "getFile") {
      const fileId = String((payload as { file_id: string }).file_id);
      downloadedFileIds.push(fileId);
      if (fileId === "too-big-doc") {
        return {
          ok: false,
          error_code: 400,
          description: "Bad Request: file is too big",
        };
      }
      const filePath = filePaths.get(fileId);
      if (!filePath) {
        return { ok: false, error_code: 404, description: "Not found" };
      }
      return {
        ok: true,
        result: {
          file_id: fileId,
          file_unique_id: fileId,
          file_path: filePath,
        },
      };
    }
    if (method === "sendRichMessage") {
      return {
        ok: true,
        result: {
          message_id: 106,
          date: 6,
          chat: { id: -50, type: "supergroup", title: "Media" },
          from: { id: 42, is_bot: true, first_name: "Laylo" },
          rich_message: {
            blocks: [
              { type: "paragraph", text: "Generated chart" },
              {
                type: "photo",
                photo: [{ file_id: "rich-photo", width: 800, height: 600 }],
              },
            ],
          },
        },
      };
    }
    throw new Error(`Unexpected Telegram call: ${method}`);
  }) as Transformer);
  api.config.use(createMessageIndexTransformer(database, api));

  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (
      url.startsWith(`https://api.telegram.org/file/bot${TEST_ENV.BOT_TOKEN}/`)
    ) {
      const path = url.slice(
        `https://api.telegram.org/file/bot${TEST_ENV.BOT_TOKEN}/`.length,
      );
      if (path === "photos/retry.jpg") {
        return new Response("Temporary outage", { status: 503 });
      }
      const entry = fileBytes.get(path);
      ok(entry, `Unexpected Telegram file download: ${path}`);
      return new Response(new Uint8Array(entry.bytes), {
        headers: { "content-type": entry.contentType },
      });
    }
    if (url === CF_EMBEDDING_URL) {
      cfPayloads.push(JSON.parse(String(init?.body)));
      return createCloudflareEmbeddingResponse([TEST_VECTOR]);
    }
    ok(url.startsWith(TEST_ENV.QDRANT_URL), `Unexpected request: ${url}`);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.endsWith("/points?wait=true")) {
      for (const point of body.points) points.set(point.id, point);
    }
    return Response.json({ result: { payload_schema: {} } });
  }) as typeof fetch;

  const chat = { id: -50, type: "supergroup" as const, title: "Media" };
  const from = { id: 7, is_bot: false, first_name: "Alice" };

  try {
    // 1. Photo with caption -> strips tg:// placeholder, embeds text + largest photo.
    await rememberTelegramMessage(
      database,
      {
        message_id: 101,
        date: 1,
        chat,
        from,
        caption: "Sunset view",
        photo: [
          { file_id: "photo-small", width: 90, height: 90 },
          { file_id: "photo-large", width: 1280, height: 720 },
        ],
      },
      false,
      api,
    );
    await waitForMessageIndexes(database, chat.id);
    deepStrictEqual(cfPayloads[0], {
      messages: [
        [
          {
            role: "user",
            content: [
              { type: "text", text: "Alice: Sunset view" },
              {
                type: "image_url",
                image_url: { url: "data:image/jpeg;base64,AQID" },
              },
            ],
          },
        ],
      ],
    });

    // 2. Photo without caption -> pure image embedding (no tg:// noise).
    await rememberTelegramMessage(
      database,
      {
        message_id: 102,
        date: 2,
        chat,
        from,
        photo: [{ file_id: "photo-nocap", width: 640, height: 480 }],
      },
      false,
      api,
    );
    await waitForMessageIndexes(database, chat.id);
    deepStrictEqual(cfPayloads[1], {
      messages: [
        [
          {
            role: "user",
            content: [
              {
                type: "image_url",
                image_url: { url: "data:image/jpeg;base64,BAUG" },
              },
            ],
          },
        ],
      ],
    });

    // 3. Image document (PNG).
    await rememberTelegramMessage(
      database,
      {
        message_id: 103,
        date: 3,
        chat,
        from,
        document: {
          file_id: "doc-png",
          file_name: "diagram.png",
          mime_type: "image/png",
        },
      },
      false,
      api,
    );
    await waitForMessageIndexes(database, chat.id);
    deepStrictEqual(cfPayloads[2], {
      messages: [
        [
          {
            role: "user",
            content: [
              {
                type: "image_url",
                image_url: { url: "data:image/png;base64,BwgJ" },
              },
            ],
          },
        ],
      ],
    });

    // 4. Static WebP sticker -> embedded multimodally alongside emoji marker.
    await rememberTelegramMessage(
      database,
      {
        message_id: 104,
        date: 4,
        chat,
        from,
        sticker: {
          file_id: "sticker-static",
          emoji: "👋",
          is_animated: false,
          is_video: false,
        },
      },
      false,
      api,
    );
    await waitForMessageIndexes(database, chat.id);
    deepStrictEqual(cfPayloads[3], {
      messages: [
        [
          {
            role: "user",
            content: [
              { type: "text", text: "Alice: [sticker 👋]" },
              {
                type: "image_url",
                image_url: { url: "data:image/webp;base64,CgsM" },
              },
            ],
          },
        ],
      ],
    });

    // 5. Animated sticker -> not downloaded as image; text-only embedding.
    await rememberTelegramMessage(
      database,
      {
        message_id: 105,
        date: 5,
        chat,
        from,
        sticker: {
          file_id: "sticker-animated",
          emoji: "🎉",
          is_animated: true,
          is_video: false,
        },
      },
      false,
      api,
    );
    await waitForMessageIndexes(database, chat.id);
    ok(!downloadedFileIds.includes("sticker-animated"));
    deepStrictEqual(cfPayloads[4], {
      input: ["title: none | text: Alice: [sticker 🎉]"],
    });

    // 6. Bot-sent rich message with photo via createMessageIndexTransformer.
    await api.sendRichMessage(chat.id, { markdown: "Generated chart" });
    await waitForMessageIndexes(database, chat.id);
    deepStrictEqual(cfPayloads[5], {
      messages: [
        [
          {
            role: "user",
            content: [
              { type: "text", text: "Laylo: Generated chart" },
              {
                type: "image_url",
                image_url: { url: "data:image/jpeg;base64,DQ4P" },
              },
            ],
          },
        ],
      ],
    });

    // 7. Permanent Telegram 400 (file too big) falls back to text embedding and clears retry.
    const permanent = await rememberTelegramMessage(
      database,
      {
        message_id: 107,
        date: 7,
        chat,
        from,
        caption: "Huge render",
        document: {
          file_id: "too-big-doc",
          file_name: "huge.png",
          mime_type: "image/png",
        },
      },
      false,
      api,
    );
    strictEqual(await permanent?.indexed, true);
    ok(
      typeof cfPayloads[6]?.input === "object" &&
        Array.isArray(cfPayloads[6].input) &&
        String(cfPayloads[6].input[0]).includes("Huge render"),
    );

    // 8. Transient Telegram 503 download error writes text-only point and queues retry.
    const transient = await rememberTelegramMessage(
      database,
      {
        message_id: 108,
        date: 8,
        chat,
        from,
        photo: [{ file_id: "transient-photo", width: 400, height: 300 }],
      },
      false,
      api,
    );
    strictEqual(await transient?.indexed, false);
    const pendingRow = await database
      .selectFrom("message_journal")
      .select("next_attempt_at")
      .where("chat_id", "=", chat.id)
      .where("message_id", "=", 108)
      .executeTakeFirst();
    ok(typeof pendingRow?.next_attempt_at === "number");
  } finally {
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});

test("slash commands are indexed and reindexed without triggering automatic responses", async () => {
  const database = await initDatabase()();
  const originalFetch = globalThis.fetch;
  const indexed: MessageMetadata[] = [];
  const triggered: number[] = [];
  const embedded: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url === CF_EMBEDDING_URL) {
      embedded.push(...body.input);
      return createCloudflareEmbeddingResponse();
    }
    ok(url.startsWith(TEST_ENV.QDRANT_URL), `Unexpected request: ${url}`);
    if (url.endsWith("/points?wait=true")) {
      indexed.push(body.points[0].payload);
    }
    return Response.json({ result: { payload_schema: {} } });
  }) as typeof fetch;
  setIndexedTextMessageHandler(async (_ctx, message) => {
    triggered.push(message.message_id);
  });

  try {
    const cases: Array<{
      text?: string;
      caption?: string;
      entities?: MessageEntity[];
      caption_entities?: MessageEntity[];
      via_bot?: {
        id: number;
        is_bot: true;
        first_name: string;
        username: string;
      };
      voice?: { file_id: string; file_unique_id: string; duration: number };
      edited?: boolean;
      expectedText?: string;
    }> = [
      { text: "/unknown laylo" },
      {
        text: "/settings@test_bot",
        entities: [{ type: "bot_command", offset: 0, length: 18 }],
      },
      { text: "  /unknown @test_bot" },
      {
        caption: "/unknown laylo",
        caption_entities: [{ type: "bot_command", offset: 0, length: 8 }],
      },
      { text: "/edited laylo", edited: true },
      { text: "Ordinary conversation" },
      {
        text: "laylo art /rating:Raw /order:score",
        expectedText: "laylo art (use danbooru)",
      },
      {
        caption: "pigeon art /order:rank",
        expectedText: "pigeon art (use danbooru)",
      },
      {
        text: "edited art /rating:g",
        edited: true,
        expectedText: "edited art (use danbooru)",
      },
      {
        via_bot: {
          id: 33,
          is_bot: true,
          first_name: "Inline bot",
          username: "inline_bot",
        },
        text: "A sent inline result",
      },
      {
        voice: { file_id: "voice-file", file_unique_id: "voice", duration: 12 },
        expectedText: "[voice]",
      },
    ];
    let nextCalls = 0;
    for (const [index, entry] of cases.entries()) {
      const message = {
        message_id: index + 1,
        date: 1,
        edit_date: 1,
        from: { id: 1, is_bot: false, first_name: "User" },
        chat: { id: -1, type: "supergroup", title: "Test" } as const,
        ...entry,
      };
      const ctx = new GrammyContext(
        {
          update_id: index + 1,
          ...(entry.edited ? { edited_message: message } : { message }),
        },
        new Api("test"),
        {} as Context["me"],
      ) as Context;
      ctx.database = database;
      await messagesComposer.middleware()(ctx, async () => {
        // A downstream command handler may consume the update.
        nextCalls++;
      });
      await waitForMessageIndexes(database, ctx.chat?.id ?? 0);
      strictEqual(indexed.length, index + 1);
      const expected = entry.expectedText ?? entry.text ?? entry.caption;
      strictEqual(indexed[index].text, expected);
      strictEqual(embedded[index], `title: none | text: User: ${expected}`);
    }
    strictEqual(nextCalls, cases.length);
    strictEqual(embedded.length, cases.length);
    deepStrictEqual(triggered, [6, 7, 8]);
    deepStrictEqual(indexed.at(-1)?.media, [
      {
        type: "voice",
        file_id: "voice-file",
        file_unique_id: "voice",
        duration: 12,
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    setIndexedTextMessageHandler(async () => {});
    await database.destroy();
  }
});

test("indexing preserves ordinary group reply parents and scopes only real topics", async () => {
  const database = await initDatabase()();
  const originalFetch = globalThis.fetch;
  const indexed: MessageMetadata[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url === CF_EMBEDDING_URL) {
      return createCloudflareEmbeddingResponse();
    }
    ok(url.startsWith(TEST_ENV.QDRANT_URL), `Unexpected request: ${url}`);
    if (url.endsWith("/points?wait=true")) indexed.push(body.points[0].payload);
    return Response.json({ result: { payload_schema: {} } });
  }) as typeof fetch;
  setIndexedTextMessageHandler(async () => {});
  try {
    const cases = [
      { private: false, topic: 7, replyId: 7, expectedReply: 7, edited: false },
      { private: false, topic: 7, replyId: 8, expectedReply: 8, edited: true },
      {
        private: false,
        replyTopic: 7,
        replyId: 7,
        expectedReply: 7,
        edited: false,
      },
      {
        private: false,
        forum: true,
        topic: 7,
        replyId: 7,
        expectedTopic: 7,
        edited: false,
      },
      {
        private: false,
        forum: true,
        topic: 7,
        replyId: 8,
        expectedTopic: 7,
        expectedReply: 8,
        edited: true,
      },
      {
        private: false,
        replyForum: true,
        replyTopic: 7,
        replyId: 8,
        expectedTopic: 7,
        expectedReply: 8,
        edited: false,
      },
      { private: true, topic: 7, replyId: 7, expectedTopic: 7, edited: false },
      {
        private: true,
        topic: 7,
        replyId: 8,
        expectedTopic: 7,
        expectedReply: 8,
        edited: false,
      },
    ];
    for (const [index, test] of cases.entries()) {
      const chat = test.private
        ? ({ id: 1, type: "private", first_name: "User" } as const)
        : ({ id: -1, type: "supergroup", title: "Test" } as const);
      const message = {
        message_id: index + 20,
        date: 1,
        edit_date: 1,
        chat,
        from: { id: 1, is_bot: false, first_name: "User" },
        text: "Discussion",
        message_thread_id: test.topic,
        is_topic_message: test.forum,
        reply_to_message: {
          message_id: test.replyId,
          message_thread_id: test.replyTopic,
          is_topic_message: test.replyForum,
          date: 0,
          chat,
          text: "Parent",
          reply_to_message: undefined,
        },
      };
      const ctx = new GrammyContext(
        {
          update_id: index + 1,
          ...(test.edited ? { edited_message: message } : { message }),
        },
        new Api("test"),
        {} as Context["me"],
      ) as Context;
      ctx.database = database;
      await messagesComposer.middleware()(ctx, async () => {});
      await waitForMessageIndexes(database, ctx.chat?.id ?? 0);
      strictEqual(indexed.length, index + 1);
      strictEqual(indexed[index].reply_to_message_id, test.expectedReply);
      strictEqual(indexed[index].thread_id, test.expectedTopic);
    }
  } finally {
    globalThis.fetch = originalFetch;
    setIndexedTextMessageHandler(async () => {});
    await database.destroy();
  }
});

function createMessage(
  messageId: number,
  overrides: Partial<MessageMetadata> = {},
): MessageMetadata {
  return {
    text: `message ${messageId}`,
    date: new Date(messageId * 1_000).toISOString(),
    date_timestamp: messageId,
    sender_name: "Sender",
    sender_id: 1,
    chat_id: 10,
    message_id: messageId,
    ...overrides,
  };
}

function createAnchor(
  messageId: number,
  score: number,
  overrides: Partial<MessageSearchResult> = {},
): MessageSearchResult {
  return {
    ...createMessage(messageId),
    id: `point-${messageId}`,
    score,
    queries: ["deployment"],
    matched_by: ["semantic"],
    ...overrides,
  };
}

test("rank fusion rewards messages found by multiple retrieval paths", () => {
  const first = createMessage(1);
  const second = createMessage(2);
  const third = createMessage(3);
  const results = fuseRankedMessageLists(
    [
      {
        query: "deployment",
        matchType: "semantic",
        points: [
          { id: "one", score: 0.9, payload: first },
          { id: "two", score: 0.8, payload: second },
        ],
      },
      {
        query: "deployment",
        matchType: "lexical",
        points: [
          { id: "two", payload: second },
          { id: "three", payload: third },
        ],
      },
      {
        query: "deploy-123",
        matchType: "phrase",
        weight: 2,
        points: [{ id: "three", payload: third }],
      },
    ],
    3,
  );

  deepStrictEqual(
    results.map((result) => result.message_id),
    [3, 2, 1],
  );
  deepStrictEqual(results[0].matched_by, ["lexical", "phrase"]);
  deepStrictEqual(results[0].queries, ["deployment", "deploy-123"]);
  deepStrictEqual(results[1].matched_by, ["semantic", "lexical"]);
});

test("exact phrase validation behaves like case-insensitive grep", () => {
  strictEqual(
    containsExactPhrase(
      "Track https://example.com/DEPLOY-123 now",
      "deploy-123",
    ),
    true,
  );
  strictEqual(
    containsExactPhrase("Let us deploy the service", "DEPLOY-123"),
    false,
  );
});

test("remembered Telegram photos render as reusable Markdown", async () => {
  const database = await initDatabase()();

  try {
    const content = await formatRememberedMessageContent(database, {
      message_id: 1,
      date: 1,
      caption: "Architecture sketch",
      photo: [
        { file_id: "small-photo", width: 90, height: 90 },
        { file_id: "large-photo", width: 1200, height: 800 },
      ],
    });

    ok(
      /^!\[\]\(tg:\/\/photo\?id=image_[a-f0-9]{32}\)\nArchitecture sketch$/.test(
        content ?? "",
      ),
    );
    strictEqual(
      (await database.selectFrom("images").select("file_id").executeTakeFirst())
        ?.file_id,
      "large-photo",
    );
  } finally {
    await database.destroy();
  }
});

test("remembered image documents render as reusable document Markdown", async () => {
  const database = await initDatabase()();

  try {
    const content = await formatRememberedMessageContent(database, {
      message_id: 2,
      media_group_id: "album-42",
      date: 2,
      document: {
        file_id: "image-document",
        file_name: "diagram.png",
        mime_type: "image/png",
      },
    });

    ok(/^!\[\]\(tg:\/\/document\?id=image_[a-f0-9]{32}\)$/.test(content ?? ""));
    deepStrictEqual(
      await database
        .selectFrom("images")
        .select(["file_id", "media_type"])
        .executeTakeFirst(),
      { file_id: "image-document", media_type: "document" },
    );
  } finally {
    await database.destroy();
  }
});

test("Telegram sends and edits appear in history and search, including rich images during an embedding outage", async () => {
  const { executeReadLastMessages, executeSearchChat } = await import(
    "./llm-tools/chat.ts"
  );
  const database = await initDatabase()();
  const originalFetch = globalThis.fetch;
  const chat = {
    id: -1000000000001,
    type: "supergroup",
    title: "Test",
    is_forum: true,
  };
  const bot = { id: 42, is_bot: true, first_name: "Laylo" };
  const user = { id: 7, is_bot: false, first_name: "User" };
  const points = new Map<
    string,
    { id: string; vector: unknown; payload: MessageMetadata }
  >();
  const parent = { message_id: 7, date: 1, chat, from: user, text: "Prompt" };
  const sent = {
    message_id: 21,
    date: 2,
    chat,
    from: bot,
    reply_to_message: parent,
    rich_message: {
      blocks: [
        { type: "paragraph", text: "Cheese diagram" },
        {
          type: "photo",
          photo: [{ file_id: "returned-photo", width: 100, height: 100 }],
        },
      ],
    },
  };
  let embeddingsAvailable = false;
  let qdrantReadsAvailable = true;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url === CF_EMBEDDING_URL) {
      return embeddingsAvailable
        ? createCloudflareEmbeddingResponse()
        : Response.json(
            {
              success: false,
              errors: [{ code: 400, message: "No embeddings today" }],
            },
            { status: 400 },
          );
    }
    ok(url.startsWith(TEST_ENV.QDRANT_URL));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.endsWith("/points?wait=true")) {
      for (const point of body.points) points.set(point.id, point);
    }
    if (url.endsWith("/points/delete?wait=true")) {
      for (const id of body.points) points.delete(id);
    }
    if (url.endsWith("/points/scroll")) {
      if (!qdrantReadsAvailable)
        return new Response("Offline", { status: 503 });
      const result = [...points.values()].filter(({ payload }) =>
        body.filter.must.every(
          (condition: {
            key: keyof MessageMetadata;
            match?: { value?: unknown; text?: string; any?: number[] };
            range?: { lte?: number; gt?: number };
          }) => {
            const value = payload[condition.key];
            if (condition.match?.any)
              return condition.match.any.includes(Number(value));
            if (condition.match?.text)
              return String(value).includes(condition.match.text);
            if (condition.range?.lte !== undefined)
              return Number(value) <= condition.range.lte;
            if (condition.range?.gt !== undefined)
              return Number(value) > condition.range.gt;
            return condition.match?.value === value;
          },
        ),
      );
      return Response.json({ result: { points: result } });
    }
    return Response.json({ result: { payload_schema: {} } });
  }) as typeof fetch;
  const api = new Api("test");
  api.config.use((async (_prev, method, payload) => {
    if (method === "sendRichMessage") return { ok: true, result: sent };
    if (method === "editMessageText") {
      return {
        ok: true,
        result: {
          ...sent,
          edit_date: 3,
          message_thread_id: 4,
          is_topic_message: true,
          rich_message: undefined,
          text: "Edited answer",
        },
      };
    }
    if (method === "sendMessage") {
      if (payload && "ephemeral_message_parameters" in payload) {
        return {
          ok: true,
          result: { ...sent, message_id: 22, text: "Private" },
        };
      }
      return { ok: false, error_code: 403, description: "Not sent" };
    }
    strictEqual(method, "deleteMessage");
    return { ok: true, result: true };
  }) as Transformer);
  api.config.use(createMessageIndexTransformer(database));

  const context = {
    chatId: chat.id,
    threadId: 4,
    messageId: 23,
    replyMessageId: 7,
  };
  const history = async () =>
    JSON.parse(
      String(
        await executeReadLastMessages(
          { count: 10, target: "topic_thread" },
          context,
          { database },
        ),
      ),
    );
  try {
    await api.sendRichMessage(
      chat.id,
      { markdown: "Cheese diagram" },
      { message_thread_id: 4 },
    );
    await waitForMessageIndexes(database, chat.id);
    const point = [...points.values()][0];
    ok(point);
    deepStrictEqual(point.vector, {});
    strictEqual(point.payload.thread_id, 4);
    strictEqual(point.payload.reply_to_message_id, 7);
    strictEqual(point.payload.media?.[0]?.file_id, "returned-photo");
    const [reply] = await history();
    strictEqual(reply.sender_id, bot.id);
    ok(reply.text.includes("Cheese diagram"));
    ok(reply.text.includes("tg://photo?id=image_"));
    deepStrictEqual(reply.media, [
      {
        type: "photo",
        width: 100,
        height: 100,
        reference: reply.text.match(/!\[\]\(tg:\/\/photo\?id=[^)]+\)/)?.[0],
      },
    ]);
    const windows = JSON.parse(
      String(
        await executeSearchChat(
          { queries: ["Cheese diagram"], target: "topic_thread" },
          context,
          { database },
        ),
      ),
    );
    deepStrictEqual(windows[0]?.anchor_ids, [21]);
    strictEqual(windows[0]?.messages[0]?.text, reply.text);

    qdrantReadsAvailable = false;
    deepStrictEqual(await history(), [reply]);
    qdrantReadsAvailable = true;
    embeddingsAvailable = true;
    await api.editMessageText(chat.id, 21, "Edited answer");
    strictEqual((await history())[0]?.text, "Edited answer");
    await waitForMessageIndexes(database, chat.id);
    deepStrictEqual([...points.values()][0]?.vector, [1, 0]);

    await api.sendMessage(chat.id, "Private", {
      ephemeral_message_parameters: { receiver_user_id: user.id },
    });
    await rejects(api.sendMessage(chat.id, "Failed"));
    await api.deleteMessage(chat.id, 21);
    deepStrictEqual(await history(), []);
    await waitForMessageIndexes(database, chat.id);
    strictEqual(points.size, 0);
    const journal = await database
      .selectFrom("message_journal")
      .selectAll()
      .execute();
    deepStrictEqual(
      journal.map(({ message_id, payload }) => [message_id, payload]),
      [[21, null]],
    );
  } finally {
    await waitForMessageIndexes(database, chat.id);
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});

test("message context output marks the requested target", () => {
  const output = JSON.parse(
    formatMessageContextJson(
      10,
      2,
      [8, 9, 10, 11, 12].map((id) => createMessage(id)),
    ),
  );

  strictEqual(output.message_id, 10);
  strictEqual(output.radius, 2);
  strictEqual(output.target_found, true);
  deepStrictEqual(
    output.messages.map((message: { id: number; is_target: boolean }) => [
      message.id,
      message.is_target,
    ]),
    [
      [8, false],
      [9, false],
      [10, true],
      [11, false],
      [12, false],
    ],
  );
});

test("message context exposes Telegram album ids", () => {
  const output = JSON.parse(
    formatMessageContextJson(10, 1, [
      createMessage(10, { media_group_id: "album-42" }),
    ]),
  );

  strictEqual(output.messages[0].media_group_id, "album-42");
});

test("overlapping context windows merge and retain a distant reply parent", () => {
  const parent = createMessage(2);
  const firstAnchor = createAnchor(10, 0.04, {
    reply_to_message_id: parent.message_id,
    matched_by: ["semantic", "lexical"],
  });
  const secondAnchor = createAnchor(12, 0.03);
  const messages = new Map<number, MessageMetadata[]>([
    [10, [8, 9, 10, 11, 12].map((id) => createMessage(id))],
    [12, [10, 11, 12, 13, 14].map((id) => createMessage(id))],
  ]);

  const windows = assembleMessageSearchWindows(
    [firstAnchor, secondAnchor],
    messages,
    [parent],
  );

  strictEqual(windows.length, 1);
  deepStrictEqual(windows[0].anchor_ids, [10, 12]);
  deepStrictEqual(
    windows[0].messages.map((message) => message.message_id),
    [2, 8, 9, 10, 11, 12, 13, 14],
  );
  strictEqual(
    windows[0].messages.find((message) => message.message_id === 2)
      ?.is_reply_context,
    true,
  );
  ok(
    windows[0].messages
      .filter((message) => message.is_anchor)
      .every((message) => [10, 12].includes(message.message_id)),
  );
});

test("a shared reply parent does not merge unrelated local windows", () => {
  const parent = createMessage(2);
  const anchors = [
    createAnchor(10, 0.04, { reply_to_message_id: 2 }),
    createAnchor(20, 0.03, { reply_to_message_id: 2 }),
  ];
  const messages = new Map<number, MessageMetadata[]>([
    [10, [9, 10, 11].map((id) => createMessage(id))],
    [20, [19, 20, 21].map((id) => createMessage(id))],
  ]);

  const windows = assembleMessageSearchWindows(anchors, messages, [parent]);

  strictEqual(windows.length, 2);
  ok(windows.every((window) => window.messages[0].message_id === 2));
});

test("forum General topic history excludes other topics unless the whole chat is requested", async () => {
  const { getMessageTopicScope } = await import("./telegram.ts");
  const {
    executeGetMessageContext,
    executeReadLastMessages,
    executeSearchChat,
  } = await import("./llm-tools/chat.ts");
  const forum = { type: "supergroup", is_forum: true };
  strictEqual(getMessageTopicScope({ chat: forum }, undefined), null);
  strictEqual(
    getMessageTopicScope(
      { chat: forum, message_thread_id: 70, is_topic_message: true },
      undefined,
    ),
    70,
  );
  strictEqual(
    getMessageTopicScope({ chat: { type: "supergroup" } }, undefined),
    undefined,
  );
  // Ordinary reply chains in General are not topics.
  strictEqual(
    getMessageTopicScope({ chat: forum, message_thread_id: 5 }, undefined),
    null,
  );

  const originalFetch = globalThis.fetch;
  let filters: Array<{ must: unknown[] }> = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url === CF_EMBEDDING_URL) return createCloudflareEmbeddingResponse();
    ok(url.startsWith(TEST_ENV.QDRANT_URL), `Unexpected request: ${url}`);
    if (body?.filter) filters.push(body.filter);
    if (url.endsWith("/points/search"))
      return Response.json({
        result: [
          {
            id: "general",
            score: 1,
            payload: {
              text: "General plans",
              date: new Date(0).toISOString(),
              date_timestamp: 0,
              sender_name: "User",
              sender_id: 1,
              chat_id: -1,
              message_id: 5,
              reply_to_message_id: 4,
            },
          },
        ],
      });
    if (url.endsWith("/points/scroll"))
      return Response.json({ result: { points: [] } });
    return Response.json({ result: { payload_schema: {} } });
  }) as typeof fetch;
  const context = { chatId: -1, messageId: 10, generalTopic: true };
  const general = { is_empty: { key: "thread_id" } };
  const threadFilters = () =>
    filters.map((filter) =>
      filter.must.filter((part) =>
        JSON.stringify(part).includes('"thread_id"'),
      ),
    );
  try {
    for (const run of [
      () =>
        executeReadLastMessages({ count: 5, target: "topic_thread" }, context),
      () =>
        executeSearchChat(
          { queries: ["plans"], target: "topic_thread" },
          context,
        ),
      () => executeGetMessageContext({ message_id: 5, radius: 2 }, context),
    ]) {
      filters = [];
      await run();
      ok(filters.length > 0);
      for (const scope of threadFilters()) deepStrictEqual(scope, [general]);
    }
    for (const run of [
      () => executeReadLastMessages({ count: 5, target: "group" }, context),
      () => executeSearchChat({ queries: ["plans"], target: "group" }, context),
    ]) {
      filters = [];
      await run();
      ok(filters.length > 0);
      for (const scope of threadFilters()) deepStrictEqual(scope, []);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("formatSearchWindowsJson stays under the tool byte budget and retains all anchors", async () => {
  const { formatSearchWindowsJson } = await import("./llm-tools/chat.ts");
  const { limitToolOutput } = await import("./llm-budget.ts");
  const giantNeighbor = "Длинный соседний пост ".repeat(200);
  const windows = Array.from({ length: 16 }, (_, index) => {
    const id = 1000 + index * 10;
    const base = {
      chat_id: -1001,
      sender_id: 42,
      sender_name: "Artem (@ExposedCat)",
      date: "2026-12-04T10:00:00.000Z",
      date_timestamp: 1796378400 + index,
    };
    return {
      anchor_ids: [id],
      score: 0.1 - index * 0.002,
      queries: ["скриншот World of Tanks танк"],
      matched_by: ["semantic" as const],
      messages: [
        {
          ...base,
          message_id: id - 1,
          text: giantNeighbor,
          type: "text",
          is_anchor: false,
          is_reply_context: false,
        },
        {
          ...base,
          message_id: id,
          text: `![](tg://photo?id=image_${index}) скрин ${index}`,
          media: [
            {
              type: "photo",
              reference: `![](tg://photo?id=image_${index})`,
              width: 1280,
              height: 720,
              size: 90000,
            },
          ],
          is_anchor: true,
          is_reply_context: false,
        },
        {
          ...base,
          message_id: id + 1,
          text: giantNeighbor,
          type: "text",
          is_anchor: false,
          is_reply_context: false,
        },
      ],
    };
  });

  const output = formatSearchWindowsJson(windows);
  strictEqual(limitToolOutput(output), output);
  const parsed = JSON.parse(output) as Array<{
    anchor_ids: number[];
    messages: Array<{ id: number; text: string; media?: unknown }>;
  }>;
  strictEqual(parsed.length, 16);
  for (let i = 0; i < 16; i++) {
    deepStrictEqual(parsed[i].anchor_ids, [1000 + i * 10]);
    const anchor = parsed[i].messages.find((m) => m.id === 1000 + i * 10);
    ok(anchor?.text.includes(`tg://photo?id=image_${i}`));
    strictEqual(anchor?.media, undefined);
  }
});

test("extractArchiveMediaTypes ignores legacy bracket markers inside typed text messages", async () => {
  const { extractArchiveMediaTypes } = await import("./opensearch-messages.ts");
  const base = {
    chat_id: -1001,
    message_id: 1,
    sender_id: 1,
    sender_name: "Bot",
    date: "2026-12-04T10:00:00.000Z",
    date_timestamp: 1796378400,
  };
  deepStrictEqual(
    extractArchiveMediaTypes({
      ...base,
      type: "text",
      text: "Поиск вернул только [photo attachment] без доступа к картинке.",
    }),
    [],
  );
  deepStrictEqual(
    extractArchiveMediaTypes({
      ...base,
      text: "[photo attachment]\nстарое фото без type",
    }),
    ["image"],
  );
});

test("fuseRankedMessageLists demotes bot self-echoes and deduplicates bot image reposts", () => {
  const userOriginal = createMessage(100, {
    text: "![](tg://photo?id=image_wot1)\nлан нет",
  });
  const userCaptionless = createMessage(101, {
    text: "![](tg://photo?id=image_wot2)",
  });
  const botRepost = createMessage(200, {
    sent_by_agent: true,
    text: "![](tg://photo?id=image_wot1)\nНашла скрин из World of Tanks",
  });
  const botOtherImage = createMessage(201, {
    sent_by_agent: true,
    text: "![](tg://photo?id=image_other)\nЕщё один ответ про World of Tanks",
  });

  const fused = fuseRankedMessageLists(
    [
      {
        query: "World of Tanks",
        matchType: "semantic",
        weight: 1.5,
        points: [
          { id: "200", payload: botRepost },
          { id: "201", payload: botOtherImage },
          { id: "100", payload: userOriginal },
          { id: "101", payload: userCaptionless },
        ],
      },
    ],
    4,
    { demoteAgentMessages: true, deduplicateAgentImages: true },
  );

  deepStrictEqual(
    fused.map((m) => m.message_id),
    [100, 101, 201],
  );
});

test("messageHasCaptionText distinguishes captionless photos from captioned ones", async () => {
  const { messageHasCaptionText } = await import("./opensearch-messages.ts");
  const base = {
    chat_id: -1001,
    message_id: 1,
    sender_id: 1,
    sender_name: "Artem",
    date: "2026-12-04T10:00:00.000Z",
    date_timestamp: 1796378400,
  };
  strictEqual(
    messageHasCaptionText({
      ...base,
      text: "![](tg://photo?id=image_abc)",
    }),
    false,
  );
  strictEqual(
    messageHasCaptionText({
      ...base,
      text: 'Forwarded from "Artem (@ExposedCat)"\n![](tg://photo?id=image_abc)',
    }),
    false,
  );
  strictEqual(
    messageHasCaptionText({
      ...base,
      text: "![](tg://photo?id=image_abc)\nлан нет",
    }),
    true,
  );
});
