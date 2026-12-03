import { test } from "bun:test";
import { deepStrictEqual, ok } from "node:assert";

for (const [key, value] of Object.entries({
  BOT_TOKEN: "test",
  ADMIN_ID: "1",
  SQLITE_PATH: ":memory:",
  LLM_BASE_URL: "https://llm.test/v1",
  LLM_API_KEY: "test",
  KEENABLE_API_KEY: "test",
  CLOUDFLARE_ACCOUNT_ID: "test-account",
  CLOUDFLARE_API_TOKEN: "test-cf-token",
  QDRANT_URL: "https://qdrant.test",
}))
  Bun.env[key] = value;

const { initDatabase } = await import("./database.ts");
const { createMemoryPersistence } = await import("./store/persistence.ts");

test("startup fails interrupted tasks across chats and preserves completed history", async () => {
  {
    const connect = initDatabase(createMemoryPersistence());
    const first = await connect();
    const timestamp = "2026-01-01 12:00:00";
    const statuses = [
      "working",
      "working",
      "finished",
      "failed",
      "canceled",
    ] as const;
    try {
      await first
        .insertInto("tasks")
        .values(
          statuses.map((status, index) => ({
            chat_id: -index - 1,
            message_id: 1,
            thread_id: 1,
            task_text: "request",
            started_at: timestamp,
            status,
            finished_at: status === "working" ? null : timestamp,
          })),
        )
        .execute();
    } finally {
      await first.destroy();
    }

    const restarted = await connect();
    try {
      const rows = await restarted
        .selectFrom("tasks")
        .select(["status", "finished_at"])
        .orderBy("chat_id", "desc")
        .execute();
      deepStrictEqual(
        rows.map((row) => row.status),
        ["failed", "failed", "finished", "failed", "canceled"],
      );
      ok(rows.slice(0, 2).every((row) => row.finished_at));
      ok(rows.slice(2).every((row) => row.finished_at === timestamp));
    } finally {
      await restarted.destroy();
    }
  }
});

test("integers beyond 32 bits read back exactly as numbers", async () => {
  const persistence = createMemoryPersistence();
  const values = [
    -1001756869879,
    7969922304,
    1792588800000,
    Number.MAX_SAFE_INTEGER,
  ];
  const database = await initDatabase(persistence)();
  try {
    // Supergroup id, newer user id, ms timestamp, and the safe-integer edge.
    for (const [index, value] of values.entries())
      await database
        .insertInto("threads")
        .values({ chat_id: value, message_id: index, thread_id: value })
        .execute();
  } finally {
    await database.destroy();
  }
  const reopened = await initDatabase(persistence)();
  try {
    const rows = await reopened
      .selectFrom("threads")
      .select(["chat_id", "thread_id"])
      .orderBy("message_id")
      .execute();
    deepStrictEqual(
      rows.map(({ chat_id }) => chat_id),
      values,
    );
    deepStrictEqual(
      rows.map(({ thread_id }) => thread_id),
      values,
    );
  } finally {
    await reopened.destroy();
  }
});
