import { test } from "bun:test";
import {
  rejects as assertRejects,
  deepStrictEqual,
  ok,
  strictEqual,
} from "node:assert";
import { constants } from "node:crypto";
import { type LogRecord, logs } from "@opentelemetry/api-logs";
import { type Api, InputFile } from "grammy";
import { step } from "../utils/test-step.ts";
import { parseLlmResponseInputItems } from "./llm-chat-responses.ts";
import type { LlmCallTelemetryPayload } from "./telemetry.ts";

function assertTelemetry(
  actual: LlmCallTelemetryPayload[],
  expected: unknown[],
) {
  const withoutTiming = actual.map((payload) => {
    const {
      duration_ms,
      progress_intervals_ms,
      progress_count,
      progress_total_ms,
      progress_median_ms,
      progress_min_ms,
      progress_max_ms,
      ...rest
    } = payload;
    ok(Number.isFinite(duration_ms) && duration_ms >= 0);
    strictEqual(progress_count, progress_intervals_ms.length);
    ok(
      progress_intervals_ms.every(
        (interval) => Number.isFinite(interval) && interval >= 0,
      ),
    );
    strictEqual(
      progress_total_ms,
      progress_intervals_ms.reduce((sum, value) => sum + value, 0),
    );
    ok(progress_total_ms <= duration_ms);
    ok(
      progress_min_ms <= progress_median_ms &&
        progress_median_ms <= progress_max_ms,
    );
    return rest;
  });
  deepStrictEqual(withoutTiming, expected);
}

const TEST_ENV = {
  BOT_TOKEN: "test",
  ADMIN_ID: "1",
  SQLITE_PATH: ":memory:",
  MEDIA_CACHE_CHAT_ID: "-10042",
  LLM_BASE_URL: "https://llm.test/v1",
  LLM_API_KEY: "test",
  LLM_STREAMING: "false",
  LLM_COMPACT_THRESHOLD: "100000",
  LLM_MAX_USER_INPUT_TOKENS: "5000",
  LLM_MAX_TOOL_CALLS: "12",
  KEENABLE_API_KEY: "test",
  CLOUDFLARE_ACCOUNT_ID: "test-account",
  CLOUDFLARE_API_TOKEN: "test-cf-token",
  QDRANT_URL: "https://qdrant.test",
} as const;

for (const [name, value] of Object.entries(TEST_ENV)) {
  Bun.env[name] = value;
}

const [
  { LlmRequestError, requestLlm, requestThreadName },
  { setLlmDeploymentName },
  { initDatabase },
] = await Promise.all([
  import("./llm.ts"),
  import("./llm-deployments.ts"),
  import("./database.ts"),
]);

setLlmDeploymentName("judge", "test-judge");

type ResponseOutput =
  | {
      id: string;
      type: "reasoning";
      summary: Array<{ type: "summary_text"; text: string }>;
      encrypted_content: string;
    }
  | {
      id: string;
      type: "compaction";
      encrypted_content: string;
    }
  | {
      id: string;
      type: "function_call";
      call_id: string;
      name: string;
      arguments: string;
      status: "completed";
    }
  | {
      id: string;
      type: "message";
      role: "assistant";
      phase?: "commentary" | "final_answer";
      status: "completed";
      content: Array<{
        type: "output_text";
        text: string;
        annotations: never[];
      }>;
    };

function createApiResponse(id: string, output: ResponseOutput[]) {
  return {
    id,
    object: "response",
    created_at: 1,
    status: "completed",
    error: null,
    incomplete_details: null,
    instructions: null,
    model: "test-model",
    output,
    parallel_tool_calls: true,
    temperature: null,
    tool_choice: "auto",
    tools: [],
    top_p: null,
    usage: {
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 2 },
      output_tokens: 5,
      output_tokens_details: { reasoning_tokens: 1 },
      total_tokens: 15,
    },
  };
}

