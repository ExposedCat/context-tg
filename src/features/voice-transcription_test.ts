import { afterEach, test } from "bun:test";
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import type { Api } from "grammy";

const TEST_ENV = {
  BOT_TOKEN: "test",
  ADMIN_ID: "1",
  SQLITE_PATH: ":memory:",
  LLM_BASE_URL: "https://llm.test/v1",
  LLM_API_KEY: "test",
  KEENABLE_API_KEY: "test",
  CLOUDFLARE_ACCOUNT_ID: "test-account",
  CLOUDFLARE_API_TOKEN: "test-cf-token",
  QDRANT_URL: "https://qdrant.test",
} as const;

for (const [name, value] of Object.entries(TEST_ENV)) {
  Bun.env[name] = value;
}

const [
  { initDatabase },
  { LLM_DEPLOYMENTS },
  { applyVoiceTranscription, getTranscriptionUrl, INAUDIBLE_VOICE_MESSAGE },
  {
    rememberTelegramMessage,
    retryInaudibleVoiceMessages,
    waitForMessageIndexes,
  },
  { getChatVoiceTranscriptionEnabled, persistChatVoiceTranscriptionEnabled },
] = await Promise.all([
  import("./database.ts"),
  import("./llm-deployments.ts"),
  import("./voice-transcription.ts"),
  import("./messages.ts"),
  import("./llm-models.ts"),
]);

const FILE_URL = `https://api.telegram.org/file/bot${TEST_ENV.BOT_TOKEN}/voice/file.oga`;
const TRANSCRIPTION_URL = `${TEST_ENV.LLM_BASE_URL}/audio/transcriptions`;
const originalFetch = globalThis.fetch;
const api = {
  getFile: async () => ({
    file_id: "voice-file",
    file_unique_id: "voice-unique",
    file_path: "voice/file.oga",
  }),
} as unknown as Api;

function createVoiceMessage(caption?: string) {
  return {
    message_id: 10,
    date: 1,
    chat: { id: -100, type: "supergroup" as const, title: "Voices" },
    from: { id: 7, is_bot: false, first_name: "Alice" },
    voice: {
      file_id: "voice-file",
      file_unique_id: "voice-unique",
      duration: 3,
      mime_type: "audio/ogg",
    },
    ...(caption !== undefined && { caption }),
  } as {
    message_id: number;
    date: number;
    chat: { id: number; type: "supergroup"; title: string };
    from: { id: number; is_bot: boolean; first_name: string };
    voice: Record<string, unknown>;
    caption?: string;
    text?: string;
  };
}

function mockFetch(transcribe: (body: FormData) => Response) {
  const calls: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url === FILE_URL) return new Response(new Uint8Array([1, 2, 3]));
    if (url === TRANSCRIPTION_URL) return transcribe(init?.body as FormData);
    // Message indexing is not under test here.
    return new Response("unavailable", { status: 503 });
  }) as typeof fetch;
  return calls;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  LLM_DEPLOYMENTS.stt.deploymentName = "";
});

test("voice messages get their cached transcript as text", async () => {
  const database = await initDatabase()();
  LLM_DEPLOYMENTS.stt.deploymentName = "gpt-4o-mini-transcribe";
  let models: unknown[] = [];
  const calls = mockFetch((body) => {
    models = body.getAll("model");
    ok(body.get("file") instanceof File);
    return Response.json({ text: " Hello from a voice note " });
  });

  try {
    const message = createVoiceMessage("caption");
    await applyVoiceTranscription(database, api, message);
    strictEqual(message.text, "Hello from a voice note\n\ncaption");
    deepStrictEqual(models, ["gpt-4o-mini-transcribe"]);

    // A reply snapshot of the same voice reuses the stored transcript.
    const snapshot = createVoiceMessage();
    await applyVoiceTranscription(database, api, snapshot);
    strictEqual(snapshot.text, "Hello from a voice note");
    strictEqual(calls.filter((url) => url === TRANSCRIPTION_URL).length, 1);
  } finally {
    await database.destroy();
  }
});

