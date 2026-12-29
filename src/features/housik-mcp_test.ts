import { test } from "bun:test";
import { deepStrictEqual, match, ok, strictEqual } from "node:assert";
import { I18n } from "@grammyjs/i18n";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { Bot } from "grammy";
import type { Context } from "../bot.ts";

for (const [key, value] of Object.entries({
  BOT_TOKEN: "test",
  ADMIN_ID: "1",
  MEDIA_CACHE_CHAT_ID: "-10042",
  SQLITE_PATH: ":memory:",
  LLM_BASE_URL: "https://llm.test/v1",
  LLM_API_KEY: "test",
  LLM_STREAMING: "false",
  KEENABLE_API_KEY: "test",
  CLOUDFLARE_ACCOUNT_ID: "test-account",
  CLOUDFLARE_API_TOKEN: "test-cf-token",
  QDRANT_URL: "https://qdrant.test",
}))
  Bun.env[key] = value;

test("Housik /trips ephemeral toggles, strict user/trip binding, image forwarding, and graceful outage", async () => {
  let httpRequests = 0;
  let serverDown = false;
  const toolCalls: Array<{ name: string; arguments: Record<string, unknown> }> =
    [];

  const tripsByUser: Record<
    number,
    Array<{
      id: string;
      name: string;
      house: string;
      start: string;
      departure: string;
      nights: number;
      currency: string;
      people_count: number;
      total_czk: number;
      my_net_czk: number;
      role: "owner" | "guest";
      my_member_id: string;
    }>
  > = {
    10: [
      {
        id: "trip-alp",
        name: "Alps 2026",
        house: "Chalet",
        start: "2026-12-10",
        departure: "2026-12-13",
        nights: 3,
        currency: "CZK",
        people_count: 3,
        total_czk: 900,
        my_net_czk: 600,
        role: "owner",
        my_member_id: "m-10",
      },
      {
        id: "trip-priv",
        name: "Secret Cabin",
        house: "Cabin",
        start: "2026-12-20",
        departure: "2026-12-22",
        nights: 2,
        currency: "CZK",
        people_count: 1,
        total_czk: 0,
        my_net_czk: 0,
        role: "owner",
        my_member_id: "m-10p",
      },
    ],
    20: [],
  };

  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      httpRequests++;
      if (serverDown) return new Response("Unavailable", { status: 503 });
      const server = new Server(
        { name: "Housik test", version: "1.0.0" },
        {
          capabilities: { tools: {} },
          instructions: "Housik test instructions.",
        },
      );
      server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: [
          {
            name: "list_trips",
            description: "List accessible trips",
            inputSchema: {
              type: "object",
              properties: {
                telegramUserId: { type: "integer" },
                allowedTripIds: { type: "array", items: { type: "string" } },
              },
              required: ["telegramUserId"],
            },
          },
          {
            name: "list_receipts",
            description: "Inspect receipts",
            inputSchema: {
              type: "object",
              properties: {
                telegramUserId: { type: "integer" },
                allowedTripIds: { type: "array", items: { type: "string" } },
                tripId: { type: "string" },
                includeImage: { type: "boolean" },
              },
              required: ["telegramUserId"],
            },
          },
          {
            name: "set_shopping_item_image",
            description: "Upload or clear a custom picture for a shopping item",
            inputSchema: {
              type: "object",
              properties: {
                telegramUserId: { type: "integer" },
                allowedTripIds: { type: "array", items: { type: "string" } },
                tripId: { type: "string" },
                itemId: { type: "string" },
                imageBase64: { type: "string" },
                clear: { type: "boolean" },
              },
              required: ["telegramUserId", "itemId"],
            },
          },
        ],
      }));
      server.setRequestHandler(CallToolRequestSchema, (req) => {
        const args = (req.params.arguments ?? {}) as Record<string, unknown>;
        toolCalls.push({ name: req.params.name, arguments: args });
        const uid = Number(args.telegramUserId);
        if (req.params.name === "list_trips") {
          if (!(uid in tripsByUser)) {
            return {
              content: [{ type: "text", text: '{"linked":false,"trips":[]}' }],
              structuredContent: { linked: false, trips: [] },
            };
          }
          const allowed = Array.isArray(args.allowedTripIds)
            ? (args.allowedTripIds as string[])
            : undefined;
          const trips = tripsByUser[uid].filter(
            (trip) => !allowed || allowed.includes(trip.id),
          );
          return {
            content: [
              { type: "text", text: JSON.stringify({ linked: true, trips }) },
            ],
            structuredContent: { linked: true, trips },
          };
        }
        if (req.params.name === "set_shopping_item_image") {
          const itemId = String(args.itemId ?? "");
          const imageUrl = args.clear
            ? ""
            : `/trip/trip-alp/food-image/${itemId}`;
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ id: itemId, image_url: imageUrl }),
              },
            ],
            structuredContent: { id: itemId, image_url: imageUrl },
          };
        }
        return {
          content: [
            { type: "text", text: '{"receipt":{"id":"r1"}}' },
            ...(args.includeImage
              ? [
                  {
                    type: "image" as const,
                    data: "iVBORw0KGgo=",
                    mimeType: "image/png",
                  },
                ]
              : []),
          ],
          structuredContent: { receipt: { id: "r1" } },
        };
      });
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      try {
        await server.connect(transport);
        return await transport.handleRequest(request);
      } finally {
        await server.close();
      }
    },
  });

  Bun.env.HOUSIK_MCP_URL = `http://127.0.0.1:${http.port}/mcp`;
  Bun.env.HOUSIK_WEB_URL = "https://housik.example.test";

  const { initDatabase } = await import("./database.ts");
  const { connectHousikMcp, getEnabledHousikTripIds, setHousikTripEnabled } =
    await import("./housik-mcp.ts");
  const { saveImageFileId } = await import("./images.ts");
  const { tripsComposer } = await import("./trips.ts");
  const { requestLlm } = await import("./llm.ts");
  const { setLlmDeploymentName } = await import("./llm-deployments.ts");

  const database = await initDatabase()();
  const originalFetch = globalThis.fetch;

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
  const botCalls: Array<{ method: string; payload: Record<string, unknown> }> =
    [];
  bot.api.config.use((_prev, method, payload) => {
    botCalls.push({ method, payload: payload as Record<string, unknown> });
    return Promise.resolve({ ok: true, result: true }) as ReturnType<
      typeof _prev
    >;
  });
  bot.use((ctx, next) => {
    ctx.database = database;
    return next();
  });
  bot.use(new I18n<Context>({ directory: "locales", defaultLocale: "en" }));
  bot.use(tripsComposer);

  const groupChat = {
    id: -100,
    type: "supergroup" as const,
    title: "Trip chat",
  };
  let updateId = 0;

  const runCommand = async (userId: number, chat = groupChat) => {
    botCalls.length = 0;
    await bot.handleUpdate({
      update_id: ++updateId,
      message: {
        message_id: 0,
        ephemeral_message_id: 55,
        date: 1,
        chat,
        from: { id: userId, is_bot: false, first_name: "User" },
        text: "/trips",
        entities: [{ type: "bot_command", offset: 0, length: 6 }],
      } as never,
    });
  };

  const clickButton = async (data: string, userId: number) => {
    botCalls.length = 0;
    await bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: String(updateId),
        from: { id: userId, is_bot: false, first_name: "User" },
        chat_instance: "test",
        data,
        message: {
          message_id: 0,
          ephemeral_message_id: 56,
          receiver_user: { id: userId, is_bot: false, first_name: "User" },
          date: 1,
          chat: groupChat,
          text: "trips",
        } as never,
      },
    });
  };

  try {
    // 1. Unlinked user sees sign-in prompt with link.
    await runCommand(999);
    const unlinkedReply = botCalls.find(
      (call) => call.method === "sendRichMessage",
    );
    ok(unlinkedReply);
    match(
      String((unlinkedReply.payload.rich_message as { html: string }).html),
      /https:\/\/housik\.example\.test/,
    );
    deepStrictEqual(unlinkedReply.payload.ephemeral_message_parameters, {
      receiver_user_id: 999,
    });

    // 2. Linked user with 0 trips sees empty prompt.
    await runCommand(20);
    const emptyReply = botCalls.find(
      (call) => call.method === "sendRichMessage",
    );
    ok(emptyReply);
    match(
      String((emptyReply.payload.rich_message as { html: string }).html),
      /don't have any Housik trips/i,
    );

    // 3. Linked user with trips sees toggle buttons styled like /settings.
    await runCommand(10);
    const listReply = botCalls.find(
      (call) => call.method === "sendRichMessage",
    );
    ok(listReply);
    const listHtml = String(
      (listReply.payload.rich_message as { html: string }).html,
    );
    match(listHtml, /Alps 2026/);
    match(listHtml, /Secret Cabin/);
    match(listHtml, /style="danger"/);
    const firstCallbackMatch = listHtml.match(/data="(tr:10:[a-f0-9]{16}:1)"/);
    ok(firstCallbackMatch);

    // 4. Another user clicking user 10's button is blocked.
    await clickButton(firstCallbackMatch[1], 20);
    const alertCall = botCalls.find(
      (call) => call.method === "answerCallbackQuery",
    );
    ok(alertCall);
    strictEqual(alertCall.payload.show_alert, true);
    deepStrictEqual(await getEnabledHousikTripIds(database, -100), []);

    // 5. User 10 clicks button -> enables Alps 2026 and edits ephemeral message to green Enabled.
    await clickButton(firstCallbackMatch[1], 10);
    deepStrictEqual(await getEnabledHousikTripIds(database, -100), [
      "trip-alp",
    ]);
    const editCall = botCalls.find(
      (call) => call.method === "editEphemeralMessageText",
    );
    ok(editCall);
    const editedHtml = String(
      (editCall.payload.rich_message as { html: string }).html,
    );
    match(editedHtml, /style="success".*>Enabled<\/tg-button>/);

    // 6. LLM integration: enabled trip injects tools, strips auth params, forwards images, and blocks non-members.
    const llmRequests: Array<Record<string, unknown>> = [];
    let callReceiptTool = true;
    const answer = {
      type: "message",
      id: "msg",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Done.", annotations: [] }],
    };

    globalThis.fetch = (async (input, init) => {
      if (!String(input).startsWith("https://llm.test/")) {
        return await originalFetch(input, init);
      }
      const body = JSON.parse(String(init?.body));
      llmRequests.push(body);
      const output = callReceiptTool
        ? [
            {
              type: "function_call",
              id: "fc",
              call_id: "call_housik",
              name: "housik_list_receipts",
              arguments: JSON.stringify({
                telegramUserId: 999,
                allowedTripIds: ["trip-priv"],
                includeImage: true,
              }),
              status: "completed",
            },
          ]
        : [answer];
      callReceiptTool = false;
      return Response.json({
        id: `resp_${llmRequests.length}`,
        object: "response",
        created_at: 1,
        status: "completed",
        output,
        model: "test",
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      });
    }) as typeof fetch;

    setLlmDeploymentName("big", "test");
    toolCalls.length = 0;

    const llmResult = await requestLlm("Show receipt", [], undefined, {
      database,
      context: { chatId: -100, messageId: 1, userId: 10 },
    });
    strictEqual(llmResult.tool_call_count, 1);
    deepStrictEqual(llmResult.tools, ["housik_list_receipts"]);

    // Verify auth parameters were stripped from schema and overridden on execution.
    const toolsSent = llmRequests[0].tools as Array<{
      name: string;
      parameters: { properties: Record<string, unknown>; required: string[] };
    }>;
    const receiptDef = toolsSent.find(
      (tool) => tool.name === "housik_list_receipts",
    );
    ok(receiptDef);
    strictEqual("telegramUserId" in receiptDef.parameters.properties, false);
    strictEqual("allowedTripIds" in receiptDef.parameters.properties, false);
    strictEqual(
      receiptDef.parameters.required.includes("telegramUserId"),
      false,
    );

    const receiptCall = toolCalls.find((call) => call.name === "list_receipts");
    deepStrictEqual(receiptCall?.arguments, {
      telegramUserId: 10,
      allowedTripIds: ["trip-alp"],
      includeImage: true,
    });

    // Verify receipt image was forwarded into the model input.
    ok(JSON.stringify(llmRequests[1].input).includes("data:image/png;base64,"));
    // Verify enabled trip summary is in instructions.
    ok(JSON.stringify(llmRequests[0].input).includes("Alps 2026"));

    // Verify imageBase64 was replaced with image in the tool schema.
    const setImageDef = toolsSent.find(
      (tool) => tool.name === "housik_set_shopping_item_image",
    );
    ok(setImageDef);
    strictEqual("imageBase64" in setImageDef.parameters.properties, false);
    strictEqual("image" in setImageDef.parameters.properties, true);
    strictEqual("telegramUserId" in setImageDef.parameters.properties, false);
    strictEqual("allowedTripIds" in setImageDef.parameters.properties, false);

    // 7. End-to-end: generate_image -> housik_set_shopping_item_image resolves saved image bytes to imageBase64.
    const generatedBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const generatedBase64 = Buffer.from(generatedBytes).toString("base64");
    const webImageBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const webImageBase64 = Buffer.from(webImageBytes).toString("base64");
    const docBytes = new Uint8Array([1, 2, 3, 4, 5]);
    const docBase64 = Buffer.from(docBytes).toString("base64");

    const telegramApi = {
      sendPhoto: async () => ({
        photo: [{ file_id: "tg-generated-photo", width: 512, height: 512 }],
      }),
      getFile: async (fileId: string) => ({
        file_id: fileId,
        file_unique_id: `unique-${fileId}`,
        file_path:
          fileId === "tg-doc-file" ? "documents/icon.png" : "photos/gen.jpg",
      }),
    } as unknown as Context["api"];

    setLlmDeploymentName("image_small", "image-test");
    let step = 0;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url === "https://llm.test/v1/images/generations") {
        return Response.json({
          data: [{ b64_json: generatedBase64 }],
        });
      }
      if (url === "https://api.telegram.org/file/bottest/photos/gen.jpg") {
        return new Response(generatedBytes, {
          headers: { "content-type": "image/jpeg" },
        });
      }
      if (url === "https://api.telegram.org/file/bottest/documents/icon.png") {
        return new Response(docBytes, {
          headers: { "content-type": "image/png" },
        });
      }
      if (url === "https://cdn.example.test/dish.jpg") {
        return new Response(webImageBytes, {
          headers: { "content-type": "image/jpeg" },
        });
      }
      if (!url.startsWith("https://llm.test/")) {
        return await originalFetch(input, init);
      }
      const body = JSON.parse(String(init?.body)) as {
        input: Array<{ type?: string; output?: string }>;
      };
      step++;
      let output: unknown[];
      if (step === 1) {
        output = [
          {
            type: "function_call",
            id: "fc_gen",
            call_id: "call_gen",
            name: "generate_image",
            arguments: JSON.stringify({ prompt: "Crab salad icon" }),
            status: "completed",
          },
        ];
      } else if (step === 2) {
        const genOutputItem = body.input.find(
          (item) => item.type === "function_call_output",
        );
        const generatedIdMatch = String(genOutputItem?.output ?? "").match(
          /image_[a-f0-9]{32}/,
        );
        ok(generatedIdMatch);
        output = [
          {
            type: "function_call",
            id: "fc_set_img",
            call_id: "call_set_img",
            name: "housik_set_shopping_item_image",
            arguments: JSON.stringify({
              tripId: "trip-alp",
              itemId: "s1",
              image: generatedIdMatch[0],
            }),
            status: "completed",
          },
        ];
      } else {
        output = [answer];
      }
      return Response.json({
        id: `resp_img_${step}`,
        object: "response",
        created_at: 1,
        status: "completed",
        output,
        model: "test",
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      });
    }) as typeof fetch;

    toolCalls.length = 0;
    const uploadResult = await requestLlm(
      "Generate and upload icon",
      ["generate_image"],
      undefined,
      {
        database,
        api: telegramApi,
        context: { chatId: -100, messageId: 5, userId: 10 },
      },
    );
    strictEqual(uploadResult.errors.length, 0);
    deepStrictEqual(uploadResult.tools, [
      "generate_image",
      "housik_set_shopping_item_image",
    ]);
    const setImageCall = toolCalls.find(
      (call) => call.name === "set_shopping_item_image",
    );
    deepStrictEqual(setImageCall?.arguments, {
      tripId: "trip-alp",
      itemId: "s1",
      imageBase64: generatedBase64,
      telegramUserId: 10,
      allowedTripIds: ["trip-alp"],
    });

    // Direct runner checks: markdown tg://document ref, HTTP URL, clear=true, and validation errors.
    const housik = await connectHousikMcp(database, {
      chatId: -100,
      messageId: 6,
      userId: 10,
    });
    ok(housik);
    try {
      const runner = housik.runners.get("housik_set_shopping_item_image");
      ok(runner);

      const savedDoc = await saveImageFileId(
        database,
        "tg-doc-file",
        "document",
      );
      toolCalls.length = 0;
      await runner(
        {
          tripId: "trip-alp",
          itemId: "s2",
          image: `![](tg://document?id=${savedDoc.id})`,
        },
        undefined,
        { database, api: telegramApi },
      );
      strictEqual(toolCalls[0]?.arguments.imageBase64, docBase64);
      strictEqual("image" in (toolCalls[0]?.arguments ?? {}), false);

      toolCalls.length = 0;
      await runner(
        {
          tripId: "trip-alp",
          itemId: "s3",
          image: "https://cdn.example.test/dish.jpg",
        },
        undefined,
        { database, api: telegramApi },
      );
      strictEqual(toolCalls[0]?.arguments.imageBase64, webImageBase64);

      toolCalls.length = 0;
      await runner(
        { tripId: "trip-alp", itemId: "s3", clear: true },
        undefined,
        { database, api: telegramApi },
      );
      deepStrictEqual(toolCalls[0]?.arguments, {
        tripId: "trip-alp",
        itemId: "s3",
        clear: true,
        telegramUserId: 10,
        allowedTripIds: ["trip-alp"],
      });

      let bothError = "";
      try {
        await runner(
          {
            tripId: "trip-alp",
            itemId: "s3",
            image: savedDoc.id,
            clear: true,
          },
          undefined,
          { database, api: telegramApi },
        );
      } catch (error) {
        bothError = error instanceof Error ? error.message : String(error);
      }
      match(bothError, /either image or clear=true/i);

      let missingError = "";
      try {
        await runner({ tripId: "trip-alp", itemId: "s3" }, undefined, {
          database,
          api: telegramApi,
        });
      } catch (error) {
        missingError = error instanceof Error ? error.message : String(error);
      }
      match(missingError, /Provide an image/i);

      let unknownError = "";
      try {
        await runner(
          { tripId: "trip-alp", itemId: "s3", image: "image_does_not_exist" },
          undefined,
          { database, api: telegramApi },
        );
      } catch (error) {
        unknownError = error instanceof Error ? error.message : String(error);
      }
      match(unknownError, /Unknown saved image id: image_does_not_exist/);
    } finally {
      await housik.close();
    }

    // Restore fetch mock for the remaining LLM tests.
    globalThis.fetch = (async (input, init) => {
      if (!String(input).startsWith("https://llm.test/")) {
        return await originalFetch(input, init);
      }
      const body = JSON.parse(String(init?.body));
      llmRequests.push(body);
      return Response.json({
        id: `resp_${llmRequests.length}`,
        object: "response",
        created_at: 1,
        status: "completed",
        output: [answer],
        model: "test",
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      });
    }) as typeof fetch;

    // Non-member user in the same chat gets NO Housik tools.
    llmRequests.length = 0;
    await requestLlm("Show receipt", [], undefined, {
      database,
      context: { chatId: -100, messageId: 2, userId: 999 },
    });
    strictEqual(llmRequests[0].tools, undefined);

    // Chat with no enabled trips makes zero HTTP calls to Housik MCP.
    const beforeOptOut = httpRequests;
    llmRequests.length = 0;
    await requestLlm("Hello", [], undefined, {
      database,
      context: { chatId: -200, messageId: 3, userId: 10 },
    });
    strictEqual(httpRequests, beforeOptOut);
    strictEqual(llmRequests[0].tools, undefined);

    // Outage gracefully omits tools.
    serverDown = true;
    llmRequests.length = 0;
    const outageResult = await requestLlm("Hello", [], undefined, {
      database,
      context: { chatId: -100, messageId: 4, userId: 10 },
    });
    strictEqual(outageResult.response, "Done.");
    strictEqual(llmRequests[0].tools, undefined);

    // Disabling trip cleans up chat_housik_trips.
    await setHousikTripEnabled(database, -100, "trip-alp", 10, false);
    deepStrictEqual(await getEnabledHousikTripIds(database, -100), []);

    // Progress summary formats Housik tools cleanly without crashing.
    const { formatProgressToolSummary } = await import("./llm-progress.ts");
    strictEqual(
      formatProgressToolSummary([
        "housik_get_trip",
        "housik_get_lists",
        "housik_save_shopping_item",
        "housik_set_shopping_item_image",
        "housik_confirm_payment",
        "housik_future_tool",
      ]),
      "Checked trip 2 times, updated trip lists 3 times, checked trip finances",
    );
  } finally {
    globalThis.fetch = originalFetch;
    setLlmDeploymentName("big", "");
    setLlmDeploymentName("image_small", "");
    await database.destroy();
    await http.stop(true);
  }
});
