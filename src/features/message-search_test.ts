import { test } from "bun:test";
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert";
import { Api, Context as GrammyContext, type Transformer } from "grammy";
import type { MessageEntity } from "grammy/types";
import type { Context } from "../bot.ts";

const TEST_EMBEDDING = Buffer.from(new Float32Array([1, 0]).buffer).toString(
  "base64",
);
const TEST_ENV = {
  BOT_TOKEN: "test",
  ADMIN_ID: "1",
  SQLITE_PATH: ":memory:",
  MEDIA_CACHE_CHAT_ID: "-10042",
  LLM_BASE_URL: "https://llm.test/v1",
  LLM_API_KEY: "test",
  KEENABLE_API_KEY: "test",
  EMBEDDER_BASE_URL: "https://embedder.test/v1",
  EMBEDDER_API_KEY: "test",
  EMBEDDING_MODEL: "test-embedding",
  QDRANT_URL: "https://qdrant.test",
} as const;

for (const [name, value] of Object.entries(TEST_ENV)) {
  Bun.env[name] = value;
}

const [
  { assembleMessageSearchWindows },
  {
    containsExactPhrase,
    createMessageIndexTransformer,
    formatRememberedMessageContent,
    fuseRankedMessageLists,
    messagesComposer,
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

test("semantic search retries embeddings with the fallback key and the same model", async () => {
  const { APP_ENV } = await import("./env.ts");
  const { search } = await import("./messages.ts");
  const originalFetch = globalThis.fetch;
  const embedding = Buffer.from(new Float32Array([1, 0]).buffer).toString(
    "base64",
  );
  const previousFallback = {
    FALLBACK_EMBEDDER_API_KEY: APP_ENV.FALLBACK_EMBEDDER_API_KEY,
    FALLBACK_EMBEDDER_BASE_URL: APP_ENV.FALLBACK_EMBEDDER_BASE_URL,
  };
  try {
    for (const baseURL of [undefined, "https://fallback-embedder.test/v1"]) {
      Object.assign(APP_ENV, {
        FALLBACK_EMBEDDER_API_KEY: "embedder-fallback-key",
        FALLBACK_EMBEDDER_BASE_URL: baseURL,
      });
      const requests: { url: string; key: string | null; body: string }[] = [];
      const searchVectors: number[][] = [];
      globalThis.fetch = (async (input, init) => {
        const url = String(input);
        if (url.endsWith("/embeddings")) {
          requests.push({
            url,
            key: new Headers(init?.headers).get("authorization"),
            body: String(init?.body),
          });
          if (requests.length === 1) {
            throw Object.assign(new TypeError("Connection reset"), {
              code: "ECONNRESET",
            });
          }
          return Response.json({ data: [{ index: 0, embedding }] });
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

      await search({ queries: ["test query"] });
      strictEqual(requests.length, 2);
      strictEqual(requests[0].url, `${TEST_ENV.EMBEDDER_BASE_URL}/embeddings`);
      strictEqual(requests[0].key, `Bearer ${TEST_ENV.EMBEDDER_API_KEY}`);
      strictEqual(JSON.parse(requests[0].body).model, TEST_ENV.EMBEDDING_MODEL);
      deepStrictEqual(requests[1], {
        url: `${baseURL ?? TEST_ENV.EMBEDDER_BASE_URL}/embeddings`,
        key: "Bearer embedder-fallback-key",
        body: requests[0].body,
      });
      deepStrictEqual(searchVectors, [[1, 0]]);
    }
  } finally {
    globalThis.fetch = originalFetch;
    Object.assign(APP_ENV, previousFallback);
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
    if (url === `${TEST_ENV.EMBEDDER_BASE_URL}/embeddings`) {
      embedded.push(...body.input);
      return Response.json({ data: [{ index: 0, embedding: TEST_EMBEDDING }] });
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
      strictEqual(embedded[index], `User: ${expected}`);
    }
    strictEqual(nextCalls, cases.length);
    strictEqual(embedded.length, cases.length);
    deepStrictEqual(triggered, [6, 7, 8]);
    deepStrictEqual(indexed.at(-1)?.media, [
      { type: "voice", file_id: "voice-file", duration: 12 },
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
    if (url === `${TEST_ENV.EMBEDDER_BASE_URL}/embeddings`) {
      return Response.json({ data: [{ index: 0, embedding: TEST_EMBEDDING }] });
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
    if (url.endsWith("/embeddings")) {
      return embeddingsAvailable
        ? Response.json({
            data: [{ index: 0, embedding: TEST_EMBEDDING }],
          })
        : Response.json(
            { error: { message: "No embeddings today" } },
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
    deepStrictEqual(reply.media, [{ type: "photo" }]);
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
    if (url === `${TEST_ENV.EMBEDDER_BASE_URL}/embeddings`)
      return Response.json({ data: [{ index: 0, embedding: TEST_EMBEDDING }] });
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
