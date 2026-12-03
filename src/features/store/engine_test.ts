import { test } from "bun:test";
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert";
import { initDatabase } from "../database.ts";
import type { StorePersistence } from "./engine.ts";
import { createMemoryPersistence } from "./persistence.ts";

test("queries follow SQLite semantics for NULL, IN, LIKE, ordering and aggregates", async () => {
  const database = await initDatabase()();
  try {
    await database
      .insertInto("threads")
      .values([
        {
          chat_id: -1,
          message_id: 3,
          thread_id: null as never,
          agent_name: "Laylo",
        },
        { chat_id: -1, message_id: 1, thread_id: 7, agent_name: "tofu laylo" },
        { chat_id: -1, message_id: 2, thread_id: 7, agent_name: null },
        { chat_id: -2, message_id: 1, thread_id: 7, agent_name: "other" },
      ])
      .execute();
    const ids = async (query: Promise<{ message_id: number }[]>) =>
      (await query).map(({ message_id }) => message_id);
    const chat = database
      .selectFrom("threads")
      .select("message_id")
      .where("chat_id", "=", -1);
    deepStrictEqual(await ids(chat.orderBy("message_id").execute()), [1, 2, 3]);
    deepStrictEqual(
      await ids(chat.where("thread_id", "is", null).execute()),
      [3],
    );
    deepStrictEqual(
      await ids(chat.where("thread_id", "!=", 7).execute()),
      [],
      "NULL never compares unequal",
    );
    deepStrictEqual(
      await ids(
        chat
          .where("agent_name", "like", "%LAYLO")
          .orderBy("message_id", "desc")
          .execute(),
      ),
      [3, 1],
    );
    deepStrictEqual(
      await ids(
        chat.where("message_id", "in", [2, 3]).orderBy("message_id").execute(),
      ),
      [2, 3],
    );
    deepStrictEqual(
      await ids(
        chat
          .where((eb) =>
            eb.or([eb("message_id", "=", 1), eb("agent_name", "is", null)]),
          )
          .orderBy("message_id")
          .execute(),
      ),
      [1, 2],
    );
    deepStrictEqual(
      await ids(
        chat.orderBy("thread_id").orderBy("message_id").limit(2).execute(),
      ),
      [3, 1],
      "NULLs sort first",
    );
    const counted = await database
      .selectFrom("threads")
      .select((eb) => [
        eb.fn.countAll<number>().as("total"),
        eb.fn.max("message_id").as("top"),
      ])
      .where("chat_id", "=", -1)
      .executeTakeFirstOrThrow();
    deepStrictEqual(counted, { total: 3, top: 3 });
    // Text affinity: the integer column matches a numeric string.
    deepStrictEqual(
      await ids(chat.where("message_id", "=", "2" as never).execute()),
      [2],
    );
    // EXISTS with a correlated subquery.
    deepStrictEqual(
      await ids(
        database
          .selectFrom("threads as outer")
          .select("outer.message_id")
          .where("outer.chat_id", "=", -1)
          .where(({ exists, selectFrom }) =>
            exists(
              selectFrom("threads as other")
                .select("other.message_id")
                .whereRef("other.message_id", "=", "outer.message_id")
                .where("other.chat_id", "=", -2),
            ),
          )
          .execute(),
      ),
      [1],
    );
  } finally {
    await database.destroy();
  }
});

test("writes apply conflicts, defaults, uniqueness and auto-increment", async () => {
  const persistence = createMemoryPersistence();
  const database = await initDatabase(persistence)();
  try {
    await database
      .insertInto("credit_usage")
      .values({ chat_id: -1, usage_date: "2026-12-03", used: 1 })
      .execute();
    const upsert = () =>
      database
        .insertInto("credit_usage")
        .values({
          chat_id: -1,
          usage_date: "2026-12-03",
          used: 2,
          text_tokens: 5,
        })
        .onConflict((conflict) =>
          conflict.columns(["chat_id", "usage_date"]).doUpdateSet((eb) => ({
            used: eb("credit_usage.used", "+", eb.ref("excluded.used")),
            text_tokens: eb("credit_usage.text_tokens", "+", 5),
          })),
        )
        .execute();
    await upsert();
    await upsert();
    deepStrictEqual(
      await database.selectFrom("credit_usage").selectAll().execute(),
      [{ chat_id: -1, usage_date: "2026-12-03", used: 5, text_tokens: 10 }],
    );
    await rejects(
      database
        .insertInto("credit_usage")
        .values({ chat_id: -1, usage_date: "2026-12-03", used: 1 })
        .execute(),
      /UNIQUE constraint failed/,
    );
    await database
      .insertInto("credit_usage")
      .values({ chat_id: -1, usage_date: "2026-12-03", used: 1 })
      .onConflict((conflict) => conflict.doNothing())
      .execute();

    const scheduled = (id: string, status: string) =>
      ({
        id,
        chat_id: 5,
        message: "hi",
        scheduled_at: "2040-01-01 00:00",
        created_at: "now",
        status,
      }) as never;
    await database
      .insertInto("scheduled_messages")
      .values(scheduled("a", "scheduled"))
      .execute();
    await rejects(
      database
        .insertInto("scheduled_messages")
        .values(scheduled("b", "scheduled"))
        .execute(),
      /UNIQUE constraint failed/,
      "only one active schedule per chat and time",
    );
    await database
      .insertInto("scheduled_messages")
      .values(scheduled("c", "sent"))
      .execute();
    await rejects(
      database
        .insertInto("scheduled_messages")
        .values({ id: "d", chat_id: 5 } as never)
        .execute(),
      /NOT NULL constraint failed/,
    );

    const memo = (text: string) =>
      database
        .insertInto("memos")
        .values({
          chat_id: 1,
          agent_id: "normal",
          text,
          created_at: "now",
        } as never)
        .returningAll()
        .executeTakeFirstOrThrow();
    const first = await memo("one");
    strictEqual(first.id, 1);
    strictEqual(first.bucket, "chat");
    await database.deleteFrom("memos").where("id", "=", first.id).execute();
    strictEqual((await memo("two")).id, 2, "ids are never reused");

    const updated = await database
      .updateTable("tasks")
      .set({ status: "finished" })
      .where("status", "=", "working")
      .executeTakeFirst();
    strictEqual(updated.numUpdatedRows, 0n);
  } finally {
    await database.destroy();
  }

  // Everything written reaches persistence and loads back.
  const reopened = await initDatabase(persistence)();
  try {
    strictEqual(
      (await reopened.selectFrom("credit_usage").selectAll().executeTakeFirst())
        ?.used,
      5,
    );
    strictEqual(
      (
        await reopened
          .insertInto("memos")
          .values({
            chat_id: 1,
            agent_id: "normal",
            text: "three",
            created_at: "now",
          } as never)
          .executeTakeFirst()
      ).insertId,
      3n,
    );
  } finally {
    await reopened.destroy();
  }
});

