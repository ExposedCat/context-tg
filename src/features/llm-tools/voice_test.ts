import { test } from "bun:test";
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { Api, Context as GrammyContext } from "grammy";
import type { Context } from "../../bot.ts";
import { chatComposer } from "../chat.ts";
import { initDatabase } from "../database.ts";
import { APP_ENV } from "../env.ts";
import { setLlmDeploymentName } from "../llm-deployments.ts";
import { getThread } from "../threads.ts";
import { getCachedVoiceTranscript } from "../voice-transcription.ts";
import { executeReplyWithVoice } from "./voice.ts";

function buildOggOpus(seconds: number): Uint8Array<ArrayBuffer> {
  const opusHead = new Uint8Array(19);
  opusHead.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0);
  new DataView(opusHead.buffer).setUint16(10, 312, true);
  const page = (granule: bigint, payload: Uint8Array) => {
    const out = new Uint8Array(28 + payload.length);
    out.set([0x4f, 0x67, 0x67, 0x53], 0);
    new DataView(out.buffer).setBigUint64(6, granule, true);
    out[26] = 1;
    out[27] = payload.length;
    out.set(payload, 28);
    return out;
  };
  const p1 = page(0n, opusHead);
  const p2 = page(BigInt(seconds * 48_000 + 312), new Uint8Array([1, 2]));
  const buf = new Uint8Array(p1.length + p2.length);
  buf.set(p1, 0);
  buf.set(p2, p1.length);
  return buf;
}

test("executeReplyWithVoice synthesizes with Polly Maxim, sends OGG voice, and caches transcript", async () => {
  const database = await initDatabase()();
  const originalFetch = globalThis.fetch;
  const env = APP_ENV as unknown as Record<string, string | undefined>;
  const prevKey = env.AWS_ACCESS_KEY_ID;
  const prevSecret = env.AWS_SECRET_ACCESS_KEY;
  const deliveredIds: number[] = [];
  const sendVoiceCalls: Array<{
    chatId: number | string;
    other: Record<string, unknown>;
  }> = [];

  try {
    env.AWS_ACCESS_KEY_ID = "AKIAEXAMPLE";
    env.AWS_SECRET_ACCESS_KEY = "secret-example";

    const ogg = buildOggOpus(2);
    globalThis.fetch = (async () =>
      new Response(ogg, {
        status: 200,
        headers: { "content-type": "audio/ogg; codecs=opus" },
      })) as unknown as typeof fetch;

    const api = {
      sendVoice: async (
        chatId: number | string,
        _file: unknown,
        other: Record<string, unknown>,
      ) => {
        sendVoiceCalls.push({ chatId, other });
        return {
          message_id: 801,
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(chatId), type: "supergroup", title: "Test" },
          voice: {
            file_id: "voice_fid_1",
            file_unique_id: "voice_uid_1",
            duration: 2,
          },
        };
      },
    } as unknown as Api;

    const raw = await executeReplyWithVoice(
      { text: "Два плюс два будет четыре." },
      {
        chatId: -300,
        messageId: 44,
        threadId: 9,
        onDeliveredMessageId: (id) => deliveredIds.push(id),
      },
      { database, api },
    );

    const parsed = JSON.parse(String(raw));
    strictEqual(parsed.sent, true);
    strictEqual(parsed.message_id, 801);
    strictEqual(parsed.duration, 2);
    strictEqual(parsed.voice, "Maxim");
    deepStrictEqual(deliveredIds, [801]);
    strictEqual(sendVoiceCalls[0]?.other.duration, 2);
    strictEqual(sendVoiceCalls[0]?.other.message_thread_id, 9);
    deepStrictEqual(sendVoiceCalls[0]?.other.reply_parameters, {
      message_id: 44,
      allow_sending_without_reply: true,
    });
    strictEqual(
      await getCachedVoiceTranscript(database, "voice_uid_1"),
      "Два плюс два будет четыре.",
    );

    env.AWS_ACCESS_KEY_ID = undefined;
    const unconfigured = await executeReplyWithVoice(
      { text: "Привет" },
      { chatId: -300, messageId: 44 },
      { database, api },
    );
    ok(JSON.parse(String(unconfigured)).error.includes("not configured"));
  } finally {
    env.AWS_ACCESS_KEY_ID = prevKey;
    env.AWS_SECRET_ACCESS_KEY = prevSecret;
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});