test("failed transcriptions become an inaudible voice message", async () => {
  const database = await initDatabase()();
  LLM_DEPLOYMENTS.stt.deploymentName = "stt";
  mockFetch(() => new Response("bad audio", { status: 400 }));

  try {
    const message = createVoiceMessage();
    await applyVoiceTranscription(database, api, message);
    strictEqual(message.text, INAUDIBLE_VOICE_MESSAGE);

    const cached = await database
      .selectFrom("voice_transcriptions")
      .selectAll()
      .execute();
    deepStrictEqual(cached, []);
  } finally {
    await database.destroy();
  }
});

test("voice messages stay media when no STT deployment is set", async () => {
  const database = await initDatabase()();
  const calls = mockFetch(() => Response.json({ text: "unused" }));

  try {
    const message = createVoiceMessage();
    await applyVoiceTranscription(database, api, message);
    strictEqual(message.text, undefined);
    deepStrictEqual(calls, []);
  } finally {
    await database.destroy();
  }
});

test("transcribed voice messages are stored as voice-typed text", async () => {
  const database = await initDatabase()();
  LLM_DEPLOYMENTS.stt.deploymentName = "stt";
  mockFetch(() => Response.json({ text: "Laylo, what time is it?" }));

  try {
    const message = createVoiceMessage();
    await applyVoiceTranscription(database, api, message);
    await rememberTelegramMessage(database, message);
    await waitForMessageIndexes(database, message.chat.id);

    const row = await database
      .selectFrom("message_journal")
      .select("payload")
      .executeTakeFirstOrThrow();
    const payload = JSON.parse(String(row.payload));
    strictEqual(payload.type, "voice");
    strictEqual(payload.text, "Laylo, what time is it?");
    deepStrictEqual(payload.media, [
      {
        type: "voice",
        file_id: "voice-file",
        file_unique_id: "voice-unique",
        mime_type: "audio/ogg",
        duration: 3,
      },
    ]);
  } finally {
    await database.destroy();
  }
});

test("each new transcription is charged once and cached ones are free", async () => {
  const database = await initDatabase()();
  LLM_DEPLOYMENTS.stt.deploymentName = "stt";
  const calls = mockFetch(() => Response.json({ text: "Paid transcript" }));
  let charges = 0;
  const charge = async () => {
    charges++;
    return true;
  };

  try {
    const message = createVoiceMessage();
    await applyVoiceTranscription(database, api, message, charge);
    const repeated = createVoiceMessage();
    await applyVoiceTranscription(database, api, repeated, charge);

    strictEqual(message.text, "Paid transcript");
    strictEqual(repeated.text, "Paid transcript");
    strictEqual(charges, 1);
    strictEqual(calls.filter((url) => url === TRANSCRIPTION_URL).length, 1);
  } finally {
    await database.destroy();
  }
});

test("voice messages are inaudible without credits or when too large", async () => {
  const database = await initDatabase()();
  LLM_DEPLOYMENTS.stt.deploymentName = "stt";
  const calls = mockFetch(() => Response.json({ text: "unused" }));
  let charges = 0;

  try {
    const broke = createVoiceMessage();
    await applyVoiceTranscription(database, api, broke, async () => {
      charges++;
      return false;
    });
    strictEqual(broke.text, INAUDIBLE_VOICE_MESSAGE);

    const large = createVoiceMessage();
    large.voice.file_size = 21 * 1024 * 1024;
    await applyVoiceTranscription(database, api, large, async () => {
      charges++;
      return true;
    });
    strictEqual(large.text, INAUDIBLE_VOICE_MESSAGE);

    strictEqual(charges, 1);
    deepStrictEqual(calls, []);
  } finally {
    await database.destroy();
  }
});

test("voice transcription is an opt-out chat setting", async () => {
  const database = await initDatabase()();

  try {
    strictEqual(await getChatVoiceTranscriptionEnabled(database, -100), true);
    await persistChatVoiceTranscriptionEnabled(database, -100, false);
    strictEqual(await getChatVoiceTranscriptionEnabled(database, -100), false);
    strictEqual(await getChatVoiceTranscriptionEnabled(database, -200), true);
  } finally {
    await database.destroy();
  }
});