test("a failed write leaves memory unchanged and rolls back the transaction", async () => {
  const memory = createMemoryPersistence();
  let failWrites = false;
  const persistence: StorePersistence = {
    ...memory,
    async write(changes) {
      if (failWrites) throw new Error("OpenSearch unavailable");
      await memory.write(changes);
    },
  };
  const database = await initDatabase(persistence)();
  try {
    await database
      .insertInto("llm_settings")
      .values({ key: "a", value: "1" })
      .execute();
    failWrites = true;
    await rejects(
      database.updateTable("llm_settings").set({ value: "2" }).execute(),
      /unavailable/,
    );
    await rejects(
      database.transaction().execute(async (transaction) => {
        await transaction.deleteFrom("llm_settings").execute();
        await transaction
          .insertInto("llm_settings")
          .values({ key: "b", value: "3" })
          .execute();
        deepStrictEqual(
          await transaction.selectFrom("llm_settings").select("key").execute(),
          [{ key: "b" }],
          "a transaction reads its own writes",
        );
      }),
      /unavailable/,
    );
    await rejects(
      database.transaction().execute(async (transaction) => {
        await transaction.deleteFrom("llm_settings").execute();
        throw new Error("abort");
      }),
      /abort/,
    );
    deepStrictEqual(
      await database.selectFrom("llm_settings").selectAll().execute(),
      [{ key: "a", value: "1" }],
    );
    failWrites = false;
    // Serialized writers both see the other's committed change.
    await Promise.all(
      Array.from({ length: 10 }, () =>
        database.transaction().execute(async (transaction) => {
          const row = await transaction
            .selectFrom("llm_settings")
            .select("value")
            .where("key", "=", "a")
            .executeTakeFirstOrThrow();
          await Bun.sleep(1);
          await transaction
            .updateTable("llm_settings")
            .set({ value: String(Number(row.value) + 1) })
            .where("key", "=", "a")
            .execute();
        }),
      ),
    );
    strictEqual(
      (
        await database
          .selectFrom("llm_settings")
          .select("value")
          .executeTakeFirst()
      )?.value,
      "11",
    );
  } finally {
    await database.destroy();
  }
});

test("lazy tables are read by primary key and never cached", async () => {
  const persistence = createMemoryPersistence({ lazy: true });
  const database = await initDatabase(persistence)();
  try {
    const save = (messages: string) =>
      database
        .insertInto("llm_chat_responses")
        .values({
          response_id: "r1",
          messages,
          created_at: "t",
          updated_at: "t",
        })
        .onConflict((conflict) =>
          conflict.column("response_id").doUpdateSet({ messages }),
        )
        .execute();
    await save("[1]");
    await save("[2]");
    const read = () =>
      database
        .selectFrom("llm_chat_responses")
        .select("messages")
        .where("response_id", "=", "r1")
        .executeTakeFirst();
    deepStrictEqual(await read(), { messages: "[2]" });
    const [stored] = await persistence.fetch(
      { name: "llm_chat_responses", columns: [], primaryKey: ["response_id"] },
      [JSON.stringify(["r1"])],
    );
    strictEqual(stored?.messages, "[2]");
    await rejects(
      database.selectFrom("llm_chat_responses").selectAll().execute(),
      /primary key/,
    );
    await database.transaction().execute(async (transaction) => {
      await transaction
        .insertInto("llm_response_memory")
        .values({ response_id: "r1", memory_state: "{}" })
        .execute();
      ok(
        await transaction
          .selectFrom("llm_response_memory")
          .select("memory_state")
          .where("response_id", "in", ["r1", "r2"])
          .executeTakeFirst(),
      );
    });
  } finally {
    await database.destroy();
  }
});
