import { test } from "bun:test";
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert";
import { Api, Context as GrammyContext } from "grammy";
import type { Poll, PollAnswer } from "grammy/types";
import type { Context } from "../bot.ts";
import { chatComposer, handlePollWakeRequest } from "./chat.ts";
import { initDatabase } from "./database.ts";
import { setLlmDeploymentName } from "./llm-deployments.ts";
import {
  closeTrackedPoll,
  createAndTrackPoll,
  formatLivePollContextXml,
  formatTelegramPollSummary,
  getPollView,
  ingestTelegramPollAnswer,
  ingestTelegramPollOptionChange,
  ingestTelegramPollUpdate,
  linkPollsToThread,
  listPollViews,
  PollValidationError,
  type PollWakeEvent,
  startPollDispatcher,
  stopPollDispatcher,
  updatePollWatch,
} from "./polls.ts";
import { getThread } from "./threads.ts";

function makeFakePollApi() {
  let nextMessageId = 500;
  let nextPollId = 1;
  const sentCalls: Array<{
    chatId: number | string;
    question: string;
    options: Array<{ text: string }>;
    other: Record<string, unknown>;
  }> = [];
  const stoppedCalls: Array<{ chatId: number | string; messageId: number }> =
    [];
  const latestPolls = new Map<number, Poll>();

  const api = {
    sendPoll: async (
      chatId: number | string,
      question: string,
      options: Array<{ text: string }>,
      other: Record<string, unknown> = {},
    ) => {
      sentCalls.push({ chatId, question, options, other });
      const messageId = nextMessageId++;
      const pollId = `poll_${nextPollId++}`;
      const nowSec = Math.floor(Date.now() / 1000);
      const poll: Poll = {
        id: pollId,
        question,
        options: options.map((opt, idx) => ({
          persistent_id: `${pollId}_opt_${idx}`,
          text: opt.text,
          voter_count: 0,
        })),
        total_voter_count: 0,
        is_closed: false,
        is_anonymous: other.is_anonymous === true,
        type: other.type === "quiz" ? "quiz" : "regular",
        allows_multiple_answers: other.allows_multiple_answers === true,
        allows_revoting: other.allows_revoting !== false,
        members_only: false,
        ...(typeof other.open_period === "number"
          ? { open_period: other.open_period }
          : {}),
        ...(typeof other.close_date === "number"
          ? { close_date: other.close_date }
          : {}),
      };
      latestPolls.set(messageId, poll);
      return {
        message_id: messageId,
        date: nowSec,
        chat: { id: Number(chatId), type: "supergroup", title: "Test" },
        poll,
      };
    },
    stopPoll: async (chatId: number | string, messageId: number) => {
      stoppedCalls.push({ chatId, messageId });
      const current = latestPolls.get(messageId);
      if (!current) throw new Error("Poll not found");
      const closed: Poll = { ...current, is_closed: true };
      latestPolls.set(messageId, closed);
      return closed;
    },
  };

  return {
    api: api as unknown as Pick<Api, "sendPoll" | "stopPoll">,
    sentCalls,
    stoppedCalls,
    latestPolls,
  };
}

