import { test } from "bun:test";
import { deepStrictEqual, match, ok, strictEqual } from "node:assert";
import { I18n } from "@grammyjs/i18n";
import { Bot } from "grammy";
import type { Context } from "../bot.ts";

for (const [key, value] of Object.entries({
  BOT_TOKEN: "test",
  ADMIN_ID: "1",
  SQLITE_PATH: ":memory:",
  MEDIA_CACHE_CHAT_ID: "-10042",
  LLM_BASE_URL: "https://llm.test/v1",
  LLM_API_KEY: "test",
  KEENABLE_API_KEY: "test",
  EMBEDDER_BASE_URL: "https://embedder.test/v1",
  EMBEDDER_API_KEY: "test",
  EMBEDDING_MODEL: "test",
  QDRANT_URL: "https://qdrant.test",
}))
  Bun.env[key] = value;

const { configureComposer } = await import("./configure.ts");
const { initDatabase } = await import("./database.ts");
const {
  getChatDebugMode,
  getChatProgressEnabled,
  getChatRouterEnabled,
  getGlobalReasoningEffort,
  getReasoningEffort,
  loadLlmSettings,
  migrateLlmSettings,
} = await import("./llm-models.ts");
const { getMessageIntervalSettings, setMessageInterval } = await import(
  "./message-intervals.ts"
);
const { getTrollingMode } = await import("./trolling-mode.ts");
const { getFinanceMcpEnabled, migrateUserSettings } = await import(
  "./user-settings.ts"
);

