import { test } from "bun:test";
import { deepStrictEqual, rejects, strictEqual } from "node:assert";

const testUrl = Bun.env.OPENSEARCH_TEST_URL;

test.skipIf(!testUrl)(
  "the OpenSearch store keeps state across restarts and requires a verified import",
  async () => {
    if (!testUrl) throw new Error("OPENSEARCH_TEST_URL is required.");
    const prefix = `context-store-test-${crypto.randomUUID().slice(0, 8)}`;
    Bun.env.OPENSEARCH_URL = testUrl;
    Bun.env.OPENSEARCH_STORE_PREFIX = prefix;
    const { initDatabase } = await import("../database.ts");
    const {
      createOpenSearchPersistence,
      requireVerifiedStore,
      storeMetaIndexName,
      STORE_VERIFICATION_ID,
    } = await import("./persistence.ts");
    const { archiveRequest } = await import("../opensearch-messages.ts");
    try {
      await rejects(requireVerifiedStore(1), /has not been imported/);
      const first = await initDatabase(createOpenSearchPersistence())();
      // Large conversation snapshots go through a lazy table.
      const messages = JSON.stringify(
        Array.from({ length: 2_000 }, (_, index) => ({
          role: "user",
          content: `message ${index} ${"x".repeat(200)}`,
        })),
      );
      await first.transaction().execute(async (transaction) => {
        await transaction
          .insertInto("llm_chat_responses")
          .values({
            response_id: "resp_1",
            messages,
            created_at: "t",
            updated_at: "t",
          })
          .execute();
        await transaction
          .insertInto("tasks")
          .values({
            chat_id: -1001756869879,
            message_id: 1,
            thread_id: 1,
            task_text: "hello",
            started_at: "2026-12-03 20:00:00",
            status: "working",
          })
          .execute();
      });
      await first
        .insertInto("memos")
        .values({
          chat_id: 1,
          agent_id: "normal",
          bucket: "chat",
          text: "remember",
          created_at: "now",
        })
        .execute();
      await first
        .insertInto("llm_settings")
        .values({ key: "gone", value: "1" })
        .execute();
      await first
        .deleteFrom("llm_settings")
        .where("key", "=", "gone")
        .execute();
      await first.destroy();

      const second = await initDatabase(createOpenSearchPersistence())();
      const task = await second
        .selectFrom("tasks")
        .selectAll()
        .executeTakeFirstOrThrow();
      strictEqual(task.chat_id, -1001756869879);
      strictEqual(task.status, "failed", "startup fails interrupted tasks");
      strictEqual(
        (
          await second
            .selectFrom("llm_chat_responses")
            .select("messages")
            .where("response_id", "=", "resp_1")
            .executeTakeFirstOrThrow()
        ).messages,
        messages,
      );
      deepStrictEqual(
        await second.selectFrom("llm_settings").selectAll().execute(),
        [],
      );
      strictEqual(
        (
          await second
            .insertInto("memos")
            .values({
              chat_id: 1,
              agent_id: "normal",
              bucket: "chat",
              text: "again",
              created_at: "now",
            })
            .executeTakeFirst()
        ).insertId,
        2n,
        "auto-increment continues after a restart",
      );
      await second.destroy();

      await archiveRequest(
        `/${storeMetaIndexName()}/_doc/${STORE_VERIFICATION_ID}?refresh=true`,
        { verified: true },
        "PUT",
      );
      await requireVerifiedStore(1);
    } finally {
      await fetch(`${testUrl}/${prefix}-*`, { method: "DELETE" });
    }
  },
  60_000,
);
