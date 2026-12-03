import { Database as Sqlite } from "bun:sqlite";
import { test } from "bun:test";
import { deepStrictEqual, rejects, strictEqual } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const testUrl = Bun.env.OPENSEARCH_TEST_URL;

test.skipIf(!testUrl)(
  "the state import copies every table, then the bot reads it from OpenSearch",
  async () => {
    if (!testUrl) throw new Error("OPENSEARCH_TEST_URL is required.");
    const prefix = `context-store-import-${crypto.randomUUID().slice(0, 8)}`;
    Bun.env.OPENSEARCH_URL = testUrl;
    Bun.env.OPENSEARCH_STORE_PREFIX = prefix;
    const directory = await mkdtemp(join(tmpdir(), "context-store-import-"));
    const path = join(directory, "legacy.sqlite");
    const sqlite = new Sqlite(path, { create: true, strict: true });
    sqlite.exec(
      await Bun.file(
        join(import.meta.dir, "fixtures/legacy-sqlite-schema.sql"),
      ).text(),
    );
    const insert = (table: string, row: Record<string, unknown>) =>
      sqlite
        .query(
          `insert into "${table}" (${Object.keys(row).join(", ")}) values (${Object.keys(
            row,
          )
            .map(() => "?")
            .join(", ")})`,
        )
        .run(...(Object.values(row) as never[]));
    insert("tasks", {
      chat_id: -1001756869879,
      message_id: 5,
      thread_id: 5,
      task_text: "hello",
      started_at: "2026-12-03 19:00:00",
      status: "finished",
      finished_at: "2026-12-03 19:00:05",
    });
    insert("credit_usage", { chat_id: -1, usage_date: "2026-12-03", used: 7 });
    insert("memos", {
      chat_id: 1,
      agent_id: "normal",
      text: "a",
      created_at: "t",
    });
    insert("memos", {
      chat_id: 1,
      agent_id: "normal",
      text: "b",
      created_at: "t",
    });
    insert("chat_usage", {
      chat_id: -1,
      usage_date: "2026-01-01",
      key: "x",
      used: 3,
    });
    for (let index = 0; index < 450; index++)
      insert("llm_chat_responses", {
        response_id: `resp_${index}`,
        messages: JSON.stringify([{ role: "user", content: `m${index}` }]),
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      });
    insert("llm_response_memory", {
      response_id: "resp_1",
      memory_state: "{}",
    });

    const { migrateStore } = await import("./migrate-store.ts");
    try {
      deepStrictEqual(await migrateStore(path, "precopy"), {
        llm_chat_responses: 450,
        llm_response_memory: 1,
      });
      // The bot keeps writing until it is stopped.
      sqlite
        .query(
          "update llm_chat_responses set messages = ?, updated_at = ? where response_id = ?",
        )
        .run('["changed"]', new Date().toISOString(), "resp_7");
      sqlite
        .query("update llm_response_memory set memory_state = ?")
        .run('{"x":1}');
      insert("llm_chat_responses", {
        response_id: "resp_new",
        messages: "[]",
        created_at: "t",
        updated_at: new Date().toISOString(),
      });
      sqlite.close();

      const totals = await migrateStore(path, "final");
      strictEqual(totals.llm_chat_responses, 451);
      strictEqual(totals.memos, 2);
      strictEqual(totals["legacy:chat_usage"], 1);
      await rejects(migrateStore(path, "final"), /already verified/);

      const { initDatabase } = await import("../features/database.ts");
      const { createOpenSearchPersistence, requireVerifiedStore } =
        await import("../features/store/persistence.ts");
      await requireVerifiedStore(1);
      const database = await initDatabase(createOpenSearchPersistence())();
      try {
        deepStrictEqual(
          await database
            .selectFrom("tasks")
            .select(["chat_id", "status"])
            .execute(),
          [{ chat_id: -1001756869879, status: "finished" }],
        );
        strictEqual(
          (
            await database
              .selectFrom("credit_usage")
              .select("used")
              .executeTakeFirst()
          )?.used,
          7,
        );
        const read = (id: string) =>
          database
            .selectFrom("llm_chat_responses")
            .select("messages")
            .where("response_id", "=", id)
            .executeTakeFirst();
        deepStrictEqual(await read("resp_7"), { messages: '["changed"]' });
        deepStrictEqual(await read("resp_new"), { messages: "[]" });
        strictEqual(
          (
            await database
              .selectFrom("llm_response_memory")
              .select("memory_state")
              .where("response_id", "=", "resp_1")
              .executeTakeFirst()
          )?.memory_state,
          '{"x":1}',
        );
        const memo = await database
          .insertInto("memos")
          .values({
            chat_id: 1,
            agent_id: "normal",
            bucket: "chat",
            text: "c",
            created_at: "t",
          })
          .executeTakeFirst();
        strictEqual(memo.insertId, 3n);
      } finally {
        await database.destroy();
      }
    } finally {
      await fetch(`${testUrl}/${prefix}-*`, { method: "DELETE" });
      await rm(directory, { recursive: true, force: true });
    }
  },
  120_000,
);