async function readStoredPayload(
  database: Awaited<ReturnType<ReturnType<typeof initDatabase>>>,
) {
  const row = await database
    .selectFrom("message_journal")
    .select("payload")
    .executeTakeFirstOrThrow();
  return JSON.parse(String(row.payload));
}

test("inaudible stored voice messages are retried when they resurface", async () => {
  const database = await initDatabase()();
  LLM_DEPLOYMENTS.stt.deploymentName = "stt";
  let transcribe = false;
  mockFetch(() =>
    transcribe
      ? Response.json({ text: "Finally audible" })
      : new Response("busy", { status: 503 }),
  );
  let charges = 0;

  try {
    const message = createVoiceMessage("caption");
    await applyVoiceTranscription(database, api, message, async () => false);
    await rememberTelegramMessage(database, message);
    await waitForMessageIndexes(database, message.chat.id);
    const stored = await readStoredPayload(database);
    strictEqual(stored.inaudible, true);
    strictEqual(stored.text, `${INAUDIBLE_VOICE_MESSAGE}\n\ncaption`);

    // Still no credits: the message stays inaudible and nothing is stored.
    const [unpaid] = await retryInaudibleVoiceMessages(
      database,
      api,
      [stored],
      async () => false,
    );
    deepStrictEqual(unpaid, stored);

    transcribe = true;
    const [retried] = await retryInaudibleVoiceMessages(
      database,
      api,
      [{ ...stored, score: 0.5 }],
      async () => {
        charges++;
        return true;
      },
    );
    strictEqual(charges, 1);
    strictEqual(retried.text, "Finally audible\n\ncaption");
    strictEqual(retried.inaudible, undefined);
    strictEqual(retried.score, 0.5);

    await waitForMessageIndexes(database, message.chat.id);
    const updated = await readStoredPayload(database);
    strictEqual(updated.text, "Finally audible\n\ncaption");
    strictEqual(updated.inaudible, undefined);
    strictEqual(updated.score, undefined);
  } finally {
    await database.destroy();
  }
});

test("stored voice retries respect the chat opt-out", async () => {
  const database = await initDatabase()();
  LLM_DEPLOYMENTS.stt.deploymentName = "stt";
  const calls = mockFetch(() => Response.json({ text: "unused" }));
  let charges = 0;

  try {
    const message = createVoiceMessage();
    await applyVoiceTranscription(database, api, message, async () => false);
    await rememberTelegramMessage(database, message);
    await waitForMessageIndexes(database, message.chat.id);
    const stored = await readStoredPayload(database);
    await persistChatVoiceTranscriptionEnabled(
      database,
      message.chat.id,
      false,
    );

    const [result] = await retryInaudibleVoiceMessages(
      database,
      api,
      [stored],
      async () => {
        charges++;
        return true;
      },
    );
    deepStrictEqual(result, stored);
    strictEqual(charges, 0);
    strictEqual(calls.includes(TRANSCRIPTION_URL), false);
  } finally {
    await database.destroy();
  }
});

test("Azure OpenAI v1 base URLs route transcriptions to the deployment endpoint", () => {
  strictEqual(
    getTranscriptionUrl(
      "https://resource.openai.azure.com/openai/v1/",
      "gpt-transcribe",
    ),
    "https://resource.openai.azure.com/openai/deployments/gpt-transcribe/audio/transcriptions?api-version=2025-03-01-preview",
  );
  strictEqual(
    getTranscriptionUrl(
      "https://resource.services.ai.azure.com/openai/v1",
      "gpt-transcribe",
    ),
    "https://resource.services.ai.azure.com/openai/deployments/gpt-transcribe/audio/transcriptions?api-version=2025-03-01-preview",
  );
  strictEqual(
    getTranscriptionUrl("https://api.openai.com/v1/", "gpt-transcribe"),
    "https://api.openai.com/v1/audio/transcriptions",
  );
});
