import { test } from "bun:test";
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import type { Api } from "grammy";
import { initDatabase } from "../database.ts";
import { stopPollDispatcher } from "../polls.ts";
import {
  executeClosePoll,
  executeCreatePoll,
  executeGetPoll,
  executeUpdatePollWatch,
} from "./polls.ts";

function makeMockApi() {
  const api = {
    sendPoll: async (
      chatId: number | string,
      question: string,
      options: Array<{ text: string }>,
      other: Record<string, unknown> = {},
    ) => ({
      message_id: 901,
      date: Math.floor(Date.now() / 1000),
      chat: { id: Number(chatId), type: "supergroup", title: "Test" },
      poll: {
        id: "poll_tool_1",
        question,
        options: options.map((opt, idx) => ({
          persistent_id: `tp_${idx}`,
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
      },
    }),
    stopPoll: async () => ({
      id: "poll_tool_1",
      question: "Best editor?",
      options: [
        { persistent_id: "tp_0", text: "Neovim", voter_count: 3 },
        { persistent_id: "tp_1", text: "VSCode", voter_count: 2 },
      ],
      total_voter_count: 5,
      is_closed: true,
      is_anonymous: false,
      type: "regular",
      allows_multiple_answers: false,
      allows_revoting: true,
      members_only: false,
    }),
  };
  return api as unknown as Api;
}

test("poll LLM tools create, inspect, update watch mode, and close polls", async () => {
  const database = await initDatabase()();
  const api = makeMockApi();
  const createdIds: string[] = [];
  const context = {
    chatId: -200,
    messageId: 88,
    threadId: 5,
    conversationThreadId: 5,
    agentName: "laylo",
    onPollCreated: (pollId: string) => {
      createdIds.push(pollId);
    },
  };
  const options = { database, api, agentId: "normal" as const };

  try {
    const createResult = await executeCreatePoll(
      {
        question: "Best editor?",
        options: ["Neovim", "VSCode"],
        watch_mode: "on_vote",
        watch_min_voters: 3,
        watch_debounce_seconds: 15,
        watch_note: "Close once 3 vote",
      },
      context,
      options,
    );
    ok(typeof createResult !== "string");
    strictEqual(createResult.createdPollId, "poll_tool_1");
    deepStrictEqual(createdIds, ["poll_tool_1"]);

    const createdPayload = JSON.parse(createResult.output);
    strictEqual(createdPayload.poll.message_id, 901);
    strictEqual(createdPayload.poll.watch.mode, "on_vote");
    strictEqual(createdPayload.poll.watch.min_voters, 3);

    const updatedRaw = await executeUpdatePollWatch(
      {
        message_id: 901,
        watch_mode: "on_close",
        watch_min_voters: null,
        watch_note: "Summarize at close",
      },
      context,
      options,
    );
    strictEqual(typeof updatedRaw, "string");
    const updatedPayload = JSON.parse(String(updatedRaw));
    strictEqual(updatedPayload.poll.watch.mode, "on_close");
    strictEqual(updatedPayload.poll.watch.min_voters, null);
    strictEqual(updatedPayload.poll.watch.note, "Summarize at close");

    const listRaw = await executeGetPoll({}, context, options);
    const listPayload = JSON.parse(String(listRaw));
    strictEqual(listPayload.polls.length, 1);

    const closedRaw = await executeClosePoll(
      { poll_id: "poll_tool_1" },
      context,
      options,
    );
    const closedPayload = JSON.parse(String(closedRaw));
    strictEqual(closedPayload.closed, true);
    strictEqual(closedPayload.poll.is_closed, true);
    strictEqual(closedPayload.poll.total_voter_count, 5);

    const invalidClose = await executeClosePoll({}, context, options);
    ok(JSON.parse(String(invalidClose)).error);
  } finally {
    stopPollDispatcher(database);
    await database.destroy();
  }
});