function makePollUpdate(
  pollId: string,
  question: string,
  counts: Array<{ id: string; text: string; count: number }>,
  overrides: Partial<Poll> = {},
): Poll {
  return {
    id: pollId,
    question,
    options: counts.map((item) => ({
      persistent_id: item.id,
      text: item.text,
      voter_count: item.count,
    })),
    total_voter_count:
      overrides.total_voter_count ??
      counts.reduce((sum, item) => sum + item.count, 0),
    is_closed: overrides.is_closed ?? false,
    is_anonymous: overrides.is_anonymous ?? false,
    type: overrides.type ?? "regular",
    allows_multiple_answers: overrides.allows_multiple_answers ?? false,
    allows_revoting: overrides.allows_revoting ?? true,
    members_only: false,
    ...overrides,
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

test("createAndTrackPoll validates parameters and persists full poll config", async () => {
  const database = await initDatabase()();
  const fake = makeFakePollApi();
  try {
    await rejects(
      createAndTrackPoll(database, fake.api, {
        chatId: -100,
        threadId: 1,
        agentId: "normal",
        question: "Too few?",
        options: ["Only one"],
      }),
      PollValidationError,
    );

    await rejects(
      createAndTrackPoll(database, fake.api, {
        chatId: -100,
        threadId: 1,
        agentId: "normal",
        question: "Quiz missing answer",
        options: ["A", "B"],
        type: "quiz",
      }),
      PollValidationError,
    );

    await rejects(
      createAndTrackPoll(database, fake.api, {
        chatId: -100,
        threadId: 1,
        agentId: "normal",
        question: "Anon + adding",
        options: ["A", "B"],
        isAnonymous: true,
        allowAddingOptions: true,
      }),
      PollValidationError,
    );

    await rejects(
      createAndTrackPoll(database, fake.api, {
        chatId: -100,
        threadId: 1,
        agentId: "normal",
        question: "Both timers",
        options: ["A", "B"],
        openPeriod: 60,
        closeDate: Math.floor(Date.now() / 1000) + 120,
      }),
      PollValidationError,
    );

    const view = await createAndTrackPoll(database, fake.api, {
      chatId: -100,
      topicId: 77,
      threadId: 77,
      agentId: "normal",
      agentName: "laylo",
      question: "2 + 2?",
      options: ["3", "4", "5"],
      type: "quiz",
      correctOptionIds: [1],
      explanation: "Basic arithmetic",
      shuffleOptions: true,
      hideResultsUntilCloses: true,
      openPeriod: 120,
      watchMode: "on_close",
      watchNote: "Announce quiz winner",
    });

    strictEqual(view.is_anonymous, false);
    strictEqual(view.type, "quiz");
    strictEqual(view.allows_revoting, false);
    strictEqual(view.options[1]?.is_correct, true);
    strictEqual(view.watch.mode, "on_close");
    strictEqual(view.watch.note, "Announce quiz winner");
    ok(view.close_date && view.close_date > Math.floor(Date.now() / 1000));
    strictEqual(fake.sentCalls[0]?.other.message_thread_id, 77);
    strictEqual(fake.sentCalls[0]?.other.is_anonymous, false);
    deepStrictEqual(fake.sentCalls[0]?.other.correct_option_ids, [1]);

    const isolated = await getPollView(database, -999, {
      pollId: view.poll_id,
    });
    strictEqual(isolated, undefined);
  } finally {
    stopPollDispatcher(database);
    await database.destroy();
  }
});

test("passive tracking records votes, revotes, retractions, and dynamic options", async () => {
  const database = await initDatabase()();
  const fake = makeFakePollApi();
  try {
    const view = await createAndTrackPoll(database, fake.api, {
      chatId: -100,
      threadId: 1,
      agentId: "normal",
      question: "Dinner?",
      options: ["Pizza", "Sushi"],
      allowAddingOptions: true,
    });

    await ingestTelegramPollAnswer(database, {
      poll_id: view.poll_id,
      user: { id: 10, is_bot: false, first_name: "Alice", username: "alice" },
      option_ids: [0],
      option_persistent_ids: [view.options[0].persistent_id],
    });
    await ingestTelegramPollUpdate(
      database,
      makePollUpdate(view.poll_id, "Dinner?", [
        { id: view.options[0].persistent_id, text: "Pizza", count: 1 },
        { id: view.options[1].persistent_id, text: "Sushi", count: 0 },
      ]),
    );

    await ingestTelegramPollOptionChange(database, -100, {
      from: { id: 20, is_bot: false, first_name: "Bob" },
      poll_option_added: {
        poll_message: {
          message_id: view.message_id,
          chat: { id: -100, type: "supergroup", title: "Test" },
          date: Math.floor(Date.now() / 1000),
        },
        option_persistent_id: "opt_tacos",
        option_text: "Tacos",
      },
    });

    await ingestTelegramPollAnswer(database, {
      poll_id: view.poll_id,
      user: { id: 10, is_bot: false, first_name: "Alice", username: "alice" },
      option_ids: [2],
      option_persistent_ids: ["opt_tacos"],
    });
    await ingestTelegramPollUpdate(
      database,
      makePollUpdate(view.poll_id, "Dinner?", [
        { id: view.options[0].persistent_id, text: "Pizza", count: 0 },
        { id: view.options[1].persistent_id, text: "Sushi", count: 0 },
        { id: "opt_tacos", text: "Tacos", count: 1 },
      ]),
    );

    const live = await getPollView(database, -100, {
      messageId: view.message_id,
    });
    ok(live);
    strictEqual(live.options.length, 3);
    strictEqual(live.options[2]?.text, "Tacos");
    strictEqual(live.options[2]?.added_by, "Bob");
    deepStrictEqual(live.options[2]?.voters, [
      { user_id: 10, name: "Alice (@alice)" },
    ]);

    const contextXml = await formatLivePollContextXml(
      database,
      -100,
      view.message_id,
    );
    ok(contextXml?.includes("<poll-state"));
    ok(contextXml?.includes("Tacos"));
    ok(contextXml?.includes("Alice (@alice)"));

    await ingestTelegramPollAnswer(database, {
      poll_id: view.poll_id,
      user: { id: 10, is_bot: false, first_name: "Alice", username: "alice" },
      option_ids: [],
      option_persistent_ids: [],
    });
    const afterRetract = await getPollView(database, -100, {
      pollId: view.poll_id,
    });
    deepStrictEqual(afterRetract?.options[2]?.voters, []);

    const summary = formatTelegramPollSummary(
      fake.latestPolls.get(view.message_id),
    );
    strictEqual(summary, "[poll Dinner?]\nOptions: Pizza | Sushi");
  } finally {
    stopPollDispatcher(database);
    await database.destroy();
  }
});

test(
  "on_vote debounces bursts, enforces quorum, skips no-op vote/retract, and serializes wakes",
  async () => {
    const database = await initDatabase()();
    const fake = makeFakePollApi();
    const wakes: PollWakeEvent[] = [];
    let releaseFirstWake: (() => void) | undefined;
    let concurrentRuns = 0;
    let maxConcurrentRuns = 0;

    try {
      await startPollDispatcher(
        database,
        fake.api as unknown as Api,
        async (event) => {
          concurrentRuns++;
          maxConcurrentRuns = Math.max(maxConcurrentRuns, concurrentRuns);
          wakes.push(event);
          if (wakes.length === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstWake = resolve;
            });
          }
          concurrentRuns--;
        },
      );

      const view = await createAndTrackPoll(database, fake.api, {
        chatId: -100,
        threadId: 5,
        agentId: "normal",
        question: "When?",
        options: ["Fri", "Sat"],
        watchMode: "on_vote",
        watchMinVoters: 2,
        watchDebounceSeconds: 2,
        watchNote: "Book calendar once 2 vote",
      });

      // Votes arriving while poll creation turn hasn't linked yet stay deferred.
      await ingestTelegramPollAnswer(database, {
        poll_id: view.poll_id,
        user: { id: 1, is_bot: false, first_name: "Alice" },
        option_ids: [0],
        option_persistent_ids: [view.options[0].persistent_id],
      });
      await ingestTelegramPollUpdate(
        database,
        makePollUpdate(view.poll_id, "When?", [
          { id: view.options[0].persistent_id, text: "Fri", count: 1 },
          { id: view.options[1].persistent_id, text: "Sat", count: 0 },
        ]),
      );

      await linkPollsToThread(database, [view.poll_id], {
        threadId: 5,
        agentId: "normal",
        agentName: "laylo",
        responseId: "resp_init",
      });

      // Quorum is 2, so 1 voter must NOT wake even after debounce.
      await Bun.sleep(2_200);
      strictEqual(wakes.length, 0);

      // Second voter triggers debounced wake once (coalescing poll_answer + poll).
      await ingestTelegramPollAnswer(database, {
        poll_id: view.poll_id,
        user: { id: 2, is_bot: false, first_name: "Bob" },
        option_ids: [0],
        option_persistent_ids: [view.options[0].persistent_id],
      });
      await ingestTelegramPollUpdate(
        database,
        makePollUpdate(view.poll_id, "When?", [
          { id: view.options[0].persistent_id, text: "Fri", count: 2 },
          { id: view.options[1].persistent_id, text: "Sat", count: 0 },
        ]),
      );

      await waitFor(() => wakes.length === 1, 4_000);
      ok(wakes[0]?.eventXml.includes("Book calendar once 2 vote"));
      ok(wakes[0]?.eventXml.includes('voter="Alice"'));
      ok(wakes[0]?.eventXml.includes('voter="Bob"'));

      // Third vote arrives while first wake is still in flight -> must serialize, never overlap.
      await ingestTelegramPollAnswer(database, {
        poll_id: view.poll_id,
        user: { id: 3, is_bot: false, first_name: "Carol" },
        option_ids: [1],
        option_persistent_ids: [view.options[1].persistent_id],
      });
      await ingestTelegramPollUpdate(
        database,
        makePollUpdate(view.poll_id, "When?", [
          { id: view.options[0].persistent_id, text: "Fri", count: 2 },
          { id: view.options[1].persistent_id, text: "Sat", count: 1 },
        ]),
      );

      strictEqual(wakes.length, 1);
      releaseFirstWake?.();

      await waitFor(() => wakes.length === 2, 4_000);
      strictEqual(maxConcurrentRuns, 1);
      ok(wakes[1]?.eventXml.includes('voter="Carol"'));
      ok(!wakes[1]?.eventXml.includes('voter="Alice"'));
    } finally {
      releaseFirstWake?.();
      stopPollDispatcher(database);
      await database.destroy();
    }
  },
  { timeout: 15_000 },
);