function budgetTestAnswer(id: string) {
  return createApiResponse(id, [
    {
      id: `msg_${id}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Done.", annotations: [] }],
    },
  ]);
}

test("a repaired plot is rendered from validated SVG and only the final answer is saved", async () => {
  const { insertHtmlVisuals } = await import("./html-visuals.ts");
  const database = await initDatabase()();
  const originalFetch = globalThis.fetch;
  const invalid = "<media-plot>Unquoted label: y = x^2</media-plot>";
  const corrected = '<media-plot>"Quoted label": y = x^2</media-plot>';
  const diagnostic =
    "Failed to send message: System Error: Cannot read plot line: Unquoted label: y = x^2. This error is only visible to you, please correct your response and send it again without mentioning the error";
  const inputs: string[] = [];
  const progress: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    inputs.push(JSON.stringify(body.input));
    const isRetry = inputs.length > 1;
    if (isRetry) {
      strictEqual(body.tools, undefined);
      strictEqual(body.context_management, undefined);
    }
    return Response.json(
      createApiResponse(`resp_plot_${inputs.length}`, [
        {
          type: "message",
          id: "msg_plot_commentary",
          role: "assistant",
          phase: "commentary",
          status: "completed",
          content: [
            { type: "output_text", text: "Draft commentary", annotations: [] },
          ],
        },
        {
          type: "message",
          id: "msg_plot_answer",
          role: "assistant",
          phase: "final_answer",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: isRetry ? corrected : invalid,
              annotations: [],
            },
          ],
        },
      ]),
    );
  }) as typeof fetch;
  try {
    setLlmDeploymentName("big", "test-model");
    const result = await requestLlm(
      "Plot x squared.",
      [],
      undefined,
      {
        database,
        preparePlots: true,
        onProgress: ({ segments }) => {
          progress.push(...(segments ?? []).map(({ text }) => text ?? ""));
        },
      },
      "Answer the request.",
    );
    strictEqual(result.response, corrected);
    strictEqual(inputs.length, 2);
    ok(inputs[1]?.includes(invalid));
    ok(inputs[1]?.includes(diagnostic));
    deepStrictEqual(progress, []);
    let rendered = "";
    strictEqual(
      await insertHtmlVisuals(
        result.response,
        async (html) => {
          rendered = html;
          return "image";
        },
        undefined,
        result.expandedPlots,
      ),
      "image",
    );
    ok(rendered.includes("<svg"));
    ok(!rendered.includes("<media-plot"));
    const history = await database
      .selectFrom("llm_chat_responses")
      .selectAll()
      .execute();
    deepStrictEqual(
      history.map(({ response_id }) => response_id),
      ["resp_plot_2"],
    );
    ok(history[0]?.messages.includes("Quoted label"));
    ok(!history[0]?.messages.includes("Unquoted label"));
    ok(!history[0]?.messages.includes("Failed to send message"));
    ok(!history[0]?.messages.includes("Draft commentary"));
  } finally {
    globalThis.fetch = originalFetch;
    setLlmDeploymentName("big", "");
    await database.destroy();
  }
});

test("image input with no caption never invents a user request", async () => {
  const originalFetch = globalThis.fetch;
  setLlmDeploymentName("big", "test-model");
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    deepStrictEqual(body.input[0].content, [
      {
        type: "input_text",
        text: '<events>\n<message sender="User">\n  <content></content>\n</message>\n</events>',
      },
      {
        type: "input_image",
        image_url: "data:image/png;base64,AA==",
        detail: "auto",
      },
    ]);
    return Response.json(budgetTestAnswer("resp_uncaptioned_image"));
  }) as typeof fetch;
  try {
    await requestLlm(
      { text: "", images: [{ image_url: "data:image/png;base64,AA==" }] },
      [],
      undefined,
      {},
      "Keep the attachment as provided.",
    );
  } finally {
    globalThis.fetch = originalFetch;
    setLlmDeploymentName("big", "");
  }
});

test("large instructions and replayed thread context are not rejected by an application token cap", async () => {
  setLlmDeploymentName("big", "budget-test");
  const { saveLlmResponseInputItems } = await import("./llm-chat-responses.ts");
  const database = await initDatabase()();
  await saveLlmResponseInputItems(database, {
    responseId: "resp_long_history",
    inputItems: [
      { type: "message", role: "user", content: "history ".repeat(20000) },
    ],
  });
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    requests++;
    ok(JSON.stringify(body.input).length > 100000);
    ok(body.instructions.length > 48000);
    strictEqual(body.max_output_tokens, undefined);
    const response = budgetTestAnswer(`resp_large_context_${requests}`);
    response.usage.input_tokens = 200000;
    return Response.json(response);
  }) as typeof fetch;
  try {
    const first = await requestLlm(
      "Hi",
      [],
      "resp_long_history",
      { database },
      "Instructions ".repeat(5000),
    );
    const second = await requestLlm(
      "Hi again",
      [],
      first.response_id,
      { database },
      "Instructions ".repeat(5000),
    );
    strictEqual(second.response, "Done.");
    strictEqual(requests, 2);
  } finally {
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});

test("model requests use global effort across chats with legacy overrides", async () => {
  setLlmDeploymentName("big", "budget-test");
  const database = await initDatabase()();
  const originalFetch = globalThis.fetch;
  const requests: unknown[] = [];
  globalThis.fetch = (async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)).reasoning);
    return Response.json(
      budgetTestAnswer(`resp_global_effort_${requests.length}`),
    );
  }) as typeof fetch;
  try {
    await database
      .insertInto("llm_settings")
      .values({ key: "reasoning", value: "medium" })
      .execute();
    await database
      .insertInto("chat_llm_settings")
      .values({
        chat_id: -100,
        deployment: "big",
        key: "reasoning",
        value: "high",
      })
      .execute();

    for (const chatId of [-100, 200]) {
      await requestLlm("Hi", [], undefined, {
        database,
        context: { chatId, messageId: 1 },
      });
    }
    deepStrictEqual(requests, [{ effort: "medium" }, { effort: "medium" }]);
  } finally {
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});

test("provider input and reasoning usage do not impose an application generation cap", async () => {
  setLlmDeploymentName("big", "budget-test");
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async (_url, init) => {
    strictEqual(JSON.parse(String(init?.body)).max_output_tokens, undefined);
    const response = budgetTestAnswer(`resp_no_cap_${++requests}`);
    response.usage.input_tokens = 200000;
    response.usage.output_tokens = 100000;
    return Response.json(response);
  }) as typeof fetch;
  try {
    for (let i = 0; i < 3; i++)
      strictEqual(
        (await requestLlm("Continue", [], undefined, {}, "Be brief.")).response,
        "Done.",
      );
    strictEqual(requests, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("tool exhaustion produces a final answer with tools disabled instead of a user error", async () => {
  setLlmDeploymentName("big", "budget-test");
  const originalFetch = globalThis.fetch;
  try {
    for (const batchSize of [1, 13])
      await step(`batch size ${batchSize}`, async () => {
        let requests = 0;
        let executions = 0;
        globalThis.fetch = (async (_url, init) => {
          const body = JSON.parse(String(init?.body));
          requests++;
          if (!body.tools) {
            ok(body.instructions.includes("Tool limit reached, wrap up"));
            const denied = body.input.filter(
              (item: { type: string; output?: string }) =>
                item.type === "function_call_output" &&
                item.output?.includes("Tool limit reached"),
            );
            strictEqual(denied.length, batchSize === 13 ? 1 : 0);
            return Response.json(budgetTestAnswer(`resp_wrap_${batchSize}`));
          }
          return Response.json(
            createApiResponse(
              `resp_tool_budget_${batchSize}_${requests}`,
              Array.from({ length: batchSize }, (_, i) => ({
                type: "function_call" as const,
                id: `fc_${requests}_${i}`,
                call_id: `call_${requests}_${i}`,
                name: "set_reply_message_id",
                arguments: '{"message_id":7}',
                status: "completed" as const,
              })),
            ),
          );
        }) as typeof fetch;
        const answer = await requestLlm(
          "Repeat forever",
          ["set_reply_message_id"],
          undefined,
          {
            context: { chatId: 1, messageId: 1 },
            chargeCredits: async () => {
              executions++;
            },
          },
          "Be brief.",
        );
        strictEqual(answer.response, "Done.");
        strictEqual(executions, 12);
        strictEqual(requests, batchSize === 1 ? 13 : 2);
      });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the tool allowance resets for each response in the same thread", async () => {
  setLlmDeploymentName("big", "budget-test");
  const originalFetch = globalThis.fetch;
  let phase: "first" | "second" = "first";
  let requests = 0;
  let executions = 0;
  let secondRequestBody: { tools?: unknown[]; input: unknown[] } | undefined;
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    requests++;
    if (phase === "second" && !secondRequestBody) {
      secondRequestBody = body;
      return Response.json(
        createApiResponse(`resp_thread_second_${requests}`, [
          {
            type: "function_call" as const,
            id: `fc_second_${requests}`,
            call_id: `call_second_${requests}`,
            name: "set_reply_message_id",
            arguments: '{"message_id":7}',
            status: "completed" as const,
          },
        ]),
      );
    }
    if (!body.tools)
      return Response.json(budgetTestAnswer(`resp_thread_wrap_${requests}`));
    if (phase === "second")
      return Response.json(budgetTestAnswer(`resp_thread_done_${requests}`));
    return Response.json(
      createApiResponse(
        `resp_thread_first_${requests}`,
        Array.from({ length: 13 }, (_, i) => ({
          type: "function_call" as const,
          id: `fc_${requests}_${i}`,
          call_id: `call_${requests}_${i}`,
          name: "set_reply_message_id",
          arguments: '{"message_id":7}',
          status: "completed" as const,
        })),
      ),
    );
  }) as typeof fetch;
  const options = {
    context: { chatId: 1, messageId: 1 },
    chargeCredits: async () => {
      executions++;
    },
  };
  try {
    const first = await requestLlm(
      "Use every tool",
      ["set_reply_message_id"],
      undefined,
      options,
      "Be brief.",
    );
    strictEqual(executions, 12);
    ok(first.response_id);

    phase = "second";
    const second = await requestLlm(
      "Use a tool again",
      ["set_reply_message_id"],
      first.response_id,
      options,
      "Be brief.",
    );
    strictEqual(second.response, "Done.");
    strictEqual(executions, 13);
    ok(secondRequestBody?.tools?.length);
    const replayed = JSON.stringify(secondRequestBody?.input);
    ok(!replayed.includes("Make no more tool calls"));
    ok(replayed.includes("applied only to that answer"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a provider ignoring tools-disabled cannot start another tool loop and partial text is retained", async () => {
  setLlmDeploymentName("big", "budget-test");
  const originalFetch = globalThis.fetch;
  let requests = 0;
  let executions = 0;
  globalThis.fetch = (async () => {
    requests++;
    const answer = budgetTestAnswer(`resp_rogue_${requests}`);
    return Response.json({
      ...answer,
      output: [
        ...answer.output,
        ...Array.from({ length: 13 }, (_, i) => ({
          type: "function_call",
          id: `fc_${requests}_${i}`,
          call_id: `call_${requests}_${i}`,
          name: "set_reply_message_id",
          arguments: '{"message_id":7}',
          status: "completed",
        })),
      ],
    });
  }) as unknown as typeof fetch;
  try {
    const answer = await requestLlm(
      "Work",
      ["set_reply_message_id"],
      undefined,
      {
        context: { chatId: 1, messageId: 1 },
        chargeCredits: async () => {
          executions++;
        },
      },
      "Be brief.",
    );
    ok(answer.response?.includes("Done."));
    ok(answer.response?.includes("Tool limit reached"));
    strictEqual(executions, 12);
    strictEqual(requests, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider output exhaustion preserves partial text without retries, even after a tool round", async () => {
  setLlmDeploymentName("big", "budget-test");
  const originalFetch = globalThis.fetch;
  try {
    for (const afterTool of [false, true])
      await step(String(afterTool), async () => {
        let requests = 0;
        globalThis.fetch = (async (_url, init) => {
          requests++;
          strictEqual(
            JSON.parse(String(init?.body)).max_output_tokens,
            undefined,
          );
          if (afterTool && requests === 1) {
            return Response.json(
              createApiResponse("resp_budget_before_limit", [
                {
                  type: "function_call",
                  id: "fc_limit",
                  call_id: "call_limit",
                  name: "set_reply_message_id",
                  arguments: '{"message_id":7}',
                  status: "completed",
                },
              ]),
            );
          }
          return Response.json({
            ...budgetTestAnswer("resp_output_budget_limit"),
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
          });
        }) as typeof fetch;
        const answer = await requestLlm(
          "Use every token",
          ["set_reply_message_id"],
          undefined,
          { context: { chatId: 1, messageId: 1 } },
          "Be brief.",
        );
        ok(answer.response?.includes("Done."));
        ok(answer.response?.includes("model reached its output limit"));
        strictEqual(requests, afterTool ? 2 : 1);
      });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("large retrieved pages are bounded before being sent to the model", async () => {
  setLlmDeploymentName("big", "budget-test");
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async (url, init) => {
    if (String(url).startsWith("https://api.keenable.ai/")) {
      return Response.json({ content: "A".repeat(100_000) });
    }
    requests++;
    const body = JSON.parse(String(init?.body));
    if (requests === 1)
      return Response.json(
        createApiResponse("resp_large_page", [
          {
            type: "function_call",
            id: "fc_page",
            call_id: "call_page",
            name: "read_web_page",
            arguments: '{"url":"https://example.com"}',
            status: "completed",
          },
        ]),
      );
    const output = body.input.find(
      (item: { type: string }) => item.type === "function_call_output",
    ).output;
    ok(output.includes("Tool result truncated"));
    ok(output.length < 17_000);
    return Response.json(budgetTestAnswer("resp_large_page_done"));
  }) as typeof fetch;
  try {
    const response = await requestLlm(
      "Read this page",
      ["read_web_page"],
      undefined,
      {},
      "Be brief.",
    );
    strictEqual(response.response, "Done.");
    strictEqual(requests, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("thread naming uses the responding model and exact prompt, with three-word fallbacks", async () => {
  const originalFetch = globalThis.fetch;
  const model = setLlmDeploymentName("openminded", "thread-test-model");
  const message = "  Plan\nmy next   trip abroad ";
  const prompt = `According to the following user request:
<message>
${message}
</message>
Respond with a name for this thread. Don't use formatting, don't add anything else, your entire response will be used to name the thread.`;
  const cases = [
    { text: "  Travel plans \n", expected: "Travel plans" },
    { text: "**Travel plans**", expected: "**Travel plans**" },
    { text: "", expected: "Plan my next" },
    { text: " \n ", expected: "Plan my next" },
    { text: "ignored", expected: "Plan my next", failure: true },
  ];

  try {
    for (const test of cases) {
      let calls = 0;
      globalThis.fetch = (async (_input, init) => {
        calls++;
        const body = JSON.parse(String(init?.body));
        strictEqual(body.model, "thread-test-model");
        strictEqual(body.instructions, "");
        strictEqual(body.tools, undefined);
        strictEqual(body.input.length, 1);
        strictEqual(body.input[0].content, prompt);
        if (test.failure) {
          return new Response(
            JSON.stringify({
              error: { message: "Failed", type: "invalid_request_error" },
            }),
            {
              status: 400,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(
          JSON.stringify(
            createApiResponse("resp_title", [
              {
                id: "msg_title",
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  { type: "output_text", text: test.text, annotations: [] },
                ],
              },
            ]),
          ),
          { headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;
      strictEqual(await requestThreadName(message, model), test.expected);
      strictEqual(calls, 1);
    }
  } finally {
    globalThis.fetch = originalFetch;
    setLlmDeploymentName("openminded", "");
  }
});

test("model requests back off after connection resets and preserve the socket error if retries fail", async () => {
  setLlmDeploymentName("big", "test-model");
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const retryDelays: number[] = [];
  globalThis.setTimeout = ((
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (ms !== 1000 && ms !== 2000) {
      return originalSetTimeout(callback, ms, ...args);
    }
    retryDelays.push(ms);
    return originalSetTimeout(callback, 0, ...args);
  }) as typeof setTimeout;
  try {
    for (const recover of [true, false]) {
      let calls = 0;
      retryDelays.length = 0;
      globalThis.fetch = (async () => {
        if (++calls === 3 && recover) {
          return Response.json(budgetTestAnswer("resp_after_reset"));
        }
        throw Object.assign(new TypeError("Socket closed unexpectedly"), {
          code: "ECONNRESET",
        });
      }) as unknown as typeof fetch;

      const request = requestLlm("Hello", [], undefined, {}, "Be brief.");
      if (recover) {
        strictEqual((await request).response_id, "resp_after_reset");
      } else {
        await assertRejects(
          request,
          (error) =>
            error instanceof LlmRequestError && error.code === "ECONNRESET",
        );
      }
      strictEqual(calls, 3);
      deepStrictEqual(retryDelays, [1000, 2000]);
    }
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    setLlmDeploymentName("big", "");
  }
});

test("Azure fallback retries the same Responses request with a second key and optional URL", async () => {
  const { APP_ENV } = await import("./env.ts");
  const originalFetch = globalThis.fetch;
  const attempts: LogRecord[] = [];
  logs.setGlobalLoggerProvider({
    getLogger: () => ({
      emit: (record) => attempts.push(record),
      enabled: () => true,
    }),
  });
  const previousFallback = {
    LLM_BASE_URL: APP_ENV.LLM_BASE_URL,
    FALLBACK_LLM_BASE_URL: APP_ENV.FALLBACK_LLM_BASE_URL,
    FALLBACK_LLM_API_KEY: APP_ENV.FALLBACK_LLM_API_KEY,
  };
  const azureBaseURL = "https://test.openai.azure.com/v1";
  const azureTls = { secureOptions: constants.SSL_OP_NO_TLSv1_3 };
  setLlmDeploymentName("big", "test-model");
  Object.assign(APP_ENV, {
    LLM_BASE_URL: azureBaseURL,
    FALLBACK_LLM_API_KEY: "fallback-key",
  });
  try {
    for (const status of [200, 400, 401, 429, 503, "reset"] as const) {
      attempts.length = 0;
      const fallbackBaseURL =
        status === "reset" ? undefined : "https://fallback.test/v1";
      Object.assign(APP_ENV, { FALLBACK_LLM_BASE_URL: fallbackBaseURL });
      const requests: {
        url: string;
        key: string | null;
        body: string;
        tls?: BunFetchRequestInit["tls"];
      }[] = [];
      globalThis.fetch = (async (input, init) => {
        requests.push({
          url: String(input),
          key: new Headers(init?.headers).get("authorization"),
          body: String(init?.body),
          tls: init && "tls" in init ? init.tls : undefined,
        });
        if (requests.length === 1 && status === "reset") {
          throw Object.assign(new TypeError("Connection reset"), {
            code: "ECONNRESET",
          });
        }
        if (
          requests.length === 1 &&
          typeof status === "number" &&
          status !== 200
        ) {
          return Response.json(
            { error: { message: "Primary error" } },
            {
              status,
            },
          );
        }
        return Response.json(budgetTestAnswer("resp_with_fallback"));
      }) as typeof fetch;

      const request = requestLlm(
        "Hello",
        ["set_reply_message_id"],
        undefined,
        {},
        "Be brief.",
      );
      if (status === 400) {
        await assertRejects(
          request,
          (error) => error instanceof LlmRequestError && error.code === "400",
        );
      } else {
        strictEqual((await request).response_id, "resp_with_fallback");
      }
      strictEqual(requests[0].url, `${azureBaseURL}/responses`);
      strictEqual(requests[0].key, `Bearer ${TEST_ENV.LLM_API_KEY}`);
      deepStrictEqual(requests[0].tls, azureTls);
      if (status === 200 || status === 400) {
        strictEqual(requests.length, 1);
      } else {
        strictEqual(requests.length, 2);
        deepStrictEqual(requests[1], {
          url: `${fallbackBaseURL ?? azureBaseURL}/responses`,
          key: "Bearer fallback-key",
          body: requests[0].body,
          tls: fallbackBaseURL ? undefined : azureTls,
        });
      }
      const primaryFailed = status !== 200;
      const usedFallback = requests.length === 2;
      const attemptFields = {
        operation: "chat_response",
        service: "llm",
        model: "test-model",
      };
      const usage = { input_tokens: 10, cached_tokens: 2, output_tokens: 5 };
      deepStrictEqual(
        attempts.map((record) => {
          strictEqual(record.eventName, "llm_provider_attempt");
          strictEqual(record.body, "llm_provider_attempt");
          const { duration_ms, ...fields } = record.attributes ?? {};
          ok(typeof duration_ms === "number" && duration_ms >= 0);
          return fields;
        }),
        [
          {
            ...attemptFields,
            api: "primary",
            outcome: primaryFailed ? "failed" : "success",
            will_use_fallback: usedFallback,
            ...(primaryFailed && {
              ...(status !== "reset" && { http_status: status }),
              error_code: status === "reset" ? "ECONNRESET" : "unknown",
            }),
            ...(!primaryFailed && usage),
          },
          ...(usedFallback
            ? [
                {
                  ...attemptFields,
                  api: "fallback",
                  outcome: "success",
                  will_use_fallback: false,
                  ...usage,
                },
              ]
            : []),
        ],
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
    logs.disable();
    Object.assign(APP_ENV, previousFallback);
    setLlmDeploymentName("big", "");
  }
});

test("non-streamed model calls time out after three minutes without a response or retry", async () => {
  setLlmDeploymentName("big", "test-model");
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  let calls = 0;
  const deadlines: number[] = [];
  // Accelerate the deadline while exercising the real abort/error path.
  globalThis.setTimeout = ((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay === 180_000) deadlines.push(delay);
    return originalSetTimeout(
      callback,
      delay === 180_000 ? 20 : delay,
      ...args,
    );
  }) as unknown as typeof setTimeout;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    calls++;
    await new Promise((resolve, reject) => {
      const timer = originalSetTimeout(resolve, 150);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(init.signal?.reason);
      });
    });
    return Response.json(
      createApiResponse("resp_slow", [
        {
          id: "msg_slow",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Done.", annotations: [] }],
        },
      ]),
    );
  }) as unknown as typeof fetch;
  try {
    await assertRejects(
      () => requestLlm("Slow", [], undefined, {}, "Be brief."),
      (error) =>
        error instanceof LlmRequestError &&
        error.kind === "timeout" &&
        error.details.includes("3 minutes"),
    );
    strictEqual(calls, 1);
    ok(deadlines.length > 0);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    setLlmDeploymentName("big", "");
  }
});

test("legacy Chat Completions history is converted to Responses items", () => {
  const inputItems = parseLlmResponseInputItems(
    JSON.stringify([
      {
        role: "user",
        content: [
          { type: "text", text: "Look at this" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,AA==", detail: "high" },
          },
        ],
      },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_legacy",
            type: "function",
            function: {
              name: "set_reply_message_id",
              arguments: '{"message_id":42}',
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_legacy",
        content: '{"ok":true}',
      },
      { role: "assistant", content: "Done" },
    ]),
  );

  deepStrictEqual(inputItems, [
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "Look at this" },
        {
          type: "input_image",
          image_url: "data:image/png;base64,AA==",
          detail: "high",
        },
      ],
    },
    {
      type: "function_call",
      call_id: "call_legacy",
      name: "set_reply_message_id",
      arguments: '{"message_id":42}',
    },
    {
      type: "function_call_output",
      call_id: "call_legacy",
      output: '{"ok":true}',
    },
    { type: "message", role: "assistant", content: "Done" },
  ]);
});

test("requestLlm uses Responses items through a function-call round", async () => {
  setLlmDeploymentName("big", "test-model");
  const requests: Array<Record<string, unknown>> = [];
  const telemetryEvents: LlmCallTelemetryPayload[] = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    strictEqual(new URL(request.url).pathname, "/v1/responses");
    requests.push((await request.json()) as Record<string, unknown>);

    const body =
      requests.length === 1
        ? createApiResponse("resp_tool", [
            {
              id: "fc_reply",
              type: "function_call",
              call_id: "call_reply",
              name: "set_reply_message_id",
              arguments: '{"message_id":42}',
              status: "completed",
            },
          ])
        : createApiResponse("resp_final", [
            {
              id: "msg_final",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [
                { type: "output_text", text: "Done.", annotations: [] },
              ],
            },
          ]);

    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const response = await requestLlm(
      {
        text: "Reply to message 42",
        images: [
          {
            image_url: "data:image/png;base64,AA==",
            detail: "original",
          },
        ],
      },
      ["set_reply_message_id"],
      undefined,
      {
        context: { chatId: 1, messageId: 1 },
        telemetry: {
          chatType: "private",
          mode: "normal",
          emit: (payload) => telemetryEvents.push(payload),
        },
      },
    );

    strictEqual(response.response_id, "resp_final");
    strictEqual(response.response, "Done.");
    strictEqual(response.tool_call_count, 1);
    strictEqual(response.replyMessageId, 42);
    strictEqual(response.debug.responses[0].usage?.input_tokens, 10);
    strictEqual(response.debug.responses[0].usage?.output_tokens, 5);
    assertTelemetry(telemetryEvents, [
      {
        chat_type: "private",
        input_tokens: 20,
        cached_tokens: 4,
        output_tokens: 10,
        tools: ["set_reply_message_id"],
        mode: "normal",
        status: "success",
      },
    ]);
    strictEqual(requests.length, 2);

    const firstRequest = requests[0];
    strictEqual(firstRequest.model, "test-model");
    strictEqual(firstRequest.store, false);
    deepStrictEqual(firstRequest.context_management, [
      { type: "compaction", compact_threshold: 100_000 },
    ]);
    deepStrictEqual(firstRequest.include, ["reasoning.encrypted_content"]);
    ok(typeof firstRequest.instructions === "string");
    deepStrictEqual(firstRequest.tools, [
      {
        type: "function",
        name: "set_reply_message_id",
        description:
          "Set the Telegram message that the final response replies to. This is optional: by default the response replies to the latest user message. Call this only before the final response when you need to change its reply target. Only use a message ID explicitly provided in the conversation context or a tool result; never guess or invent one. Pass null to explicitly send without replying to any message.",
        parameters: {
          type: "object",
          properties: {
            message_id: {
              type: ["integer", "null"],
              description:
                "The explicitly known Telegram message id to reply to, or null to send without replying. Never guess or invent an id. Default: last user message.",
              minimum: 1,
            },
          },
          required: ["message_id"],
          additionalProperties: false,
        },
        strict: true,
      },
    ]);

    const firstInput = firstRequest.input as Array<Record<string, unknown>>;
    strictEqual(firstInput.length, 2);
    deepStrictEqual(firstInput[1], {
      type: "message",
      role: "developer",
      content: '<new-message id="1" />',
    });
    deepStrictEqual(firstInput[0].content, [
      {
        type: "input_text",
        text: [
          "<events>",
          '<message sender="User">',
          "  <content>Reply to message 42</content>",
          "</message>",
          "</events>",
        ].join("\n"),
      },
      {
        type: "input_image",
        image_url: "data:image/png;base64,AA==",
        detail: "original",
      },
    ]);

    const secondInput = requests[1].input as Array<Record<string, unknown>>;
    strictEqual(secondInput.length, 4);
    deepStrictEqual(secondInput.slice(0, firstInput.length), firstInput);
    strictEqual(secondInput[2].type, "function_call");
    strictEqual(secondInput[3].type, "function_call_output");
    strictEqual(secondInput[3].call_id, "call_reply");
    ok(
      String(secondInput[3].output).includes(
        '<tool_response tool="set_reply_message_id">',
      ),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("native compaction prunes checkpoints and survives tool rounds, restarts and branches", async () => {
  setLlmDeploymentName("big", "test-model");
  const database = await initDatabase()();
  const { getLlmResponseInputItems, saveLlmResponseInputItems } = await import(
    "./llm-chat-responses.ts"
  );
  const originalFetch = globalThis.fetch;
  const requests: Array<{ input: Array<Record<string, unknown>> }> = [];
  const firstCompaction: ResponseOutput = {
    id: "cmp_first",
    type: "compaction",
    encrypted_content: "opaque-first-state",
  };
  const secondCompaction: ResponseOutput = {
    id: "cmp_second",
    type: "compaction",
    encrypted_content: "opaque-second-state",
  };
  const answer: ResponseOutput = {
    id: "msg_compacted_answer",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "Done", annotations: [] }],
  };
  globalThis.fetch = (async (input, init) => {
    requests.push(await new Request(input, init).json());
    const index = requests.length;
    const output: ResponseOutput[] =
      index === 1
        ? [
            firstCompaction,
            {
              id: "fc_after_compaction",
              type: "function_call",
              call_id: "call_after_compaction",
              name: "set_reply_message_id",
              arguments: '{"message_id":42}',
              status: "completed",
            },
          ]
        : index === 2
          ? [secondCompaction, answer]
          : [answer];
    return Response.json(createApiResponse(`resp_compacted_${index}`, output));
  }) as typeof fetch;
  try {
    const options = { database, context: { chatId: 501, messageId: 1 } };
    const first = await requestLlm(
      "Old context to compact",
      ["set_reply_message_id"],
      undefined,
      options,
    );
    deepStrictEqual(requests[1].input[0], firstCompaction);
    ok(!JSON.stringify(requests[1].input).includes("Old context to compact"));
    strictEqual(requests[1].input[1].type, "function_call");
    strictEqual(requests[1].input[2].type, "function_call_output");
    strictEqual(requests[1].input[2].call_id, "call_after_compaction");
    strictEqual(first.replyMessageId, 42);
    ok(first.response_id);
    const saved = await getLlmResponseInputItems(database, first.response_id);
    deepStrictEqual(saved, [secondCompaction, answer]);
    ok(saved);

    // An uncached ID exercises the same SQLite load used after a restart.
    await saveLlmResponseInputItems(database, {
      responseId: "resp_compacted_restart",
      inputItems: saved,
    });
    await requestLlm("Continue", [], "resp_compacted_restart", options);
    deepStrictEqual(requests[2].input.slice(0, 2), saved);
    ok(!JSON.stringify(requests[2].input).includes("opaque-first-state"));

    // Replying to an older checkpoint retains that branch's compaction state.
    await requestLlm("Branch", [], "resp_compacted_1", options);
    deepStrictEqual(requests[3].input[0], firstCompaction);
    const interrupted = requests[3].input.find(
      (item) => item.type === "function_call_output",
    );
    strictEqual(interrupted?.call_id, "call_after_compaction");
    ok(String(interrupted?.output).includes("Tool execution interrupted"));
    deepStrictEqual(
      await getLlmResponseInputItems(database, first.response_id),
      saved,
    );
  } finally {
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});

test("successive rejected encrypted reasoning items recover a persisted thread without discarding conversation or tool results", async () => {
  setLlmDeploymentName("big", "test-model");
  const database = await initDatabase()();
  const { saveLlmResponseInputItems, getLlmResponseInputItems } = await import(
    "./llm-chat-responses.ts"
  );
  const originalFetch = globalThis.fetch;
  const rejected: Extract<ResponseOutput, { type: "reasoning" }> = {
    type: "reasoning",
    id: "rs_rejected_old",
    summary: [],
    encrypted_content: "old-opaque-reasoning",
  };
  const valid = {
    ...rejected,
    id: "rs_valid",
    encrypted_content: "valid-opaque-reasoning",
  };
  const secondRejected = {
    ...rejected,
    id: "rs_rejected_second",
    encrypted_content: "second-old-opaque-reasoning",
  };
  const compaction: Extract<ResponseOutput, { type: "compaction" }> = {
    type: "compaction",
    id: "cmp_valid",
    encrypted_content: "valid-opaque-compaction",
  };
  const history = [
    compaction,
    {
      type: "message" as const,
      role: "user" as const,
      content: "Earlier user question",
    },
    valid,
    {
      type: "function_call" as const,
      call_id: "already_executed",
      name: "web_search",
      arguments: '{"query":"earlier search"}',
    },
    {
      type: "function_call_output" as const,
      call_id: "already_executed",
      output: "Saved search results",
    },
    rejected,
    secondRejected,
    {
      type: "message" as const,
      role: "assistant" as const,
      phase: "commentary" as const,
      content: "Earlier progress",
    },
    {
      type: "message" as const,
      role: "assistant" as const,
      phase: "final_answer" as const,
      content: "Earlier answer",
    },
  ];
  const requests: Array<{ input: Array<Record<string, unknown>> }> = [];
  globalThis.fetch = (async (input, init) => {
    requests.push(await new Request(input, init).json());
    if (requests.length <= 2)
      return Response.json(
        {
          error: {
            code: "invalid_encrypted_content",
            type: "invalid_request_error",
            message: `The encrypted content for item ${requests.length === 1 ? rejected.id : secondRejected.id} could not be verified. Reason: Encrypted content could not be decrypted or parsed.`,
          },
        },
        { status: 400 },
      );
    return Response.json(
      budgetTestAnswer(`resp_recovered_reasoning_${requests.length}`),
    );
  }) as typeof fetch;
  try {
    await saveLlmResponseInputItems(database, {
      responseId: "resp_stale_reasoning",
      inputItems: history,
    });
    const result = await requestLlm(
      "Continue the discussion",
      [],
      "resp_stale_reasoning",
      { database, context: { chatId: 501, messageId: 2 } },
    );
    strictEqual(requests.length, 3);
    strictEqual(result.response, "Done.");
    ok(requests[0].input.some((item) => item.id === rejected.id));
    deepStrictEqual(
      requests[1].input,
      requests[0].input.filter((item) => item.id !== rejected.id),
    );
    deepStrictEqual(
      requests[2].input,
      requests[1].input.filter((item) => item.id !== secondRejected.id),
    );
    deepStrictEqual(requests[1].input[0], compaction);
    ok(requests[1].input.some((item) => item.id === valid.id));
    ok(result.response_id);
    const saved = await getLlmResponseInputItems(database, result.response_id);
    ok(saved);
    ok(!saved.some((item) => "id" in item && item.id === rejected.id));
    ok(!saved.some((item) => "id" in item && item.id === secondRejected.id));
    deepStrictEqual(
      await getLlmResponseInputItems(database, "resp_stale_reasoning"),
      history,
    );
    await saveLlmResponseInputItems(database, {
      responseId: "resp_recovered_restart",
      inputItems: saved,
    });
    await requestLlm("Continue after restart", [], "resp_recovered_restart", {
      database,
      context: { chatId: 501, messageId: 3 },
    });
    strictEqual(requests.length, 4);
    ok(!requests[3].input.some((item) => item.id === rejected.id));
    ok(!requests[3].input.some((item) => item.id === secondRejected.id));
  } finally {
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});

test("encrypted reasoning recovery retries only the failed model step after a tool call", async () => {
  setLlmDeploymentName("big", "test-model");
  const originalFetch = globalThis.fetch;
  const requests: Array<{ input: Array<Record<string, unknown>> }> = [];
  globalThis.fetch = (async (input, init) => {
    requests.push(await new Request(input, init).json());
    if (requests.length === 1)
      return Response.json(
        createApiResponse("resp_before_rejection", [
          {
            type: "reasoning",
            id: "rs_step",
            summary: [],
            encrypted_content: "opaque-step",
          },
          {
            type: "function_call",
            id: "fc_once",
            call_id: "call_once",
            name: "set_reply_message_id",
            arguments: '{"message_id":42}',
            status: "completed",
          },
        ]),
      );
    if (requests.length === 2)
      return Response.json(
        {
          error: {
            code: "invalid_encrypted_content",
            message:
              "The encrypted content for item rs_step could not be verified.",
          },
        },
        { status: 400 },
      );
    return Response.json(budgetTestAnswer("resp_after_rejection"));
  }) as typeof fetch;
  try {
    const result = await requestLlm(
      "Reply to 42",
      ["set_reply_message_id"],
      undefined,
      { context: { chatId: 501, messageId: 1 } },
    );
    strictEqual(requests.length, 3);
    strictEqual(result.tool_call_count, 1);
    strictEqual(result.replyMessageId, 42);
    deepStrictEqual(
      requests[2].input,
      requests[1].input.filter((item) => item.id !== "rs_step"),
    );
    strictEqual(
      requests[2].input.filter(
        (item) =>
          item.type === "function_call_output" && item.call_id === "call_once",
      ).length,
      1,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("encrypted reasoning recovery is bounded and never drops compaction or repairs unrelated 400s", async () => {
  setLlmDeploymentName("big", "test-model");
  const database = await initDatabase()();
  const { saveLlmResponseInputItems } = await import("./llm-chat-responses.ts");
  const originalFetch = globalThis.fetch;
  const compaction = {
    type: "compaction" as const,
    id: "cmp_preserve",
    encrypted_content: "only-copy-of-context",
  };
  const reasoning = {
    type: "reasoning" as const,
    id: "rs_preserve",
    summary: [],
    encrypted_content: "reasoning-to-check",
  };
  try {
    for (const [label, code, itemId, expectedCalls] of [
      ["unrelated", "invalid_request_error", "rs_preserve", 1],
      ["compaction", "invalid_encrypted_content", "cmp_preserve", 1],
      ["unknown", "invalid_encrypted_content", "rs_unknown", 1],
      ["bounded", "invalid_encrypted_content", "rs_preserve", 2],
    ] as const) {
      let calls = 0;
      globalThis.fetch = (async (input, init) => {
        calls++;
        const body = await new Request(input, init).json();
        deepStrictEqual(body.input[0], compaction);
        return Response.json(
          {
            error: {
              code,
              message: `The encrypted content for item ${itemId} could not be verified.`,
            },
          },
          { status: 400 },
        );
      }) as typeof fetch;
      const responseId = `resp_error_${label}`;
      await saveLlmResponseInputItems(database, {
        responseId,
        inputItems: [compaction, reasoning],
      });
      await assertRejects(
        () =>
          requestLlm("Continue", [], responseId, {
            database,
            context: { chatId: 501, messageId: 1 },
          }),
        (error: unknown) =>
          error instanceof LlmRequestError && error.code === "400",
      );
      strictEqual(calls, expectedCalls);
    }
  } finally {
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});

test("retrieval outputs are retained during tools and restart continuation", async () => {
  setLlmDeploymentName("big", "test-model");
  const database = await initDatabase()();
  const { getLlmResponseInputItems, saveLlmResponseInputItems } = await import(
    "./llm-chat-responses.ts"
  );
  const call = (
    name: string,
    id: string,
    args: string,
  ): Extract<ResponseOutput, { type: "function_call" }> => ({
    id: `fc_${id}`,
    type: "function_call",
    call_id: id,
    name,
    arguments: args,
    status: "completed",
  });
  const answer: ResponseOutput = {
    id: "msg_retrieval_answer",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "Verified", annotations: [] }],
  };
  await saveLlmResponseInputItems(database, {
    responseId: "resp_legacy_retrieval",
    inputItems: [
      call(
        "search_chat",
        "chat_lookup",
        '{"queries":["plans"],"target":"group"}',
      ),
      {
        type: "function_call_output",
        call_id: "chat_lookup",
        output: "CHAT_SEARCH_PAYLOAD",
      },
      call("read_last_messages", "recent", '{"count":1,"target":"group"}'),
      {
        type: "function_call_output",
        call_id: "recent",
        output: "RETAINED_RECENT_MESSAGES",
      },
      answer,
    ],
  });
  const originalFetch = globalThis.fetch;
  const requests: Array<{ input: Array<Record<string, unknown>> }> = [];
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    if (request.url === "https://api.keenable.ai/v1/search") {
      return Response.json({
        results: [
          {
            url: "https://source.test/page",
            description: "FRESH_WEB_SEARCH_PAYLOAD",
          },
        ],
      });
    }
    if (request.url.startsWith("https://api.keenable.ai/v1/fetch?")) {
      return Response.json({ content: "FRESH_PAGE_PAYLOAD" });
    }
    strictEqual(request.url, "https://llm.test/v1/responses");
    requests.push(await request.json());
    const output: ResponseOutput[] =
      requests.length === 1
        ? [call("web_search", "web_lookup", '{"query":"source"}')]
        : requests.length === 2
          ? [
              call(
                "read_web_page",
                "page_lookup",
                '{"url":"https://source.test/page"}',
              ),
            ]
          : requests.length === 3
            ? [
                call(
                  "set_reply_message_id",
                  "reply_lookup",
                  '{"message_id":42}',
                ),
              ]
            : [answer];
    return Response.json(
      createApiResponse(`resp_retrieval_${requests.length}`, output),
    );
  }) as typeof fetch;
  const outputFor = (index: number, id: string) =>
    requests[index].input.find(
      (item) => item.type === "function_call_output" && item.call_id === id,
    )?.output;
  try {
    const options = { database, context: { chatId: 502, messageId: 1 } };
    const first = await requestLlm(
      "Verify the source",
      ["web_search", "read_web_page", "set_reply_message_id"],
      "resp_legacy_retrieval",
      options,
    );
    strictEqual(outputFor(0, "chat_lookup"), "CHAT_SEARCH_PAYLOAD");
    strictEqual(outputFor(0, "recent"), "RETAINED_RECENT_MESSAGES");
    ok(String(outputFor(1, "web_lookup")).includes("FRESH_WEB_SEARCH_PAYLOAD"));
    ok(String(outputFor(2, "web_lookup")).includes("FRESH_WEB_SEARCH_PAYLOAD"));
    ok(String(outputFor(2, "page_lookup")).includes("FRESH_PAGE_PAYLOAD"));
    ok(String(outputFor(3, "web_lookup")).includes("FRESH_WEB_SEARCH_PAYLOAD"));
    ok(String(outputFor(3, "page_lookup")).includes("FRESH_PAGE_PAYLOAD"));
    ok(
      String(outputFor(3, "reply_lookup")).includes(
        'tool="set_reply_message_id"',
      ),
    );
    ok(first.response_id);
    const saved = await getLlmResponseInputItems(database, first.response_id);
    ok(saved);
    ok(JSON.stringify(saved).includes("FRESH_PAGE_PAYLOAD"));
    ok(JSON.stringify(saved).includes("CHAT_SEARCH_PAYLOAD"));
    ok(JSON.stringify(saved).includes("https://source.test/page"));
    await saveLlmResponseInputItems(database, {
      responseId: "resp_retrieval_restart",
      inputItems: saved,
    });
    await requestLlm("Continue", [], "resp_retrieval_restart", options);
    strictEqual(outputFor(4, "page_lookup"), outputFor(3, "page_lookup"));
    strictEqual(outputFor(4, "recent"), "RETAINED_RECENT_MESSAGES");
  } finally {
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});

test("failed model steps preserve retrieval results alongside compaction state", async () => {
  setLlmDeploymentName("big", "test-model");
  const database = await initDatabase()();
  const { getLlmResponseInputItems, saveLlmResponseInputItems } = await import(
    "./llm-chat-responses.ts"
  );
  const compaction = {
    id: "cmp_failed_retrieval",
    type: "compaction" as const,
    encrypted_content: "opaque-retry-state",
  };
  await saveLlmResponseInputItems(database, {
    responseId: "resp_unconsumed_retrieval",
    inputItems: [
      compaction,
      // The native compaction state can replace a call before its result arrives.
      {
        type: "function_call_output",
        call_id: "page_retry",
        output:
          '<tool_response tool="read_web_page">\nUNCONSUMED_PAGE_PAYLOAD\n</tool_response>',
      },
    ],
  });
  const originalFetch = globalThis.fetch;
  const requests: Array<{ input: Array<Record<string, unknown>> }> = [];
  globalThis.fetch = (async (input, init) => {
    requests.push(await new Request(input, init).json());
    return requests.length === 1
      ? Response.json(
          {
            error: {
              message: "Step failed",
              type: "invalid_request_error",
              code: "test_failure",
            },
          },
          { status: 400 },
        )
      : Response.json(
          createApiResponse("resp_consumed_after_retry", [
            {
              id: "msg_retry",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "Read", annotations: [] }],
            },
          ]),
        );
  }) as typeof fetch;
  try {
    const options = { database, context: { chatId: 503, messageId: 1 } };
    let checkpoint: string | undefined;
    await assertRejects(
      () =>
        requestLlm("Use the page", [], "resp_unconsumed_retrieval", options),
      (error: unknown) => {
        ok(error instanceof LlmRequestError);
        checkpoint = error.lastResponseId;
        return true;
      },
    );
    ok(checkpoint);
    const savedFailure = await getLlmResponseInputItems(database, checkpoint);
    ok(JSON.stringify(savedFailure).includes("UNCONSUMED_PAGE_PAYLOAD"));
    await requestLlm("Retry", [], checkpoint, options);
    deepStrictEqual(requests[1].input[0], compaction);
    ok(JSON.stringify(requests[1].input).includes("UNCONSUMED_PAGE_PAYLOAD"));
    const savedSuccess = await getLlmResponseInputItems(
      database,
      "resp_consumed_after_retry",
    );
    ok(JSON.stringify(savedSuccess).includes("UNCONSUMED_PAGE_PAYLOAD"));
  } finally {
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});

test("tool rounds continue past four and credit exhaustion is a normal tool failure", async () => {
  setLlmDeploymentName("big", "test-model");
  const originalFetch = globalThis.fetch;
  try {
    for (const exhaustCredits of [false, true]) {
      const requests: Array<Record<string, unknown>> = [];
      const telemetryEvents: LlmCallTelemetryPayload[] = [];
      let charges = 0;
      globalThis.fetch = (async (input, init) => {
        const request = new Request(input, init);
        strictEqual(new URL(request.url).pathname, "/v1/responses");
        requests.push(await request.json());
        const round = requests.length;
        return Response.json(
          createApiResponse(
            `resp_round_${round}`,
            round <= 6
              ? [
                  {
                    id: `fc_round_${round}`,
                    type: "function_call",
                    call_id: `call_round_${round}`,
                    name: "set_reply_message_id",
                    arguments: JSON.stringify({ message_id: round }),
                    status: "completed",
                  },
                ]
              : [
                  {
                    id: "msg_round_final",
                    type: "message",
                    role: "assistant",
                    status: "completed",
                    content: [
                      { type: "output_text", text: "Done.", annotations: [] },
                    ],
                  },
                ],
          ),
        );
      }) as typeof fetch;

      const response = await requestLlm(
        "Use the tools",
        ["set_reply_message_id"],
        undefined,
        {
          context: { chatId: 1, messageId: 1 },
          chargeCredits: async (kind, tool) => {
            strictEqual(kind, "tool");
            strictEqual(tool, "set_reply_message_id");
            charges += 1;
            if (exhaustCredits && charges === 6) {
              throw new Error("Not enough credits: 5/5 used today.");
            }
          },
          telemetry: {
            chatType: "private",
            mode: "normal",
            emit: (payload) => telemetryEvents.push(payload),
          },
        },
      );

      strictEqual(requests.length, 7);
      strictEqual(charges, 6);
      strictEqual(response.response, "Done.");
      strictEqual(response.tool_call_count, 6);
      strictEqual(response.replyMessageId, exhaustCredits ? 5 : 6);
      deepStrictEqual(
        response.errors,
        exhaustCredits
          ? [
              {
                tool: "set_reply_message_id",
                details: "Not enough credits: 5/5 used today.",
              },
            ]
          : [],
      );
      strictEqual(
        telemetryEvents[0].status,
        exhaustCredits ? "with_errors" : "success",
      );
      for (const request of requests) {
        deepStrictEqual(request.tools, requests[0].tools);
      }
      const outputs = (
        requests[6].input as Array<Record<string, unknown>>
      ).filter((item) => item.type === "function_call_output");
      strictEqual(outputs.length, 6);
      for (const [index, output] of outputs.entries()) {
        strictEqual(output.call_id, `call_round_${index + 1}`);
        if (exhaustCredits && index === 5) {
          ok(String(output.output).includes('"error":"Tool call failed"'));
          ok(
            String(output.output).includes(
              "Not enough credits: 5/5 used today.",
            ),
          );
        } else {
          ok(String(output.output).includes(`"reply_message_id":${index + 1}`));
        }
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("search retries expose only the final result or exhausted error to the agent", async () => {
  setLlmDeploymentName("big", "test-model");
  const originalFetch = globalThis.fetch;
  try {
    for (const recover of [true, false]) {
      let searchAttempts = 0;
      const requests: Array<Record<string, unknown>> = [];
      const error = Object.assign(new TypeError("Socket closed unexpectedly"), {
        code: "ECONNRESET",
      });
      globalThis.fetch = (async (input, init) => {
        const url = String(input);
        if (url.startsWith(TEST_ENV.QDRANT_URL)) {
          if (url.endsWith("/points/search")) {
            searchAttempts++;
            if (!recover || searchAttempts < 4) throw error;
            return Response.json({ result: [] });
          }
          return Response.json({ result: { payload_schema: {}, points: [] } });
        }
        if (
          url ===
          `https://api.cloudflare.com/client/v4/accounts/${TEST_ENV.CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/google/embeddinggemma-2`
        ) {
          return Response.json({
            success: true,
            result: { data: [{ index: 0, embedding: [1, 0] }] },
          });
        }
        ok(url.startsWith(TEST_ENV.LLM_BASE_URL), `Unexpected request: ${url}`);
        requests.push(JSON.parse(String(init?.body)));
        return Response.json(
          requests.length === 1
            ? createApiResponse("resp_search", [
                {
                  id: "fc_search",
                  type: "function_call",
                  call_id: "call_search",
                  name: "search_chat",
                  arguments: JSON.stringify({
                    queries: ["example"],
                    target: "group",
                  }),
                  status: "completed",
                },
              ])
            : budgetTestAnswer("resp_search_final"),
        );
      }) as typeof fetch;

      const response = await requestLlm(
        "Find an example",
        ["search_chat"],
        undefined,
        {
          context: { chatId: 1, messageId: 1 },
        },
      );
      strictEqual(searchAttempts, 4);
      strictEqual(requests.length, 2);
      strictEqual(response.tool_call_count, 1);
      const details = "ECONNRESET: Socket closed unexpectedly";
      deepStrictEqual(
        response.errors,
        recover ? [] : [{ tool: "search_chat", details }],
      );
      const outputs = (
        requests[1].input as Array<Record<string, unknown>>
      ).filter((item) => item.type === "function_call_output");
      deepStrictEqual(outputs, [
        {
          type: "function_call_output",
          call_id: "call_search",
          output: [
            '<tool_response tool="search_chat">',
            recover
              ? "[]"
              : JSON.stringify({
                  error: "Tool call failed",
                  tool: "search_chat",
                  details,
                }),
            "</tool_response>",
          ].join("\n"),
        },
      ]);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("requestLlm telemetry repeats tool names and reports tool errors", async () => {
  setLlmDeploymentName("big", "test-model");
  const telemetryEvents: LlmCallTelemetryPayload[] = [];
  const originalFetch = globalThis.fetch;
  let requestCount = 0;

  globalThis.fetch = (async () => {
    requestCount += 1;
    const body =
      requestCount === 1
        ? createApiResponse("resp_tools", [
            {
              id: "fc_reply_valid",
              type: "function_call",
              call_id: "call_reply_valid",
              name: "set_reply_message_id",
              arguments: '{"message_id":42}',
              status: "completed",
            },
            {
              id: "fc_reply_invalid",
              type: "function_call",
              call_id: "call_reply_invalid",
              name: "set_reply_message_id",
              arguments: '{"message_id":0}',
              status: "completed",
            },
          ])
        : createApiResponse("resp_final", [
            {
              id: "msg_final",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [
                { type: "output_text", text: "Done.", annotations: [] },
              ],
            },
          ]);

    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  try {
    await requestLlm("Set a reply", ["set_reply_message_id"], undefined, {
      context: { chatId: 1, messageId: 1 },
      telemetry: {
        chatType: "group",
        mode: "guest",
        emit: (payload) => telemetryEvents.push(payload),
      },
    });

    assertTelemetry(telemetryEvents, [
      {
        chat_type: "group",
        input_tokens: 20,
        cached_tokens: 4,
        output_tokens: 10,
        tools: ["set_reply_message_id", "set_reply_message_id"],
        mode: "guest",
        status: "with_errors",
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("requestLlm telemetry defaults missing cached usage to zero", async () => {
  setLlmDeploymentName("big", "test-model");
  const response = createApiResponse("resp_no_cached_usage", [
    {
      id: "msg_final",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Done.", annotations: [] }],
    },
  ]);

  for (const usage of [
    { input_tokens: 10, output_tokens: 5 },
    { input_tokens: 10, output_tokens: 5, input_tokens_details: {} },
    { input_tokens: 10, output_tokens: 5, input_tokens_details: null },
    undefined,
  ]) {
    await step(`usage: ${JSON.stringify(usage)}`, async () => {
      const telemetryEvents: LlmCallTelemetryPayload[] = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ...response, usage }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch;

      try {
        await requestLlm("Hello", [], undefined, {
          context: { chatId: 1, messageId: 1 },
          telemetry: {
            chatType: "private",
            mode: "normal",
            emit: (payload) => telemetryEvents.push(payload),
          },
        });

        assertTelemetry(telemetryEvents, [
          {
            chat_type: "private",
            input_tokens: usage?.input_tokens ?? 0,
            cached_tokens: 0,
            output_tokens: usage?.output_tokens ?? 0,
            tools: [],
            mode: "normal",
            status: "success",
          },
        ]);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }
});

test("read_image persists inline data and reuses it on later replies without downloading again", async () => {
  setLlmDeploymentName("big", "test-model");
  const database = await initDatabase()();
  const { getLlmResponseInputItems } = await import("./llm-chat-responses.ts");
  const requests: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  let downloads = 0;

  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    if (request.url === "https://images.example.com/cat.jpg") {
      downloads++;
      return new Response(new Uint8Array([0, 1, 2]), {
        headers: { "content-type": "image/jpeg" },
      });
    }
    requests.push((await request.json()) as Record<string, unknown>);

    const body =
      requests.length === 1
        ? createApiResponse("resp_read_image", [
            {
              id: "fc_read_image",
              type: "function_call",
              call_id: "call_read_image",
              name: "read_image",
              arguments: '{"url":"https://images.example.com/cat.jpg"}',
              status: "completed",
            },
          ])
        : createApiResponse("resp_final", [
            {
              id: "msg_final",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [
                {
                  type: "output_text",
                  text: "It is an orange cat.",
                  annotations: [],
                },
              ],
            },
          ]);

    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const response = await requestLlm(
      "Inspect the image",
      ["read_image"],
      undefined,
      { database, context: { chatId: 1, messageId: 1 } },
    );

    strictEqual(response.response, "It is an orange cat.");
    strictEqual(requests.length, 2);
    strictEqual(downloads, 1);

    const tools = requests[0].tools as Array<Record<string, unknown>>;
    const readImageTool = tools.find((tool) => tool.name === "read_image");
    ok(readImageTool);
    const parameters = readImageTool.parameters as Record<string, unknown>;
    strictEqual(parameters.type, "object");
    for (const keyword of ["oneOf", "anyOf", "allOf", "enum", "const", "not"]) {
      strictEqual(Object.hasOwn(parameters, keyword), false);
    }

    const secondInput = requests[1].input as Array<Record<string, unknown>>;
    const functionOutput = secondInput.find(
      (item) => item.type === "function_call_output",
    );
    ok(functionOutput);
    strictEqual(functionOutput.type, "function_call_output");
    deepStrictEqual(functionOutput.output, [
      {
        type: "input_text",
        text: [
          '<tool_response tool="read_image">',
          '{"image_url":"https://images.example.com/cat.jpg","loaded":true}',
          "</tool_response>",
        ].join("\n"),
      },
      {
        type: "input_image",
        image_url: "data:image/jpeg;base64,AAEC",
        detail: "auto",
      },
    ]);

    ok(response.response_id);
    const saved = await getLlmResponseInputItems(
      database,
      response.response_id,
    );
    ok(saved);
    deepStrictEqual(
      saved.find((item) => item.type === "function_call_output"),
      functionOutput,
    );
    await requestLlm("Was there another character?", [], response.response_id, {
      database,
      context: { chatId: 1, messageId: 2 },
    });
    strictEqual(downloads, 1);
    deepStrictEqual(
      (requests[2].input as Array<Record<string, unknown>>).find(
        (item) => item.type === "function_call_output",
      ),
      functionOutput,
    );
  } finally {
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});

test("read_image download failure is reported to the agent as unavailable", async () => {
  setLlmDeploymentName("big", "test-model");
  const requests: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    if (request.url === "https://images.example.com/blocked.jpg") {
      return new Response("Forbidden", { status: 403 });
    }
    requests.push((await request.json()) as Record<string, unknown>);

    if (requests.length === 1) {
      return new Response(
        JSON.stringify(
          createApiResponse("resp_read_image", [
            {
              id: "fc_read_image",
              type: "function_call",
              call_id: "call_read_image",
              name: "read_image",
              arguments: '{"url":"https://images.example.com/blocked.jpg"}',
              status: "completed",
            },
          ]),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    return new Response(
      JSON.stringify(
        createApiResponse("resp_final", [
          {
            id: "msg_final",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: "That image is unavailable, so I could not inspect it.",
                annotations: [],
              },
            ],
          },
        ]),
      ),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const response = await requestLlm(
      "Inspect the image",
      ["read_image"],
      undefined,
      { context: { chatId: 1, messageId: 1 } },
    );

    strictEqual(
      response.response,
      "That image is unavailable, so I could not inspect it.",
    );
    strictEqual(requests.length, 2);

    const recoveredInput = requests[1].input as Array<Record<string, unknown>>;
    const recoveredOutput = recoveredInput.find(
      (item) => item.type === "function_call_output",
    );
    ok(recoveredOutput);
    strictEqual(recoveredOutput.type, "function_call_output");
    strictEqual(
      recoveredOutput.output,
      [
        '<tool_response tool="read_image">',
        '{"error":"Image unavailable","details":"Image download failed: 403"}',
        "</tool_response>",
      ].join("\n"),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("resuming an old persisted checkpoint repairs remote image outputs and persists the repair", async () => {
  setLlmDeploymentName("big", "test-model");
  const database = await initDatabase()();
  const { getLlmResponseInputItems, saveLlmResponseInputItems } = await import(
    "./llm-chat-responses.ts"
  );
  const sourceId = "resp-local-legacy-broken-image-checkpoint";
  const inlineOutput = {
    type: "function_call_output" as const,
    call_id: "call_saved_photo",
    output: [
      { type: "input_text" as const, text: "Saved Telegram photo" },
      {
        type: "input_image" as const,
        image_url: "data:image/png;base64,AA==",
        detail: "auto" as const,
      },
    ],
  };
  await saveLlmResponseInputItems(database, {
    responseId: sourceId,
    inputItems: [
      { type: "message", role: "user", content: "Find this character" },
      {
        type: "function_call",
        call_id: "call_legacy_image",
        name: "read_image",
        arguments: '{"url":"https://images.example.com/legacy-blocked.jpg"}',
      },
      {
        type: "function_call_output",
        call_id: "call_legacy_image",
        output: [
          { type: "input_text", text: "Image loaded" },
          {
            type: "input_image",
            image_url: "https://images.example.com/legacy-blocked.jpg",
            detail: "auto",
          },
        ],
      },
      {
        type: "function_call",
        call_id: "call_saved_photo",
        name: "read_image",
        arguments: '{"id":"saved_photo"}',
      },
      inlineOutput,
      { type: "message", role: "assistant", content: "Here is the character." },
      {
        type: "message",
        role: "user",
        content: "Was there another character?",
      },
    ],
  });
  const requests: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    strictEqual(request.url, `${TEST_ENV.LLM_BASE_URL}/responses`);
    requests.push((await request.json()) as Record<string, unknown>);
    if (requests.length === 1) {
      return Response.json(
        {
          error: {
            code: "invalid_value",
            type: "invalid_request_error",
            param: "url",
            message: "Error while downloading file. Upstream status code: 403.",
          },
        },
        { status: 400 },
      );
    }
    return Response.json(
      budgetTestAnswer(`resp_repaired_image_${requests.length}`),
    );
  }) as typeof fetch;

  try {
    const result = await requestLlm("Continue", ["read_image"], sourceId, {
      database,
      context: { chatId: 1, messageId: 2 },
    });
    strictEqual(result.response, "Done.");
    strictEqual(requests.length, 2);
    const originalInput = requests[0].input as Array<Record<string, unknown>>;
    ok(
      JSON.stringify(originalInput).includes(
        '"image_url":"https://images.example.com/legacy-blocked.jpg"',
      ),
    );
    const recoveredInput = requests[1].input as Array<Record<string, unknown>>;
    const recoveredOutput = recoveredInput.find(
      (item) =>
        item.call_id === "call_legacy_image" &&
        item.type === "function_call_output",
    );
    ok(recoveredOutput);
    strictEqual(
      recoveredOutput.output,
      '<tool_response tool="read_image">\n{"error":"Image unavailable","details":"The vision service could not download this image. Try another image result or tell the user it is unavailable."}\n</tool_response>',
    );
    deepStrictEqual(
      recoveredInput.find(
        (item) =>
          item.call_id === "call_saved_photo" &&
          item.type === "function_call_output",
      ),
      inlineOutput,
    );
    ok(JSON.stringify(recoveredInput).includes("Was there another character?"));
    ok(result.response_id);
    const saved = await getLlmResponseInputItems(database, result.response_id);
    ok(saved);
    deepStrictEqual(
      saved.find(
        (item) =>
          item.type === "function_call_output" &&
          item.call_id === "call_legacy_image",
      ),
      recoveredOutput,
    );
    deepStrictEqual(
      saved.find(
        (item) =>
          item.type === "function_call_output" &&
          item.call_id === "call_saved_photo",
      ),
      inlineOutput,
    );

    await requestLlm("Continue again", [], result.response_id, {
      database,
      context: { chatId: 1, messageId: 3 },
    });
    strictEqual(requests.length, 3);
    deepStrictEqual(
      (requests[2].input as Array<Record<string, unknown>>).find(
        (item) =>
          item.type === "function_call_output" &&
          item.call_id === "call_legacy_image",
      ),
      recoveredOutput,
    );
  } finally {
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});

test("corrupted request images are removed before retrying", async () => {
  setLlmDeploymentName("big", "test-model");
  const requests: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    requests.push((await request.json()) as Record<string, unknown>);

    if (requests.length <= 2) {
      return new Response(
        JSON.stringify({
          error: {
            code: "invalid_value",
            type: "invalid_request_error",
            message:
              "The image data you provided does not represent a valid image. Please check your input and try again with one of the supported image formats: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'].",
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }

    return new Response(
      JSON.stringify(
        createApiResponse("resp_without_corrupted_image", [
          {
            id: "msg_without_corrupted_image",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: "I continued without the corrupted image.",
                annotations: [],
              },
            ],
          },
        ]),
      ),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const response = await requestLlm(
      {
        text: "Inspect these images",
        images: [
          { image_url: "data:image/png;base64,VALID" },
          { image_url: "data:image/png;base64,CORRUPTED" },
        ],
      },
      [],
      undefined,
      { context: { chatId: 1, messageId: 1 } },
    );

    strictEqual(response.response, "I continued without the corrupted image.");
    strictEqual(requests.length, 3);
    ok(JSON.stringify(requests[0]).includes("CORRUPTED"));
    ok(!JSON.stringify(requests[1]).includes("CORRUPTED"));
    ok(JSON.stringify(requests[1]).includes("VALID"));
    ok(
      JSON.stringify(requests[1]).includes(
        "1 attached images were removed due to corrupted contents.",
      ),
    );
    ok(!JSON.stringify(requests[2]).includes("CORRUPTED"));
    ok(!JSON.stringify(requests[2]).includes("VALID"));
    ok(
      JSON.stringify(requests[2]).includes(
        "2 attached images were removed due to corrupted contents.",
      ),
    );
    ok(
      !JSON.stringify(requests[2]).includes(
        "1 attached images were removed due to corrupted contents.",
      ),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("corrupted images are removed from conversation history", async () => {
  setLlmDeploymentName("big", "test-model");
  const requests: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    requests.push((await request.json()) as Record<string, unknown>);

    if (requests.length === 2) {
      return new Response(
        JSON.stringify({
          error: {
            code: "invalid_value",
            type: "invalid_request_error",
            message:
              "The image data you provided does not represent a valid image.",
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }

    const id = requests.length === 1 ? "resp_with_image" : "resp_recovered";
    return new Response(
      JSON.stringify(
        createApiResponse(id, [
          {
            id: `msg_${id}`,
            type: "message",
            role: "assistant",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: requests.length === 1 ? "Image received." : "Recovered.",
                annotations: [],
              },
            ],
          },
        ]),
      ),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const firstResponse = await requestLlm(
      {
        text: "Remember this image",
        images: [{ image_url: "data:image/png;base64,LATER_CORRUPTED" }],
      },
      [],
      undefined,
      { context: { chatId: 1, messageId: 1 } },
    );
    const recoveredResponse = await requestLlm(
      "Continue the conversation",
      [],
      firstResponse.response_id,
      { context: { chatId: 1, messageId: 2 } },
    );

    strictEqual(recoveredResponse.response, "Recovered.");
    strictEqual(requests.length, 3);
    ok(JSON.stringify(requests[1]).includes("LATER_CORRUPTED"));
    ok(!JSON.stringify(requests[2]).includes("LATER_CORRUPTED"));
    ok(
      JSON.stringify(requests[2]).includes(
        "1 attached images were removed due to corrupted contents.",
      ),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("requestLlm retries empty responses twice before succeeding", async () => {
  setLlmDeploymentName("big", "test-model");
  let requestCount = 0;
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async () => {
    requestCount += 1;
    const body =
      requestCount <= 2
        ? createApiResponse(`resp_empty_${requestCount}`, [])
        : createApiResponse("resp_final", [
            {
              id: "msg_final",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [
                { type: "output_text", text: "Recovered.", annotations: [] },
              ],
            },
          ]);

    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  try {
    const response = await requestLlm("Try again", [], undefined, {
      context: { chatId: 1, messageId: 1 },
    });

    strictEqual(requestCount, 3);
    strictEqual(response.response_id, "resp_final");
    strictEqual(response.response, "Recovered.");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("requestLlm stops after three empty response attempts", async () => {
  setLlmDeploymentName("big", "test-model");
  let requestCount = 0;
  const telemetryEvents: LlmCallTelemetryPayload[] = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async () => {
    requestCount += 1;

    return new Response(
      JSON.stringify(createApiResponse(`resp_empty_${requestCount}`, [])),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  }) as unknown as typeof fetch;

  try {
    await assertRejects(
      () =>
        requestLlm("Keep trying", [], undefined, {
          context: { chatId: 1, messageId: 1 },
          telemetry: {
            chatType: "private",
            mode: "normal",
            emit: (payload) => telemetryEvents.push(payload),
          },
        }),
      Error,
      "LLM request failed after retries",
    );
    strictEqual(requestCount, 3);
    assertTelemetry(telemetryEvents, [
      {
        chat_type: "private",
        input_tokens: 30,
        cached_tokens: 6,
        output_tokens: 15,
        tools: [],
        mode: "normal",
        status: "failed",
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("failed tool follow-up preserves the complete context for the next turn", async () => {
  setLlmDeploymentName("big", "test-model");
  const requests: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  let resumeFromCheckpoint = false;

  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    requests.push((await request.json()) as Record<string, unknown>);

    let body: Record<string, unknown>;

    if (requests.length === 1) {
      body = createApiResponse("resp_context_before_error", [
        {
          id: "msg_context_before_error",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: "I will remember the pineapple.",
              annotations: [],
            },
          ],
        },
      ]);
    } else if (requests.length === 2) {
      body = createApiResponse("resp_tool_before_error", [
        {
          id: "fc_before_error",
          type: "function_call",
          call_id: "call_before_error",
          name: "set_reply_message_id",
          arguments: '{"message_id":42}',
          status: "completed",
        },
      ]);
    } else if (!resumeFromCheckpoint) {
      body = {
        ...createApiResponse("resp_failed_tool_follow_up", []),
        status: "failed",
        error: {
          code: "server_error",
          message: "Tool follow-up failed",
        },
      };
    } else {
      body = createApiResponse("resp_after_error", [
        {
          id: "msg_after_error",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: "The earlier context is still available.",
              annotations: [],
            },
          ],
        },
      ]);
    }

    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const firstResponse = await requestLlm(
      "Remember that the keyword is pineapple",
      [],
      undefined,
      { context: { chatId: 1, messageId: 1 } },
    );
    let failure: unknown;

    try {
      await requestLlm(
        "Reply to message 42",
        ["set_reply_message_id"],
        firstResponse.response_id,
        { context: { chatId: 1, messageId: 2 } },
      );
    } catch (error) {
      failure = error;
    }

    ok(failure instanceof LlmRequestError);
    ok(failure.lastResponseId?.startsWith("resp-local-"));

    resumeFromCheckpoint = true;
    const resumedResponse = await requestLlm(
      "What was the keyword?",
      [],
      failure.lastResponseId,
      { context: { chatId: 1, messageId: 3 } },
    );

    strictEqual(
      resumedResponse.response,
      "The earlier context is still available.",
    );

    const resumedInput = requests.at(-1)?.input as Array<
      Record<string, unknown>
    >;
    strictEqual(resumedInput.length, 9);
    ok(JSON.stringify(resumedInput).includes("pineapple"));
    ok(JSON.stringify(resumedInput).includes("Reply to message 42"));
    const toolOutput = resumedInput.find(
      (item) => item.type === "function_call_output",
    );
    strictEqual(toolOutput?.call_id, "call_before_error");
    ok(String(toolOutput?.output).includes('tool="set_reply_message_id"'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("generate_image caches media and returns reusable rich Markdown", async () => {
  setLlmDeploymentName("big", "test-model");
  const creditCharges: string[] = [];
  const database = await initDatabase()();
  setLlmDeploymentName("image_small", "test-image");
  const originalFetch = globalThis.fetch;
  const llmRequests: Array<Record<string, unknown>> = [];
  const telemetryEvents: LlmCallTelemetryPayload[] = [];
  let cachedPhotoInput: unknown;
  const api = {
    sendPhoto: async (chatId: number, input: unknown) => {
      strictEqual(chatId, -10042);
      cachedPhotoInput = input;
      return {
        photo: [
          { file_id: "generated-small", width: 90, height: 90 },
          { file_id: "generated-large", width: 1024, height: 1024 },
        ],
      };
    },
  } as unknown as Api;

  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    if (request.url.startsWith("data:"))
      return await originalFetch(input, init);

    if (request.url === "https://llm.test/v1/images/generations") {
      return new Response(
        JSON.stringify({
          data: [
            {
              b64_json: "AA==",
              revised_prompt: "A tiny generated test image",
            },
          ],
          usage: {
            input_tokens: 100,
            input_tokens_details: { cached_tokens: 40 },
            output_tokens: 200,
            total_tokens: 300,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    const payload = (await request.json()) as Record<string, unknown>;
    llmRequests.push(payload);

    if (llmRequests.length === 1) {
      return new Response(
        JSON.stringify(
          createApiResponse("resp_generate_image", [
            {
              id: "fc_generate_image",
              type: "function_call",
              call_id: "call_generate_image",
              name: "generate_image",
              arguments: '{"prompt":"Draw a tiny test image"}',
              status: "completed",
            },
          ]),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    const imageId = JSON.stringify(payload).match(/image_[a-f0-9]{32}/)?.[0];
    ok(imageId);

    return new Response(
      JSON.stringify(
        createApiResponse("resp_generated_image_final", [
          {
            id: "msg_generated_image_final",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: `Here it is.\n\n![](tg://photo?id=${imageId})`,
                annotations: [],
              },
            ],
          },
        ]),
      ),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const response = await requestLlm(
      "Generate an image",
      ["generate_image"],
      undefined,
      {
        chargeCredits: async (kind) => {
          creditCharges.push(kind);
        },
        api,
        database,
        context: { chatId: 1, messageId: 1 },
        telemetry: {
          chatType: "group",
          mode: "normal",
          emit: (payload) => telemetryEvents.push(payload),
        },
      },
    );

    deepStrictEqual(creditCharges, ["tool", "image_attempt"]);
    strictEqual(llmRequests.length, 2);
    ok(cachedPhotoInput instanceof InputFile);
    strictEqual(response.generatedImageIds.length, 1);
    strictEqual(
      response.response,
      `Here it is.\n\n![](tg://photo?id=${response.generatedImageIds[0]})`,
    );
    const storedImages = await database
      .selectFrom("images")
      .selectAll()
      .execute();
    strictEqual(storedImages.length, 1);
    strictEqual(storedImages[0].id, response.generatedImageIds[0]);
    strictEqual(storedImages[0].file_id, "generated-large");
    strictEqual(storedImages[0].media_type, "photo");
    ok(!Number.isNaN(Date.parse(storedImages[0].created_at)));
    assertTelemetry(telemetryEvents, [
      {
        chat_type: "group",
        input_tokens: 120,
        cached_tokens: 44,
        output_tokens: 210,
        tools: ["generate_image"],
        mode: "normal",
        status: "success",
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});

test("memory snapshots and memo events preserve replay prefixes across tools and restarts", async () => {
  setLlmDeploymentName("big", "test-model");
  const database = await initDatabase()();
  const { saveMemo, forgetMemo } = await import("./memos.ts");
  const {
    getLlmResponseMemory,
    getLlmResponseInputItems,
    saveLlmResponseInputItems,
  } = await import("./llm-chat-responses.ts");
  const old = await saveMemo(
    database,
    500,
    "normal",
    "chat",
    7,
    "Opening memory",
  );
  const originalFetch = globalThis.fetch;
  const requests: Array<{
    instructions: string;
    input: Array<Record<string, unknown>>;
  }> = [];
  globalThis.fetch = (async (input, init) => {
    requests.push(await new Request(input, init).json());
    const index = requests.length;
    const output: ResponseOutput[] =
      index === 1
        ? [
            {
              id: "fc_memory",
              type: "function_call",
              call_id: "call_memory",
              name: "remember",
              arguments: '{"memo":"Conversation memory","bucket":"chat"}',
              status: "completed",
            },
          ]
        : [
            {
              id: `msg_memory_${index}`,
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "Done", annotations: [] }],
            },
          ];
    return new Response(
      JSON.stringify(createApiResponse(`resp_memory_${index}`, output)),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  }) as typeof fetch;
  try {
    const options = {
      database,
      context: { chatId: 500, messageId: 10, userId: 7, userName: "Alice" },
    };
    const first = await requestLlm(
      "Remember something",
      ["remember"],
      undefined,
      options,
    );
    strictEqual(requests.length, 2);
    ok(String(requests[0].input[0].content).startsWith("<memory>"));
    ok(String(requests[0].input[0].content).includes("Opening memory"));
    ok(String(requests[0].input[1].content).startsWith("<events>"));
    ok(!requests[0].instructions.includes("<memory>" + "\n"));
    ok(!requests[0].instructions.includes("<metadata>"));
    ok(!requests[0].instructions.includes("https://t.me/c/500/"));
    deepStrictEqual(
      requests[1].input.slice(0, requests[0].input.length),
      requests[0].input,
    );
    const delta = String(requests[1].input.at(-1)?.content);
    ok(delta.includes("<events>"));
    ok(delta.includes('action="upsert"'));
    ok(delta.includes("Conversation memory"));
    ok(!delta.includes("Opening memory"));

    // Copy the persisted checkpoint to an uncached ID to exercise restart loading.
    ok(first.response_id);
    const savedInput = await getLlmResponseInputItems(
      database,
      first.response_id,
    );
    const savedMemory = await getLlmResponseMemory(database, first.response_id);
    ok(savedInput);
    ok(savedMemory);
    await saveLlmResponseInputItems(database, {
      responseId: "resp_memory_restart",
      inputItems: savedInput,
      memoryState: savedMemory,
    });
    await forgetMemo(database, 500, "normal", 7, old.id);
    const second = await requestLlm(
      "Continue",
      ["remember"],
      "resp_memory_restart",
      options,
    );
    deepStrictEqual(
      requests[2].input.slice(0, requests[1].input.length),
      requests[1].input,
    );
    const removal = requests[2].input.find((item) =>
      String(item.content).includes('action="remove"'),
    );
    ok(String(removal?.content).includes(`id="${old.id}"`));
    strictEqual(requests[2].instructions, requests[0].instructions);
    await requestLlm(
      "Continue again",
      ["remember"],
      second.response_id,
      options,
    );
    deepStrictEqual(
      requests[3].input.slice(0, requests[2].input.length),
      requests[2].input,
    );
    // No repeated memory snapshot or delta on an unchanged continuation.
    strictEqual(requests[3].input.length, requests[2].input.length + 3);
  } finally {
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});

test("memo events deactivate another speaker's memories and restore their scope on return", async () => {
  const { formatMemoryUpdate } = await import("./llm-memory.ts");
  const { saveMemo } = await import("./memos.ts");
  const database = await initDatabase()();
  try {
    const chatMemo = await saveMemo(
      database,
      501,
      "normal",
      "chat",
      7,
      "Shared fact",
    );
    const userMemo = await saveMemo(
      database,
      501,
      "normal",
      "user",
      7,
      'Alice prefers "tea"',
    );
    const alice = {
      agentId: "normal" as const,
      userId: 7,
      userName: "Alice",
      memos: [chatMemo, userMemo],
    };
    const bob = {
      agentId: "normal" as const,
      userId: 8,
      userName: "Bob",
      memos: [chatMemo],
    };
    strictEqual(formatMemoryUpdate(alice, structuredClone(alice)), undefined);
    const toBob = formatMemoryUpdate(alice, bob);
    ok(toBob?.includes(`<memo id="${userMemo.id}" action="remove" />`));
    ok(toBob?.includes('user_id="8"'));
    ok(!toBob?.includes("Shared fact"));
    const toAlice = formatMemoryUpdate(bob, alice);
    ok(
      toAlice?.includes(
        'action="upsert" bucket="user" agent="normal" user_id="7"',
      ),
    );
    ok(toAlice?.includes("&quot;tea&quot;"));
    ok(!toAlice?.includes("Shared fact"));
  } finally {
    await database.destroy();
  }
});

test("web search adds a surcharge and denied tools never execute", async () => {
  setLlmDeploymentName("big", "test-model");
  const originalFetch = globalThis.fetch;
  try {
    for (const denied of [false, true]) {
      let requests = 0;
      const charges: string[] = [];
      globalThis.fetch = (async (input, init) => {
        const request = new Request(input, init);
        strictEqual(new URL(request.url).pathname, "/v1/responses");
        requests++;
        return Response.json(
          createApiResponse(
            `credits_${requests}`,
            requests === 1
              ? [
                  {
                    id: "credit_tool",
                    type: "function_call",
                    call_id: "credit_call",
                    name: denied ? "set_reply_message_id" : "web_search",
                    arguments: denied ? '{"message_id":42}' : "{}",
                    status: "completed",
                  },
                ]
              : [
                  {
                    id: "credit_final",
                    type: "message",
                    role: "assistant",
                    status: "completed",
                    content: [
                      { type: "output_text", text: "Done.", annotations: [] },
                    ],
                  },
                ],
          ),
        );
      }) as typeof fetch;
      const result = await requestLlm(
        "Use the tool",
        [denied ? "set_reply_message_id" : "web_search"],
        undefined,
        {
          context: { chatId: 1, messageId: 1 },
          chargeCredits: async (kind) => {
            charges.push(kind);
            if (denied) throw new Error("No credits left");
          },
        },
      );
      deepStrictEqual(charges, denied ? ["tool"] : ["tool", "web_search"]);
      if (denied) {
        strictEqual(result.replyMessageId, undefined);
        ok(result.errors.length > 0);
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("troll requests load the current chat trolling mode, including follow-ups", async () => {
  const { trollAgent } = await import("./agents/index.ts");
  const { setTrollingMode } = await import("./trolling-mode.ts");
  const database = await initDatabase()();
  const originalFetch = globalThis.fetch;
  const requests: Array<Record<string, unknown>> = [];
  setLlmDeploymentName("openminded", "test-troll-model");
  globalThis.fetch = (async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return new Response(
      JSON.stringify(
        createApiResponse(`resp_mode_${requests.length}`, [
          {
            id: `msg_mode_${requests.length}`,
            type: "message",
            role: "assistant",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: "A topical quip.",
                annotations: [],
              },
            ],
          },
        ]),
      ),
      { headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  try {
    const call = (chatId: number, responseId?: string) =>
      requestLlm(
        "Make a joke about this typo",
        [],
        responseId,
        { database, context: { chatId, messageId: 1 }, agentId: "troll" },
        trollAgent.buildInstructions(chatId),
        trollAgent.MODEL,
      );
    const first = await call(500);
    ok(
      String(requests[0].instructions).includes(
        "This chat's trolling mode is clean.",
      ),
    );
    await setTrollingMode(database, 500, "mild");
    const second = await call(500, first.response_id);
    ok(
      String(requests[1].instructions).includes(
        "This chat's trolling mode is mild.",
      ),
    );
    await call(501);
    ok(
      String(requests[2].instructions).includes(
        "This chat's trolling mode is clean.",
      ),
    );
    await setTrollingMode(database, 500, "clean");
    await call(500, second.response_id);
    ok(
      String(requests[3].instructions).includes(
        "This chat's trolling mode is clean.",
      ),
    );
    await assertRejects(
      () =>
        requestLlm(
          "hello",
          [],
          undefined,
          { agentId: "troll" },
          "troll",
          trollAgent.MODEL,
        ),
      /require a database and chatId/,
    );
    await setTrollingMode(database, 500, "aggressive");
    await call(500, second.response_id);
    ok(
      String(requests[4].instructions).includes(
        "This chat's trolling mode is aggressive.",
      ),
    );
    ok(String(requests[4].instructions).includes("crude, profane, chaotic"));
    strictEqual(requests.length, 5);
  } finally {
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});

test("trolling migration upgrades existing rows without changing state", async () => {
  const { migrateTrolling } = await import("./trolling.ts");
  const { setTrollingMode } = await import("./trolling-mode.ts");
  const { sql } = await import("kysely");
  const database = await initDatabase()();
  try {
    await database.schema
      .alterTable("chat_trolling")
      .dropColumn("trolling_mode")
      .execute();
    // Simulate the previous schema with a disabled chat and an in-progress counter.
    await sql`insert into chat_trolling (chat_id, message_count, interval_message_count, enabled) values (500, 42, 137, 0)`.execute(
      database,
    );
    await migrateTrolling(database);
    await migrateTrolling(database);
    const columns = (await database.introspection.getTables()).find(
      (table) => table.name === "chat_trolling",
    )?.columns;
    ok(columns?.some((column) => column.name === "trolling_mode"));
    deepStrictEqual(
      await database
        .selectFrom("chat_trolling")
        .selectAll()
        .where("chat_id", "=", 500)
        .executeTakeFirst(),
      {
        chat_id: 500,
        message_count: 42,
        interval_message_count: 137,
        enabled: 0,
        trolling_mode: "clean",
      },
    );
    await setTrollingMode(database, 500, "mild");
    await migrateTrolling(database);
    const row = await database
      .selectFrom("chat_trolling")
      .selectAll()
      .where("chat_id", "=", 500)
      .executeTakeFirstOrThrow();
    strictEqual(row.message_count, 42);
    strictEqual(row.interval_message_count, 137);
    strictEqual(row.enabled, 0);
    strictEqual(row.trolling_mode, "mild");
  } finally {
    await database.destroy();
  }
});

test("two-mode trolling preferences migrate once to mild and clean", async () => {
  const { migrateTrolling } = await import("./trolling.ts");
  const { getTrollingMode, setTrollingMode } = await import(
    "./trolling-mode.ts"
  );
  const { sql } = await import("kysely");
  const database = await initDatabase()();
  try {
    await database.schema
      .alterTable("chat_trolling")
      .dropColumn("trolling_mode")
      .execute();
    await database.schema
      .alterTable("chat_trolling")
      .addColumn("allow_insults", "integer", (column) =>
        column.notNull().defaultTo(0),
      )
      .execute();
    await sql`insert into chat_trolling (chat_id, message_count, interval_message_count, enabled, allow_insults) values (500, 42, 137, 0, 1), (501, 7, 100, 1, 0)`.execute(
      database,
    );
    await migrateTrolling(database);
    strictEqual(await getTrollingMode(database, 500), "mild");
    strictEqual(await getTrollingMode(database, 501), "clean");
    await setTrollingMode(database, 500, "aggressive");
    await migrateTrolling(database);
    strictEqual(await getTrollingMode(database, 500), "aggressive");
    const row = await database
      .selectFrom("chat_trolling")
      .select(["message_count", "interval_message_count", "enabled"])
      .where("chat_id", "=", 500)
      .executeTakeFirstOrThrow();
    deepStrictEqual(row, {
      message_count: 42,
      interval_message_count: 137,
      enabled: 0,
    });
  } finally {
    await database.destroy();
  }
});

test("trolling validation requires a configured judge before making a request", async () => {
  const { requestTrollingValidation } = await import("./llm.ts");
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (() => {
    requests++;
    throw new Error("Unexpected HTTP request");
  }) as unknown as typeof fetch;
  setLlmDeploymentName("judge", "");
  try {
    await assertRejects(
      () =>
        requestTrollingValidation({
          messages: [],
          candidate: "A quip",
          mode: "clean",
        }),
      /Admin must run \/model judge/,
    );
    strictEqual(requests, 0);
  } finally {
    setLlmDeploymentName("judge", "test-judge");
    globalThis.fetch = originalFetch;
  }
});

test("trolling validation uses global judge effort and strict boolean structured output", async () => {
  const { requestTrollingValidation } = await import("./llm.ts");
  const database = await initDatabase()();
  const originalFetch = globalThis.fetch;
  const input = {
    messages: ["<message>context</message>"],
    candidate: "A topical quip.",
    mode: "clean" as const,
  };
  let requests = 0;
  let expectedEffort = "high";
  let output = '{"valid":true}';
  globalThis.fetch = (async (_input, init) => {
    requests++;
    const body = JSON.parse(String(init?.body));
    strictEqual(body.model, "test-judge");
    deepStrictEqual(body.reasoning, { effort: expectedEffort });
    strictEqual(body.store, false);
    strictEqual(body.previous_response_id, undefined);
    strictEqual(body.tools, undefined);
    deepStrictEqual(JSON.parse(body.input[0].content), {
      messages: input.messages,
      candidate: input.candidate,
    });
    ok(body.instructions.includes("This chat's trolling mode is clean."));
    ok(!/\b(aggressive|mild|clean)\s+permits/.test(body.instructions));
    deepStrictEqual(body.text.format, {
      type: "json_schema",
      name: "trolling_validation",
      strict: true,
      schema: {
        type: "object",
        properties: { valid: { type: "boolean" } },
        required: ["valid"],
        additionalProperties: false,
      },
    });
    return new Response(
      JSON.stringify(
        createApiResponse("resp_review", [
          {
            id: "msg_review",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: output, annotations: [] }],
          },
        ]),
      ),
      { headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  try {
    deepStrictEqual(await requestTrollingValidation(input, { database }), {
      valid: true,
    });
    await database
      .insertInto("llm_settings")
      .values({ key: "reasoning", value: "medium" })
      .execute();
    expectedEffort = "medium";
    output = '{"valid":false}';
    deepStrictEqual(await requestTrollingValidation(input, { database }), {
      valid: false,
    });
    for (const invalid of [
      '{"valid":"false"}',
      '{"valid":true,"extra":1}',
      "{}",
      "[]",
      "not JSON",
      "",
    ]) {
      output = invalid;
      await assertRejects(
        () => requestTrollingValidation(input, { database }),
        /Trolling validation/,
      );
    }
    strictEqual(requests, 8);
  } finally {
    globalThis.fetch = originalFetch;
    await database.destroy();
  }
});

test("trolling validation telemetry tracks verdicts, response failures and API failures", async () => {
  const { requestTrollingValidation } = await import("./llm.ts");
  const originalFetch = globalThis.fetch;
  const input = {
    messages: ["context"],
    candidate: "A topical quip.",
    mode: "clean" as const,
  };
  const events: LlmCallTelemetryPayload[] = [];
  const respond = (text: string) =>
    createApiResponse("resp_review", [
      {
        id: "msg_review",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ]);
  const fullUsage = { input_tokens: 10, cached_tokens: 2, output_tokens: 5 };
  const cases = [
    {
      name: "approval",
      response: respond('{"valid":true}'),
      valid: true,
      usage: fullUsage,
    },
    {
      name: "rejection",
      response: respond('{"valid":false}'),
      valid: false,
      usage: fullUsage,
    },
    {
      name: "invalid JSON",
      response: respond("not JSON"),
      error: /invalid JSON/,
      usage: fullUsage,
    },
    {
      name: "invalid verdict",
      response: respond('{"valid":"true"}'),
      error: /exactly/,
      usage: fullUsage,
    },
    {
      name: "refusal",
      response: {
        ...respond(""),
        output: [
          {
            type: "message",
            content: [{ type: "refusal", refusal: "No" }],
          },
        ],
      },
      error: /refused/,
      usage: fullUsage,
    },
    {
      name: "incomplete response",
      response: { ...respond('{"valid":true}'), status: "incomplete" },
      error: /did not complete/,
      usage: fullUsage,
    },
    {
      name: "failed response",
      response: {
        ...respond(""),
        status: "failed",
        error: { code: "server_error", message: "Review failed" },
      },
      error: /Trolling validation failed/,
      usage: fullUsage,
    },
    {
      name: "missing usage",
      response: { ...respond('{"valid":true}'), usage: undefined },
      valid: true,
      usage: { input_tokens: 0, cached_tokens: 0, output_tokens: 0 },
    },
    {
      name: "missing cached usage",
      response: {
        ...respond('{"valid":true}'),
        usage: { input_tokens: 10, output_tokens: 5 },
      },
      valid: true,
      usage: { ...fullUsage, cached_tokens: 0 },
    },
    {
      name: "API failure",
      response: {
        error: { message: "API failed", type: "invalid_request_error" },
      },
      httpStatus: 400,
      error: /API failed/,
      usage: { input_tokens: 0, cached_tokens: 0, output_tokens: 0 },
    },
  ];
  try {
    for (const test of cases) {
      await step(test.name, async () => {
        events.length = 0;
        globalThis.fetch = (() =>
          Promise.resolve(
            Response.json(test.response, { status: test.httpStatus ?? 200 }),
          )) as unknown as typeof fetch;
        const options = {
          telemetry: {
            chatType: "group" as const,
            mode: "normal" as const,
            emit: (payload: LlmCallTelemetryPayload) => events.push(payload),
          },
        };
        if (test.error) {
          await assertRejects(
            () => requestTrollingValidation(input, options),
            test.error,
          );
        } else {
          deepStrictEqual(await requestTrollingValidation(input, options), {
            valid: test.valid,
          });
        }
        assertTelemetry(events, [
          {
            chat_type: "group",
            ...test.usage,
            tools: [],
            mode: "normal",
            status: test.error ? "failed" : "success",
          },
        ]);
      });
    }
    await step(
      "telemetry failures preserve the verdict and original error",
      async () => {
        const options = {
          telemetry: {
            chatType: "private" as const,
            mode: "normal" as const,
            emit: () => {
              throw new Error("Telemetry unavailable");
            },
          },
        };
        globalThis.fetch = (() =>
          Promise.resolve(
            Response.json(respond('{"valid":false}')),
          )) as unknown as typeof fetch;
        deepStrictEqual(await requestTrollingValidation(input, options), {
          valid: false,
        });
        globalThis.fetch = (() =>
          Promise.resolve(
            Response.json(respond("not JSON")),
          )) as unknown as typeof fetch;
        await assertRejects(
          () => requestTrollingValidation(input, options),
          /invalid JSON/,
        );
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("periodic trolling delivers to the selected context message or without a reply", async () => {
  const { preparePeriodicTroll } = await import("./trolling.ts");
  const { setMessageInterval } = await import("./message-intervals.ts");
  const maybeSendPeriodicTroll = async (
    ...args: Parameters<typeof preparePeriodicTroll>
  ) => await (await preparePeriodicTroll(...args))?.();
  const { getLlmDeployment } = await import("./llm-deployments.ts");
  const database = await initDatabase()();
  const originalFetch = globalThis.fetch;
  const originalModel = getLlmDeployment("openminded").deploymentName;
  const candidate = "A specific topical quip.";
  const sent: Array<{ text: string; options: Record<string, unknown> }> = [];
  const reactions: unknown[][] = [];
  let selectedId: number | null | undefined;
  let ignore = false;
  let like = false;
  let approved = true;
  let validations = 0;
  const ctx = {
    database,
    chat: { id: -100, type: "supergroup" },
    telemetry: { event: () => {} },
    api: {
      setMessageReaction: (...args: unknown[]) => {
        reactions.push(args);
        return Promise.resolve(true);
      },
    },
    reply: (text: string, options: Record<string, unknown>) => {
      sent.push({ text, options });
      return Promise.resolve();
    },
  } as unknown as import("../bot.ts").Context;
  const respond = (id: string, output: ResponseOutput[]) =>
    Response.json(createApiResponse(id, output));
  const textOutput = (text: string): ResponseOutput[] => [
    {
      id: "msg_reply",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    },
  ];
  globalThis.fetch = (async (url, init) => {
    const request = new Request(url, init);
    if (new URL(request.url).hostname === "qdrant.test") {
      if (!request.url.endsWith("/points/scroll")) {
        return Response.json({ result: { payload_schema: {} } });
      }
      const body = await request.json();
      ok(
        body.filter.must.some(
          (filter: Record<string, unknown>) =>
            filter.key === "thread_id" &&
            (filter.match as { value: number }).value === 7,
        ),
      );
      return Response.json({
        result: {
          points: [1, 2].map((id) => ({
            id: String(id),
            payload: {
              text: id === 1 ? "Earlier claim" : "Trigger message",
              date: "2026-10-02",
              date_timestamp: id,
              sender_name: id === 1 ? "Earlier user" : "Trigger user",
              sender_id: id,
              chat_id: -100,
              thread_id: 7,
              message_id: id,
            },
          })),
        },
      });
    }
    const body = await request.json();
    if (body.model === "test-troll-reply-model") {
      deepStrictEqual(
        body.tools.map((tool: { name: string }) => tool.name),
        ["set_reply_message_id", "like", "ignore"],
      );
      const result = body.input.find(
        (item: { type: string }) => item.type === "function_call_output",
      );
      if (like && !result) {
        return respond("resp_troll_like", [
          {
            id: "tool_troll_like",
            type: "function_call",
            call_id: "call_troll_like",
            name: "like",
            arguments: "{}",
            status: "completed",
          },
        ]);
      }
      if (ignore) {
        if (like) ok(result.output.includes('{"liked":true}'));
        return respond("resp_troll_ignore", [
          {
            id: "tool_troll_ignore",
            type: "function_call",
            call_id: "call_troll_ignore",
            name: "ignore",
            arguments: "{}",
            status: "completed",
          },
        ]);
      }
      if (selectedId !== undefined && !result) {
        return respond("resp_select", [
          {
            id: "tool_select",
            type: "function_call",
            call_id: "call_select",
            name: "set_reply_message_id",
            arguments: JSON.stringify({ message_id: selectedId }),
            status: "completed",
          },
        ]);
      }
      if (selectedId !== undefined) {
        ok(
          result.output.includes(
            JSON.stringify({ reply_message_id: selectedId }),
          ),
        );
      }
      return respond("resp_final", textOutput(candidate));
    }
    strictEqual(body.model, "test-judge");
    validations++;
    const input = JSON.parse(body.input[0].content);
    strictEqual(
      input.reply_message_id,
      selectedId === undefined ? 2 : selectedId,
    );
    strictEqual(input.candidate, candidate);
    ok(input.messages[0].includes('id="1"'));
    return respond(
      "resp_review",
      textOutput(JSON.stringify({ valid: approved })),
    );
  }) as typeof fetch;
  try {
    setLlmDeploymentName("openminded", "test-troll-reply-model");
    for (const test of [
      { name: "earlier participant", id: 1, replyId: 1 },
      { name: "explicit trigger", id: 2, replyId: 2 },
      { name: "default trigger", id: undefined, replyId: 2 },
      { name: "shared situation", id: null, replyId: null },
      { name: "unknown message is not sent", id: 99, skip: true },
      { name: "ignored turn only reacts", id: undefined, ignore: true },
      {
        name: "like followed by ignore only gives a thumbs-up",
        id: undefined,
        like: true,
        ignore: true,
      },
      { name: "rejected earlier reply is not sent", id: 1, rejected: true },
    ]) {
      await step(test.name, async () => {
        selectedId = test.id;
        ignore = test.ignore === true;
        like = test.like === true;
        approved = !test.rejected;
        validations = 0;
        sent.length = 0;
        await setMessageInterval(database, "trolling", -100, 1);
        await maybeSendPeriodicTroll(
          ctx,
          {
            message_id: 2,
            message_thread_id: 7,
            is_topic_message: true,
            chat: { type: "supergroup", is_forum: true },
          },
          { id: 2, first_name: "Trigger user" },
          -100,
        );
        deepStrictEqual(
          reactions.splice(0),
          ignore
            ? [[-100, 2, [{ type: "emoji", emoji: like ? "👍" : "👌" }]]]
            : [],
        );
        strictEqual(validations, test.skip || ignore ? 0 : 1);
        if (test.skip || test.rejected || ignore) {
          deepStrictEqual(sent, []);
          return;
        }
        deepStrictEqual(sent, [
          {
            text: candidate,
            options: {
              link_preview_options: { is_disabled: true },
              message_thread_id: 7,
              ...(test.replyId === null
                ? {}
                : { reply_parameters: { message_id: test.replyId } }),
            },
          },
        ]);
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
    setLlmDeploymentName("openminded", originalModel);
    await database.destroy();
  }
});

test("periodic trolling always generates at its interval and sends only approved replies", async () => {
  const { preparePeriodicTroll } = await import("./trolling.ts");
  const { setMessageInterval } = await import("./message-intervals.ts");
  const maybeSendPeriodicTroll = async (
    ...args: Parameters<typeof preparePeriodicTroll>
  ) => await (await preparePeriodicTroll(...args))?.();
  const { getUsageStatus } = await import("./usage.ts");
  const database = await initDatabase()();
  const originalFetch = globalThis.fetch;
  const originalRandom = Math.random;
  const sent: string[] = [];
  const telemetryEvents: LlmCallTelemetryPayload[] = [];
  let generations = 0;
  let validations = 0;
  let verdict = '{"valid":false}';
  let messageId = 0;
  const candidate = "A specific topical quip.";
  const ctx = {
    database,
    chat: { id: -100, type: "supergroup" },
    telemetry: {
      event: (name: string, payload: LlmCallTelemetryPayload) => {
        if (name === "llm_call") telemetryEvents.push(payload);
      },
    },
    reply: (text: string) => {
      sent.push(text);
      return Promise.resolve();
    },
  } as unknown as import("../bot.ts").Context;
  const respond = (text: string) =>
    Response.json(
      createApiResponse("resp_periodic", [
        {
          id: "msg_periodic",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text, annotations: [] }],
        },
      ]),
    );
  globalThis.fetch = (async (url, init) => {
    const request = new Request(url, init);
    if (new URL(request.url).hostname === "qdrant.test") {
      if (request.url.endsWith("/points/scroll")) {
        return Response.json({
          result: {
            points: [
              {
                id: "last",
                payload: {
                  text: "A concrete chat message",
                  date: "2026-10-01",
                  date_timestamp: 1,
                  sender_name: "User",
                  sender_id: 2,
                  chat_id: -100,
                  message_id: messageId,
                },
              },
            ],
          },
        });
      }
      return Response.json({ result: { payload_schema: {} } });
    }
    const body = await request.json();
    if (body.model === "test-troll-model") {
      generations++;
      return respond(candidate);
    }
    strictEqual(body.model, "test-judge");
    validations++;
    const input = JSON.parse(body.input[0].content);
    strictEqual(input.candidate, candidate);
    strictEqual(input.mode, undefined);
    ok(body.instructions.includes("This chat's trolling mode is clean."));
    ok(input.messages.at(-1).includes("A concrete chat message"));
    return respond(verdict);
  }) as typeof fetch;
  Math.random = () => 1; // The old 25% trigger would suppress all these replies.
  try {
    setLlmDeploymentName("openminded", "test-troll-model");
    await setMessageInterval(database, "trolling", -100, 2);
    const receive = () =>
      maybeSendPeriodicTroll(
        ctx,
        { message_id: ++messageId },
        {
          id: 2,
          first_name: "User",
        },
        -100,
      );
    await receive();
    strictEqual(generations, 0);
    await receive();
    deepStrictEqual([generations, validations, sent.length], [1, 1, 0]);
    deepStrictEqual(
      telemetryEvents.map((event) => event.status),
      ["success", "success"],
    );
    verdict = '{"valid":true}';
    await receive();
    await receive();
    deepStrictEqual([generations, validations, sent.length], [2, 2, 1]);
    strictEqual(sent[0], candidate);
    verdict = '{"valid":"true"}';
    await receive();
    await assertRejects(receive, /Trolling validation/);
    deepStrictEqual([generations, validations, sent.length], [3, 3, 1]);
    deepStrictEqual(
      telemetryEvents.map((event) => event.status),
      ["success", "success", "success", "success", "success", "failed"],
    );
    const { used } = await getUsageStatus(database, -100);
    const { countTextTokens, TOKENS_PER_CREDIT } = await import(
      "./text-tokens.ts"
    );
    strictEqual(used, 3 + (3 * countTextTokens(candidate)) / TOKENS_PER_CREDIT);
    await database
      .insertInto("credit_limits")
      .values({
        chat_id: -100,
        quota: 0,
        unlimited: 0,
      })
      .execute();
    await receive();
    await receive();
    deepStrictEqual([generations, validations, sent.length], [3, 3, 1]);
    strictEqual(telemetryEvents.length, 6);
    for (const event of telemetryEvents) {
      assertTelemetry(
        [event],
        [
          {
            chat_type: "group",
            input_tokens: 10,
            cached_tokens: 2,
            output_tokens: 5,
            tools: [],
            mode: "normal",
            status: event.status,
          },
        ],
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
    Math.random = originalRandom;
    await database.destroy();
  }
});

test("Azure progress segments keep their own tools; timing spans the complete tool loop", async () => {
  const originalFetch = globalThis.fetch;
  const originalNow = performance.now;
  let now = 0;
  performance.now = () => now;
  const progress: Array<{ text?: string; tools: string[] }> = [];
  const events: LlmCallTelemetryPayload[] = [];
  let calls = 0;
  const message = (id: string, text: string): ResponseOutput => ({
    id,
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  });
  const tool = (id: string): ResponseOutput => ({
    id,
    type: "function_call",
    call_id: id,
    name: "set_reply_message_id",
    arguments: '{"message_id":42}',
    status: "completed",
  });
  try {
    globalThis.fetch = (() => {
      calls++;
      now = [2500, 7000, 12000][calls - 1];
      const output =
        calls === 1
          ? [
              message("intro", "Found relevant articles."),
              tool("reply1"),
              tool("reply1b"),
              message("checking", "I'll check sources."),
              tool("reply2"),
              message("writing", "Got it. Writing final response."),
            ]
          : calls === 2
            ? [tool("reply3")]
            : [message("final", "Here is the answer.")];
      return Promise.resolve(
        Response.json(createApiResponse(`progress_${calls}`, output)),
      );
    }) as unknown as typeof fetch;
    const result = await requestLlm(
      "Help",
      ["set_reply_message_id"],
      undefined,
      {
        context: { chatId: 1, messageId: 1 },
        onProgress: (update) => {
          if (update.segments) progress.push(...update.segments);
        },
        telemetry: {
          chatType: "private",
          mode: "normal",
          emit: (event) => events.push(event),
        },
      },
    );
    deepStrictEqual(progress, [
      {
        text: "Found relevant articles.",
        tools: ["set_reply_message_id", "set_reply_message_id"],
      },
      { text: "I'll check sources.", tools: ["set_reply_message_id"] },
      { text: "Got it. Writing final response.", tools: [] },
      { tools: ["set_reply_message_id"] },
    ]);
    strictEqual(result.response, "Here is the answer.");
    deepStrictEqual(result.tools, ["set_reply_message_id"]);
    strictEqual(result.tool_call_count, 4);
    strictEqual(events.length, 1);
    strictEqual(events[0].duration_ms, 12000);
    deepStrictEqual(events[0].progress_intervals_ms, [2500, 4500]);
    strictEqual(events[0].progress_count, 2);
    strictEqual(events[0].progress_total_ms, 7000);
    strictEqual(events[0].progress_median_ms, 3500);
    strictEqual(events[0].progress_min_ms, 2500);
    strictEqual(events[0].progress_max_ms, 4500);
  } finally {
    globalThis.fetch = originalFetch;
    performance.now = originalNow;
  }
});

test("phase-labelled Azure commentary is progress, final text excludes it, and replay preserves phases", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ input: Array<{ phase?: string }> }> = [];
  const segments: Array<{ text?: string; tools: string[] }> = [];
  try {
    globalThis.fetch = ((_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return Promise.resolve(
        Response.json(
          createApiResponse(`phase_${requests.length}`, [
            {
              id: "commentary",
              type: "message",
              role: "assistant",
              phase: "commentary",
              status: "completed",
              content: [
                {
                  type: "output_text",
                  text: "Writing the answer.",
                  annotations: [],
                },
              ],
            },
            {
              id: "final",
              type: "message",
              role: "assistant",
              phase: "final_answer",
              status: "completed",
              content: [
                { type: "output_text", text: "The answer.", annotations: [] },
              ],
            },
          ]),
        ),
      );
    }) as typeof fetch;
    const options = {
      context: { chatId: 1, messageId: 1 },
      onProgress: (update: import("./llm.ts").LlmProgress) => {
        if (update.segments) segments.push(...update.segments);
      },
    };
    const first = await requestLlm("Help", [], undefined, options);
    strictEqual(first.response, "The answer.");
    deepStrictEqual(segments, [{ text: "Writing the answer.", tools: [] }]);
    await requestLlm("Continue", [], first.response_id, options);
    deepStrictEqual(
      requests[1].input.flatMap((item) => (item.phase ? [item.phase] : [])),
      ["commentary", "final_answer"],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