test("reply_with_voice batched with ignore sends only a voice message and links thread", async () => {
  const database = await initDatabase()();
  const originalFetch = globalThis.fetch;
  const env = APP_ENV as unknown as Record<string, string | undefined>;
  const prevKey = env.AWS_ACCESS_KEY_ID;
  const prevSecret = env.AWS_SECRET_ACCESS_KEY;
  const telegramMethods: string[] = [];

  try {
    env.AWS_ACCESS_KEY_ID = "AKIAEXAMPLE";
    env.AWS_SECRET_ACCESS_KEY = "secret-example";
    setLlmDeploymentName("big", "gpt-test");

    const ogg = buildOggOpus(2);
    const api = new Api("test", {
      fetch: async (url: string | URL | Request) => {
        const method = String(url).split("/").at(-1) ?? "";
        telegramMethods.push(method);
        if (method === "sendVoice") {
          return Response.json({
            ok: true,
            result: {
              message_id: 851,
              date: Math.floor(Date.now() / 1000),
              chat: { id: -600, type: "supergroup", title: "Test" },
              voice: {
                file_id: "vf_851",
                file_unique_id: "vu_851",
                duration: 2,
              },
            },
          });
        }
        return Response.json({ ok: true, result: true });
      },
    });

    globalThis.fetch = (async (url, init) => {
      if (String(url).includes("polly.")) {
        return new Response(ogg, {
          status: 200,
          headers: { "content-type": "audio/ogg; codecs=opus" },
        });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        stream?: boolean;
      };
      const payload = {
        id: "resp_voice_only_1",
        object: "response",
        created_at: 1,
        status: "completed",
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
        output: [
          {
            id: "fc_voice",
            type: "function_call",
            call_id: "call_voice",
            name: "reply_with_voice",
            arguments: JSON.stringify({ text: "Привет голосом Максима!" }),
          },
          {
            id: "fc_ignore",
            type: "function_call",
            call_id: "call_ignore",
            name: "ignore",
            arguments: "{}",
          },
        ],
      };
      if (body.stream) {
        return new Response(
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: payload })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return Response.json(payload);
    }) as typeof fetch;

    const message = {
      message_id: 850,
      date: Math.floor(Date.now() / 1000),
      chat: { id: -600, type: "supergroup" as const, title: "Test" },
      from: { id: 42, is_bot: false, first_name: "Dan" },
      text: "лейло ответь войсом",
    };
    const ctx = Object.assign(
      new GrammyContext({ update_id: 1, message }, api, {
        id: 999,
        is_bot: true,
        first_name: "Laylo",
        username: "laylo_bot",
        can_join_groups: true,
        can_read_all_group_messages: true,
        supports_inline_queries: false,
        can_connect_to_business: false,
        has_main_web_app: false,
        has_topics_enabled: false,
        allows_users_to_create_topics: false,
        can_manage_bots: false,
        supports_join_request_queries: false,
      }),
      { database, telemetry: { event: () => {} } },
    ) as unknown as Context;

    await chatComposer.middleware()(ctx, async () => {});

    ok(telegramMethods.includes("sendVoice"));
    ok(!telegramMethods.includes("sendRichMessage"));

    const thread = await getThread(database, {
      chat_id: -600,
      message_id: 851,
    });
    strictEqual(thread?.response_id, "resp_voice_only_1");
    strictEqual(
      await getCachedVoiceTranscript(database, "vu_851"),
      "Привет голосом Максима!",
    );
  } finally {
    env.AWS_ACCESS_KEY_ID = prevKey;
    env.AWS_SECRET_ACCESS_KEY = prevSecret;
    setLlmDeploymentName("big", "");
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});