test("close_date timer wakes on_close even without Telegram poll update, and closeTrackedPoll suppresses duplicate wakes", async () => {
  const database = await initDatabase()();
  const fake = makeFakePollApi();
  const wakes: PollWakeEvent[] = [];

  try {
    await startPollDispatcher(
      database,
      fake.api as unknown as Api,
      async (event) => {
        wakes.push(event);
      },
    );

    const manual = await createAndTrackPoll(database, fake.api, {
      chatId: -100,
      threadId: 10,
      agentId: "normal",
      question: "Manual close?",
      options: ["Yes", "No"],
      watchMode: "on_close",
    });
    await linkPollsToThread(database, [manual.poll_id], {
      threadId: 10,
      agentId: "normal",
      agentName: "laylo",
      responseId: "resp_manual",
    });

    const closedView = await closeTrackedPoll(database, fake.api, -100, {
      pollId: manual.poll_id,
    });
    strictEqual(closedView.is_closed, true);
    strictEqual(closedView.watch.mode, "none");
    await Bun.sleep(150);
    strictEqual(wakes.length, 0);

    await rejects(
      updatePollWatch(
        database,
        -100,
        { pollId: manual.poll_id },
        { watchMode: "on_vote" },
      ),
      PollValidationError,
    );

    // Timed poll whose close_date expires on restart.
    const timed = await createAndTrackPoll(database, fake.api, {
      chatId: -100,
      threadId: 11,
      agentId: "normal",
      question: "Timed?",
      options: ["A", "B"],
      openPeriod: 60,
      watchMode: "on_close",
    });
    await linkPollsToThread(database, [timed.poll_id], {
      threadId: 11,
      agentId: "normal",
      agentName: "laylo",
      responseId: "resp_timed",
    });

    // Simulate process restart after close_date passed.
    stopPollDispatcher(database);
    await database
      .updateTable("polls")
      .set({ close_date: Math.floor(Date.now() / 1000) - 5 })
      .where("poll_id", "=", timed.poll_id)
      .execute();

    await startPollDispatcher(
      database,
      fake.api as unknown as Api,
      async (event) => {
        wakes.push(event);
      },
    );

    await waitFor(() => wakes.length === 1, 2_000);
    strictEqual(wakes[0]?.reason, "closed");
    strictEqual(wakes[0]?.view.is_closed, true);
    ok(wakes[0]?.eventXml.includes('<status action="closed" />'));

    const listed = await listPollViews(database, -100, { includeClosed: true });
    strictEqual(listed.length, 2);
  } finally {
    stopPollDispatcher(database);
    await database.destroy();
  }
});

