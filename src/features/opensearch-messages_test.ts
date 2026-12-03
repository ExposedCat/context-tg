import { test } from "bun:test";
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Api, type Transformer } from "grammy";

const testUrl = Bun.env.OPENSEARCH_TEST_URL;

test.skipIf(!testUrl)(
  "verified import keeps chat-scoped history and search available after cutover",
  async () => {
    if (!testUrl) throw new Error("OPENSEARCH_TEST_URL is required.");
    const temp = await mkdtemp(join(tmpdir(), "context-message-archive-"));
    const chatId = -1001234567890;
    const author = { id: 33, first_name: "Andrew", is_bot: false };
    const bot = { id: 40, first_name: "Laylo", is_bot: true };
    const chat = { id: chatId, type: "supergroup", title: "Test" };
    const vector = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
    const legacy = (
      messageId: number,
      text: string,
      chat = chatId,
      thread = 4,
    ) => ({
      message_id: messageId,
      chat_id: chat,
      thread_id: thread,
      date: "2024-02-27T00:00:00.000Z",
      date_timestamp: 1708992000,
      sender_name: "Andrew",
      sender_id: author.id,
      text,
    });
    const points = [
      {
        id: "original",
        payload: { ...legacy(11, "лейло *?"), additional: { original: true } },
        vector,
      },
      { id: "original-edit", payload: legacy(12, "Unedited лейло"), vector },
      { id: "original-delete", payload: legacy(13, "Deleted лейло"), vector },
      { id: "other-chat", payload: legacy(11, "лейло", -42), vector },
      { id: "other-topic", payload: legacy(14, "лейло", chatId, 5), vector },
      { id: "guest-command", payload: legacy(0, "/usage@bot"), vector },
      ...Array.from({ length: 510 }, (_, offset) => ({
        id: `legacy-${offset}`,
        payload: legacy(100 + offset, "Indexed legacy message"),
      })),
      // A later page holds a newer point for message 101.
      { id: "newer-101", payload: legacy(101, "Newer legacy copy") },
    ];
    let sourceRequests = 0;
    const qdrant = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        sourceRequests += 1;
        const path = new URL(request.url).pathname;
        if (path.endsWith("/count"))
          return Response.json({ result: { count: points.length } });
        if (!path.endsWith("/scroll"))
          return new Response(null, { status: 501 });
        const { offset } = (await request.json()) as { offset?: number };
        const start = offset ?? 0;
        const end = start + 200;
        return Response.json({
          result: {
            points: points.slice(start, end),
            next_page_offset: end < points.length ? end : null,
          },
        });
      },
    });
    const index = `context-archive-test-${crypto.randomUUID()}`;
    Bun.env.SQLITE_PATH = join(temp, "source.sqlite");
    Bun.env.QDRANT_URL = qdrant.url.origin;
    Bun.env.OPENSEARCH_URL = testUrl;
    Bun.env.OPENSEARCH_MESSAGES_INDEX = index;
    const { initDatabase } = await import("./database.ts");
    const {
      getRememberedMessage,
      getPendingMessageIndex,
      saveMessageForIndexing,
    } = await import("./message-journal.ts");
    const {
      createMessageIndexTransformer,
      getCloudflareEmbeddingUrl,
      rememberTelegramMessage,
      search,
    } = await import("./messages.ts");
    const {
      archivePath,
      archiveRequest,
      attachMessageVector,
      embedImportedMessages,
      requireVerifiedMessageArchive,
    } = await import("./opensearch-messages.ts");
    const { executeGetMessageContext } = await import("./llm-tools/chat.ts");
    const { readMessagesByIds } = await import("./last-messages.ts");
    const { migrateMessageArchive } = await import(
      "../scripts/migrate-message-archive.ts"
    );
    const db = await initDatabase()();
    const actualFetch = globalThis.fetch;
    try {
      await rejects(requireVerifiedMessageArchive());
      await saveMessageForIndexing(
        db,
        chatId,
        12,
        legacy(12, "Edited"),
        1,
        false,
      );
      await saveMessageForIndexing(db, chatId, 13, null, 0, false);
      await saveMessageForIndexing(
        db,
        chatId,
        15,
        legacy(15, "SQLite only лейло"),
        0,
        false,
      );
      deepStrictEqual(await migrateMessageArchive(Bun.env.SQLITE_PATH, false), {
        qdrant: 517,
        sqlite: 3,
        messages: 516,
      });
      await requireVerifiedMessageArchive();
      const copied = await archiveRequest<{ _source: { point: unknown } }>(
        archivePath("/_doc/source:qdrant:original"),
      );
      deepStrictEqual(copied._source.point, points[0]);
      const guest = await archiveRequest<{ _source: { point: unknown } }>(
        archivePath("/_doc/source:qdrant:guest-command"),
      );
      deepStrictEqual(guest._source.point, points[5]);
      deepStrictEqual(
        await readMessagesByIds([0], { database: db, chatId }),
        [],
      );
      deepStrictEqual(
        (await readMessagesByIds([101], { database: db, chatId })).map(
          ({ text }) => text,
        ),
        ["Newer legacy copy"],
      );

      // Points without a compatible vector are re-embedded in batches.
      const batchSizes: number[] = [];
      const embedBatch = async (messages: { message_id: number }[]) => {
        batchSizes.push(messages.length);
        return messages.map(({ message_id }) =>
          message_id === 100 ? undefined : vector,
        );
      };
      deepStrictEqual(await embedImportedMessages(400, embedBatch, 60_000), {
        due: 400,
        embedded: 399,
      });
      deepStrictEqual(await embedImportedMessages(400, embedBatch, 60_000), {
        due: 110,
        embedded: 110,
      });
      deepStrictEqual(await embedImportedMessages(400, embedBatch, 60_000), {
        due: 0,
        embedded: 0,
      });
      deepStrictEqual(batchSizes, [400, 110]);
      const retried = await archiveRequest<{
        _source: { vector?: number[]; embedding_due_at?: number };
      }>(archivePath(`/_doc/message:${chatId}:100`));
      strictEqual(retried._source.vector, undefined);
      ok((retried._source.embedding_due_at ?? 0) > Date.now());
      const embedded = await archiveRequest<{
        _source: { vector?: number[]; embedding_due_at?: number };
      }>(archivePath(`/_doc/message:${chatId}:101`));
      deepStrictEqual(embedded._source.vector, vector);
      strictEqual(embedded._source.embedding_due_at, undefined);
      const requestsAtCutover = sourceRequests;
      qdrant.stop();
      await rejects(
        search({ queries: [], exactPhrases: ["лейло"] }),
        /Telegram chat ID/,
      );
      const context = { chatId, threadId: 4, messageId: 20 };
      const topic = { database: db, chatId, threadId: 4 };
      const exact = (phrase: string, threadId?: number) =>
        search({ queries: [], exactPhrases: [phrase], chatId, threadId });
      deepStrictEqual(
        (await exact("ЛЕЙЛО", 4))
          .map(({ message_id }) => message_id)
          .sort((a, b) => a - b),
        [11, 15],
      );
      deepStrictEqual(
        (await exact("*?", 4)).map(({ message_id }) => message_id),
        [11],
      );
      deepStrictEqual(
        (await exact("лейло"))
          .map(({ message_id }) => message_id)
          .sort((a, b) => a - b),
        [11, 14, 15],
      );
      const retained = await readMessagesByIds([11, 12, 13, 14, 609], topic);
      deepStrictEqual(
        retained.map(({ message_id, text }) => [message_id, text]),
        [
          [11, "лейло *?"],
          [12, "Edited"],
          [609, "Indexed legacy message"],
        ],
      );
      strictEqual(await getRememberedMessage(db, chatId, 13), undefined);
      const stale = await getPendingMessageIndex(db, chatId, 12);
      ok(stale);

      // Keep the worker offline while writes and exact history are exercised.
      let embeddingAvailable = false;
      let archiveAvailable = true;
      globalThis.fetch = Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          if (!archiveAvailable && String(input).startsWith(testUrl))
            return Response.json(
              { error: { type: "unavailable" } },
              { status: 503 },
            );
          if (String(input) !== getCloudflareEmbeddingUrl())
            return actualFetch(input, init);
          return embeddingAvailable
            ? Response.json({
                result: { data: [{ embedding: vector }] },
                success: true,
              })
            : new Response("offline", { status: 503 });
        },
        { preconnect: actualFetch.preconnect },
      ) as typeof fetch;
      const api = new Api("test");
      const sent = {
        chat,
        from: bot,
        message_id: 16,
        message_thread_id: 4,
        is_topic_message: true,
        date: 1708992001,
        text: "Laylo's own reply",
        reply_to_message: { message_id: 11 },
      };
      api.config.use((async (_, method) => ({
        ok: true,
        result: method === "deleteMessage" ? true : sent,
      })) as Transformer);
      api.config.use(createMessageIndexTransformer(db));
      await api.sendMessage(chatId, sent.text, { message_thread_id: 4 });
      const [own] = await readMessagesByIds([16], topic);
      strictEqual(own.sender_id, bot.id);
      strictEqual(own.reply_to_message_id, 11);
      strictEqual(own.sender_is_bot, true);
      strictEqual(own.sent_by_agent, true);
      const close = JSON.parse(
        String(
          await executeGetMessageContext(
            { message_id: 16, radius: 2 },
            context,
            { database: db },
          ),
        ),
      );
      strictEqual(close.target_found, true);

      const edited = await rememberTelegramMessage(db, {
        chat,
        from: author,
        message_id: 12,
        message_thread_id: 4,
        is_topic_message: true,
        date: 1708992000,
        edit_date: 1708992002,
        text: "Newest edit",
      });
      ok(edited);
      await attachMessageVector(stale, vector);
      strictEqual(
        (await readMessagesByIds([12], topic))[0].text,
        "Newest edit",
      );
      const current = await archiveRequest<{ _source: { vector?: number[] } }>(
        archivePath(`/_doc/message:${chatId}:12`),
      );
      strictEqual(current._source.vector, undefined);

      const voice = await rememberTelegramMessage(db, {
        chat,
        from: author,
        message_id: 17,
        message_thread_id: 4,
        is_topic_message: true,
        date: 1708992002,
        voice: {
          file_id: "download-id",
          file_unique_id: "stable-id",
          duration: 7,
        },
        forward_origin: {
          type: "channel",
          date: 1708991000,
          chat: { id: -10, title: "Channel" },
          message_id: 3,
        },
      });
      ok(voice);
      const [match] = await readMessagesByIds([17], topic);
      strictEqual(match.type, "voice");
      strictEqual(match.forward_origin?.type, "channel");
      strictEqual(match.forward_origin.message_id, 3);
      strictEqual(match.media?.[0].duration, 7);
      strictEqual(match.media?.[0].file_id, "download-id");
      await Promise.all([edited.indexed, voice.indexed]);
      embeddingAvailable = true;
      const semantic = await search({
        chatId,
        threadId: 4,
        queries: ["semantic"],
      });
      ok(
        semantic.some(
          (message) =>
            message.message_id === 11 &&
            message.matched_by.includes("semantic"),
        ),
      );

      await api.deleteMessage(chatId, 16);
      deepStrictEqual(await readMessagesByIds([16], topic), []);
      archiveAvailable = false;
      await rejects(exact("лейло", 4), /503/);
      await rejects(
        async () =>
          executeGetMessageContext({ message_id: 12, radius: 2 }, context, {
            database: db,
          }),
        /503/,
      );
      archiveAvailable = true;
      strictEqual(sourceRequests, requestsAtCutover);

      await rejects(
        migrateMessageArchive(Bun.env.SQLITE_PATH, false),
        /already verified/,
      );
    } finally {
      globalThis.fetch = actualFetch;
      qdrant.stop(true);
      await db.destroy();
      await actualFetch(`${testUrl}/${index}`, { method: "DELETE" });
      await rm(temp, { recursive: true, force: true });
    }
  },
  60_000,
);