test("rich configure navigation, persistence and authorization", async () => {
  const database = await initDatabase()();
  try {
    const bot = new Bot<Context>("123:test", {
      botInfo: {
        id: 123,
        is_bot: true,
        first_name: "test",
        username: "test_bot",
        can_join_groups: true,
        can_read_all_group_messages: true,
        supports_inline_queries: false,
        can_connect_to_business: false,
        has_main_web_app: false,
        has_topics_enabled: false,
        allows_users_to_create_topics: false,
        can_manage_bots: false,
        supports_join_request_queries: false,
      },
    });
    const calls: Array<{ method: string; payload: Record<string, unknown> }> =
      [];
    let requireEphemeralReply = false;
    bot.api.config.use((_prev, method, payload) => {
      calls.push({ method, payload: payload as Record<string, unknown> });
      if (method === "sendRichMessage" && requireEphemeralReply) {
        const reply = (
          payload as {
            reply_parameters?: { ephemeral_message_id?: number };
          }
        ).reply_parameters;
        if (reply?.ephemeral_message_id !== 17) {
          return Promise.resolve({
            ok: false,
            error_code: 400,
            description: "Bad Request: BOT_NOT_ADMIN",
          }) as ReturnType<typeof _prev>;
        }
      }
      return Promise.resolve({
        ok: true,
        result:
          method === "getChatMember"
            ? {
                status:
                  (payload as { user_id?: number }).user_id === 3
                    ? "member"
                    : "administrator",
              }
            : true,
      }) as ReturnType<typeof _prev>;
    });
    bot.use((ctx, next) => {
      ctx.database = database;
      return next();
    });
    bot.use(
      new I18n<Context>({
        directory: "locales",
        defaultLocale: "en",
      }),
    );
    bot.use(configureComposer);
    const chat = { id: -100, type: "supergroup" as const, title: "test" };
    const from = (id: number) => ({ id, is_bot: false, first_name: "user" });
    let updateId = 0;
    const click = async (
      data: string,
      user = 1,
      ephemeral = true,
      currentChat = chat,
    ) => {
      calls.length = 0;
      await bot.handleUpdate({
        update_id: ++updateId,
        callback_query: {
          id: String(updateId),
          from: from(user),
          chat_instance: "test",
          data,
          message: {
            message_id: ephemeral ? 0 : 42,
            date: 1,
            chat: currentChat,
            text: "settings",
            ...(ephemeral
              ? { ephemeral_message_id: 42, receiver_user: from(user) }
              : {}),
          },
        },
      });
      const edit = calls.find(
        (call) => call.method === "editEphemeralMessageText",
      );
      if (edit) {
        strictEqual(edit.payload.chat_id, currentChat.id);
        strictEqual(edit.payload.receiver_user_id, user);
        strictEqual(edit.payload.ephemeral_message_id, 42);
      }
      if (ephemeral)
        ok(!calls.some((call) => call.method === "editMessageText"));
    };
    const html = () =>
      (
        calls.find(
          (call) =>
            call.method === "editMessageText" ||
            call.method === "editEphemeralMessageText" ||
            call.method === "sendRichMessage",
        )?.payload.rich_message as { html: string }
      ).html;
    requireEphemeralReply = true;
    await bot.handleUpdate({
      update_id: ++updateId,
      message: {
        message_id: 0,
        ephemeral_message_id: 17,
        receiver_user: from(1),
        date: 1,
        chat,
        from: from(1),
        text: "/settings",
        entities: [{ type: "bot_command", offset: 0, length: 9 }],
      },
    });
    requireEphemeralReply = false;
    deepStrictEqual(
      calls.find((call) => call.method === "sendRichMessage")?.payload
        .reply_parameters,
      { message_id: 0, ephemeral_message_id: 17 },
    );
    deepStrictEqual(
      calls.find((call) => call.method === "sendRichMessage")?.payload
        .ephemeral_message_parameters,
      { receiver_user_id: 1 },
    );
    ok(calls.every((call) => !("reply_markup" in call.payload)));
    match(html(), /<p>Debug <tg-button[^>]+style="danger"/);
    match(
      html(),
      /Finance MCP <tg-button[^>]+style="danger" data="cfg:finance:1:on"/,
    );
    match(
      html(),
      /Progress updates <tg-button[^>]+style="success" data="cfg:progress:off"/,
    );
    strictEqual(await getChatProgressEnabled(database, chat.id), true);
    strictEqual(await getChatRouterEnabled(database, chat.id), false);
    match(html(), /data="cfg:router:on"/);
    await click("cfg:router:on", 2);
    strictEqual(await getChatRouterEnabled(database, chat.id), true);
    strictEqual(await getChatRouterEnabled(database, -200), false);
    match(html(), /data="cfg:router:off"/);
    await click("cfg:router:off", 3);
    strictEqual(await getChatRouterEnabled(database, chat.id), true);
    await click("cfg:router:off", 2);
    strictEqual(await getChatRouterEnabled(database, chat.id), false);
    await click("cfg:progress:off", 2);
    strictEqual(await getChatProgressEnabled(database, chat.id), false);
    strictEqual(await getChatProgressEnabled(database, -200), true);
    await click("cfg:progress:on", 2);
    strictEqual(await getChatProgressEnabled(database, chat.id), true);
    strictEqual(await getFinanceMcpEnabled(database, 3), false);
    calls.length = 0;
    await bot.handleUpdate({
      update_id: ++updateId,
      message: {
        message_id: 2,
        date: 1,
        chat,
        from: from(3),
        text: "/settings",
        entities: [{ type: "bot_command", offset: 0, length: 9 }],
      },
    });
    deepStrictEqual(
      calls.find((call) => call.method === "sendRichMessage")?.payload
        .ephemeral_message_parameters,
      { receiver_user_id: 3 },
    );
    match(html(), /data="cfg:finance:3:on"/);
    const command = async (name: string, user: number) => {
      calls.length = 0;
      await bot.handleUpdate({
        update_id: ++updateId,
        message: {
          message_id: 4,
          date: 1,
          chat,
          from: from(user),
          text: `/${name}`,
          entities: [
            { type: "bot_command", offset: 0, length: name.length + 1 },
          ],
        },
      });
      return calls.find(
        (call) =>
          call.method === "sendMessage" || call.method === "sendRichMessage",
      );
    };
    const help = await command("help", 3);
    strictEqual(help?.method, "sendMessage");
    strictEqual(
      help?.payload.text,
      "See /settings\n/banish proactive responses in this thread\n\nSee recent /tasks\n/stop your last task, or reply to a message to stop its thread\nSee /schedule'd messages\nSee your /usage and limits\n\nConfigure chat /calendar\nConfigure /emoji",
    );
    deepStrictEqual(help?.payload.ephemeral_message_parameters, {
      receiver_user_id: 3,
    });
    const deniedEmoji = await command("emoji", 3);
    strictEqual(deniedEmoji?.method, "sendMessage");
    strictEqual(
      deniedEmoji?.payload.text,
      "Ask the bot admin or a group admin to change these settings.",
    );
    const emoji = await command("emoji", 2);
    strictEqual(emoji?.method, "sendRichMessage");
    match(html(), /data="cfg:menu"/);
    ok(!html().includes('data="cfg:emoji"'));
    for (const action of [
      "emoji",
      "models",
      "debug",
      "trolling",
      "proactive",
      "progress",
      "router",
      "effort",
    ]) {
      ok(!html().includes(`data="cfg:${action}`));
      await click(`cfg:${action}`, 3);
      ok(
        calls.some(
          (call) =>
            call.method === "answerCallbackQuery" && call.payload.show_alert,
        ),
      );
      await click("cfg:menu", 3);
    }
    await click("cfg:progress:off", 3);
    strictEqual(await getChatProgressEnabled(database, chat.id), true);
    await click("cfg:finance:1:on", 3);
    strictEqual(await getFinanceMcpEnabled(database, 1), false);
    ok(
      calls.some(
        (call) =>
          call.method === "answerCallbackQuery" && call.payload.show_alert,
      ),
    );
    await click("cfg:finance:3:on", 3);
    strictEqual(await getFinanceMcpEnabled(database, 3), true);
    strictEqual(await getFinanceMcpEnabled(database, 1), false);
    match(
      html(),
      /Finance MCP <tg-button[^>]+style="success" data="cfg:finance:3:off"/,
    );
    await migrateUserSettings(database);
    strictEqual(await getFinanceMcpEnabled(database, 3), true);
    calls.length = 0;
    await bot.handleUpdate({
      update_id: ++updateId,
      message: {
        message_id: 3,
        date: 1,
        chat: { id: 3, type: "private", first_name: "user" },
        from: from(3),
        text: "/settings",
        entities: [{ type: "bot_command", offset: 0, length: 9 }],
      },
    });
    strictEqual(
      calls.find((call) => call.method === "sendRichMessage")?.payload
        .ephemeral_message_parameters,
      undefined,
    );
    match(html(), /data="cfg:finance:3:off"/);
    match(html(), /data="cfg:progress:off"/);
    ok(!calls.some((call) => call.method === "getChatMember"));
    calls.length = 0;
    await bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: String(updateId),
        from: from(3),
        chat_instance: "private",
        data: "cfg:progress:off",
        message: {
          message_id: 42,
          date: 1,
          chat: { id: 3, type: "private", first_name: "user" },
          text: "settings",
        },
      },
    });
    strictEqual(await getChatProgressEnabled(database, 3), false);
    strictEqual(await getChatProgressEnabled(database, chat.id), true);
    match(html(), /data="cfg:progress:on"/);
    ok(calls.some((call) => call.method === "editMessageText"));
    await click("cfg:menu", 1, false);
    ok(calls.some((call) => call.method === "editMessageText"));
    await click("cfg:finance:3:off", 3);
    strictEqual(await getFinanceMcpEnabled(database, 3), false);
    await click("cfg:finance:3:invalid", 3);
    strictEqual(await getFinanceMcpEnabled(database, 3), false);
    await click("cfg:menu");
    await click("cfg:debug:on");
    strictEqual(await getChatDebugMode(database, chat.id), true);
    match(html(), /<p>Debug <tg-button[^>]+style="success"/);
    for (const page of ["emoji", "models", "trolling", "proactive", "effort"]) {
      await click(`cfg:${page}`);
      match(html(), /data="cfg:menu">Back/);
    }
    await click("cfg:models");
    match(html(), /Applies to all chats/);
    match(html(), /<td>router<\/td>/);
    match(html(), /<td>Fallback<\/td>/);
    match(html(), /<td>Image Small<\/td>/);
    match(html(), /<td>Image Big<\/td>/);
    await setMessageInterval(database, "trolling", chat.id, 137);
    await click("cfg:trolling:off");
    ok(!html().includes("<code>"));
    await click("cfg:trolling:on");
    match(html(), /Enabled<\/tg-button> · <code>\/trolling 137<\/code><\/p>/);
    strictEqual(
      (await getMessageIntervalSettings(database, "trolling", chat.id))
        .intervalMessageCount,
      137,
    );
    strictEqual(await getTrollingMode(database, chat.id), "clean");
    match(html(), /data="cfg:trolling-mode:mild"/);
    await click("cfg:trolling-mode:mild");
    strictEqual(await getTrollingMode(database, chat.id), "mild");
    match(html(), /data="cfg:trolling-mode:clean"/);
    match(html(), /style="primary" data="cfg:trolling-mode:mild"/);
    strictEqual(await getTrollingMode(database, -200), "clean");
    await setMessageInterval(database, "trolling", chat.id, 138);
    await click("cfg:trolling:off");
    await click("cfg:trolling-mode:aggressive");
    strictEqual(
      (await getMessageIntervalSettings(database, "trolling", chat.id)).enabled,
      false,
    );
    await click("cfg:trolling-mode:mild");
    await click("cfg:trolling:on");
    strictEqual(await getTrollingMode(database, chat.id), "mild");
    await click("cfg:trolling-mode:clean");
    strictEqual(await getTrollingMode(database, chat.id), "clean");
    strictEqual(
      (await getMessageIntervalSettings(database, "trolling", chat.id))
        .intervalMessageCount,
      138,
    );
    await click("cfg:trolling-mode:mild", 2);
    strictEqual(await getTrollingMode(database, chat.id), "mild");
    await click("cfg:trolling-mode:clean", 3);
    strictEqual(await getTrollingMode(database, chat.id), "mild");
    ok(
      calls.some(
        (call) =>
          call.method === "answerCallbackQuery" && call.payload.show_alert,
      ),
    );
    await click("cfg:trolling-mode:aggressive", 2);
    strictEqual(await getTrollingMode(database, chat.id), "aggressive");
    await click("cfg:trolling-mode:mild", 2);
    strictEqual(await getTrollingMode(database, chat.id), "mild");
    await click("cfg:trolling-mode:invalid");
    strictEqual(await getTrollingMode(database, chat.id), "mild");
    await setMessageInterval(database, "proactive", chat.id, 83);
    await click("cfg:proactive:off");
    await click("cfg:proactive:on");
    strictEqual(
      (await getMessageIntervalSettings(database, "proactive", chat.id))
        .intervalMessageCount,
      83,
    );
    await click("cfg:effort:big");
    match(html(), /Applies to all chats/);
    match(html(), /<mark>big<\/mark>/);
    ok(html().indexOf("<tg-button-row>") > html().indexOf("</table>"));
    match(html(), />X High<\/tg-button>/);
    await click("cfg:set:big:high");
    strictEqual(await getGlobalReasoningEffort(database, "big"), "high");
    await click("cfg:set:all:low");
    match(html(), /style="primary" data="cfg:set:all:low"/);
    for (const kind of ["small", "big", "openminded", "judge"] as const) {
      strictEqual(await getGlobalReasoningEffort(database, kind), "low");
    }
    await click("cfg:set:big:high", 2);
    strictEqual(await getGlobalReasoningEffort(database, "big"), "low");
    ok(
      calls.some(
        (call) =>
          call.method === "answerCallbackQuery" && call.payload.show_alert,
      ),
    );
    await click("cfg:menu", 2);
    ok(!html().includes('data="cfg:models"'));
    ok(!html().includes('data="cfg:effort"'));
    await click("cfg:effort:big", 1, true, { ...chat, id: -200 });
    match(html(), /style="primary" data="cfg:set:big:low"/);
    await click("cfg:set:big:medium", 1, true, { ...chat, id: -200 });
    await migrateLlmSettings(database);
    await loadLlmSettings(database);
    await click("cfg:effort:big");
    match(html(), /style="primary" data="cfg:set:big:medium"/);
    strictEqual(getReasoningEffort("big"), "medium");
    strictEqual(getReasoningEffort("small"), "low");
    const name = "a".repeat(128);
    await database
      .insertInto("emoji_packs")
      .values({ name, position: 0, created_at: "test" })
      .execute();
    await click("cfg:emoji");
    const removal = html().match(/data="(cfg:remove:[^"]+)"/)?.[1];
    ok(removal && new TextEncoder().encode(removal).length <= 64);
    await click(removal);
    strictEqual(
      (await database.selectFrom("emoji_packs").selectAll().execute()).length,
      0,
    );
    await click(removal);
    match(html(), /No emoji packs/);
  } finally {
    await database.destroy();
  }
});