test(
  "handlePollWakeRequest preserves prompt cache prefix across silent and loud wake-ups",
  async () => {
    const database = await initDatabase()();
    const originalFetch = globalThis.fetch;
    const llmRequests: Array<{
      instructions: string;
      tools: unknown;
      input: unknown[];
    }> = [];
    const telegramCalls: Array<{
      method: string;
      body: Record<string, unknown>;
    }> = [];

    const api = new Api("test", {
      fetch: async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split("/").at(-1) ?? "";
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        telegramCalls.push({ method, body });

        if (method === "sendPoll") {
          const options = (body.options as Array<{ text: string }>).map(
            (opt, idx) => ({
              persistent_id: `p_${idx}`,
              text: opt.text,
              voter_count: 0,
            }),
          );
          return Response.json({
            ok: true,
            result: {
              message_id: 701,
              date: Math.floor(Date.now() / 1000),
              chat: { id: -555, type: "supergroup", title: "Test" },
              poll: {
                id: "poll_e2e_1",
                question: body.question,
                options,
                total_voter_count: 0,
                is_closed: false,
                is_anonymous: body.is_anonymous === true,
                type: body.type ?? "regular",
                allows_multiple_answers: body.allows_multiple_answers === true,
                allows_revoting: body.allows_revoting !== false,
                members_only: false,
              },
            },
          });
        }

        if (method === "sendRichMessage") {
          return Response.json({
            ok: true,
            result: {
              message_id: 702 + telegramCalls.length,
              date: Math.floor(Date.now() / 1000),
              chat: { id: -555, type: "supergroup", title: "Test" },
              text: body.rich_message?.markdown ?? "",
            },
          });
        }

        return Response.json({ ok: true, result: true });
      },
    });

    // Sequence of LLM calls:
    // 1) User asks to make poll -> model calls create_poll
    // 2) Model finishes turn 1 with short text ("Created!")
    // 3) Silent poll wake #1 -> model calls update_poll_watch(on_close) + ignore
    // 4) Loud poll wake #2 (on_close) -> model writes final summary
    let step = 0;
    const makeResponse = (
      payload: Record<string, unknown>,
      stream: boolean,
    ) => {
      const full = {
        object: "response",
        created_at: 1,
        status: "completed",
        ...payload,
      };
      if (!stream) return Response.json(full);
      return new Response(
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: full })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    };
    globalThis.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        instructions: string;
        tools: unknown;
        input: unknown[];
        stream?: boolean;
      };
      llmRequests.push({
        instructions: body.instructions,
        tools: body.tools,
        input: body.input,
      });
      const stream = body.stream === true;
      step++;

      if (step === 1) {
        return makeResponse(
          {
            id: "resp_turn1_tool",
            usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
            output: [
              {
                id: "fc_1",
                type: "function_call",
                call_id: "call_create_poll",
                name: "create_poll",
                arguments: JSON.stringify({
                  question: "Lunch?",
                  options: ["Pizza", "Ramen"],
                  watch_mode: "on_vote",
                  watch_debounce_seconds: 2,
                  watch_note: "Switch to on_close after first vote",
                }),
              },
            ],
          },
          stream,
        );
      }

      if (step === 2) {
        return makeResponse(
          {
            id: "resp_turn1_done",
            usage: { input_tokens: 120, output_tokens: 10, total_tokens: 130 },
            output: [
              {
                id: "msg_1",
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  { type: "output_text", text: "Poll is up!", annotations: [] },
                ],
              },
            ],
          },
          stream,
        );
      }

      if (step === 3) {
        return makeResponse(
          {
            id: "resp_wake1_silent",
            usage: { input_tokens: 140, output_tokens: 20, total_tokens: 160 },
            output: [
              {
                id: "fc_2",
                type: "function_call",
                call_id: "call_update_watch",
                name: "update_poll_watch",
                arguments: JSON.stringify({
                  poll_id: "poll_e2e_1",
                  watch_mode: "on_close",
                  watch_note: "Announce winner when closed",
                }),
              },
              {
                id: "fc_3",
                type: "function_call",
                call_id: "call_ignore",
                name: "ignore",
                arguments: "{}",
              },
            ],
          },
          stream,
        );
      }

      return makeResponse(
        {
          id: "resp_wake2_loud",
          usage: { input_tokens: 160, output_tokens: 15, total_tokens: 175 },
          output: [
            {
              id: "msg_2",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [
                {
                  type: "output_text",
                  text: "Pizza won 1-0!",
                  annotations: [],
                },
              ],
            },
          ],
        },
        stream,
      );
    }) as typeof globalThis.fetch;

    try {
      setLlmDeploymentName("big", "gpt-test");
      await startPollDispatcher(database, api, (event) =>
        handlePollWakeRequest(database, api, event),
      );

      const message = {
        message_id: 700,
        date: Math.floor(Date.now() / 1000),
        chat: { id: -555, type: "supergroup" as const, title: "Test" },
        from: { id: 42, is_bot: false, first_name: "Dan" },
        text: "laylo make a lunch poll",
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
        {
          database,
          telemetry: { event: () => {} },
        },
      ) as unknown as Context;

      await chatComposer.middleware()(ctx, async () => {});

      strictEqual(step, 2);
      const linkedThread = await getThread(database, {
        chat_id: -555,
        message_id: 701,
      });
      strictEqual(linkedThread?.response_id, "resp_turn1_done");

      telegramCalls.length = 0;

      // Vote triggers silent wake #1
      const vote: PollAnswer = {
        poll_id: "poll_e2e_1",
        user: { id: 101, is_bot: false, first_name: "Eva" },
        option_ids: [0],
        option_persistent_ids: ["p_0"],
      };
      await ingestTelegramPollAnswer(database, vote);
      await ingestTelegramPollUpdate(
        database,
        makePollUpdate("poll_e2e_1", "Lunch?", [
          { id: "p_0", text: "Pizza", count: 1 },
          { id: "p_1", text: "Ramen", count: 0 },
        ]),
      );

      await waitFor(() => step === 3, 4_000);
      await Bun.sleep(100);

      // Silent wake sent ZERO Telegram messages, ZERO typing indicators, ZERO reactions!
      strictEqual(telegramCalls.length, 0);

      // Verify watch mode was updated by the silent wake.
      const afterWake1 = await getPollView(database, -555, {
        pollId: "poll_e2e_1",
      });
      strictEqual(afterWake1?.watch.mode, "on_close");

      // Verify 100% prompt cache prefix match between Turn 1 and Wake 1!
      const turn1End = llmRequests[1];
      const wake1 = llmRequests[2];
      strictEqual(wake1.instructions, turn1End.instructions);
      deepStrictEqual(wake1.tools, turn1End.tools);
      deepStrictEqual(
        wake1.input.slice(0, turn1End.input.length),
        turn1End.input,
      );
      const wake1Serialized = JSON.stringify(
        wake1.input.slice(turn1End.input.length),
      );
      ok(wake1Serialized.includes("<poll-event"));
      ok(!wake1Serialized.includes("<new-message"));

      // Poll closes -> loud wake #2 sends reply targeting the poll message.
      await ingestTelegramPollUpdate(
        database,
        makePollUpdate(
          "poll_e2e_1",
          "Lunch?",
          [
            { id: "p_0", text: "Pizza", count: 1 },
            { id: "p_1", text: "Ramen", count: 0 },
          ],
          { is_closed: true },
        ),
      );

      await waitFor(() => step === 4, 3_000);
      await waitFor(() =>
        telegramCalls.some((call) => call.method === "sendRichMessage"),
      );

      // Still ZERO typing actions!
      strictEqual(
        telegramCalls.filter((call) => call.method === "sendChatAction").length,
        0,
      );
      const sent = telegramCalls.find(
        (call) => call.method === "sendRichMessage",
      );
      ok(sent);
      strictEqual(
        (sent.body.reply_parameters as { message_id?: number })?.message_id,
        701,
      );
      ok(
        String(
          (sent.body.rich_message as { markdown?: string })?.markdown,
        ).includes("Pizza won 1-0!"),
      );

      // Verify Wake 2 ALSO preserves Wake 1's entire prefix!
      const wake2 = llmRequests[3];
      strictEqual(wake2.instructions, wake1.instructions);
      deepStrictEqual(wake2.tools, wake1.tools);
      deepStrictEqual(wake2.input.slice(0, wake1.input.length), wake1.input);

      const updatedThread = await getThread(database, {
        chat_id: -555,
        message_id: 701,
      });
      strictEqual(updatedThread?.response_id, "resp_wake2_loud");
    } finally {
      stopPollDispatcher(database);
      globalThis.fetch = originalFetch;
      setLlmDeploymentName("big", "");
      await database.destroy();
    }
  },
  { timeout: 15_000 },
);
