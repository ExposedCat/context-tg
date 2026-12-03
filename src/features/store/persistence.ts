import { APP_ENV } from "../env.ts";
import { archiveRequest } from "../opensearch-messages.ts";
import type { Row, StoreChange, StorePersistence } from "./engine.ts";
import type { TableSchema } from "./schema.ts";

/**
 * Keeps rows in this process. Used by tests and local runs. `lazy` makes large
 * tables behave as they do with OpenSearch.
 */
export function createMemoryPersistence({
  lazy = false,
}: {
  lazy?: boolean;
} = {}): StorePersistence {
  const tables = new Map<string, Map<string, Row>>();
  const table = (name: string) => {
    let rows = tables.get(name);
    if (!rows) {
      rows = new Map();
      tables.set(name, rows);
    }
    return rows;
  };
  return {
    lazy,
    async load(schema) {
      return [...table(schema.name).values()].map((row) =>
        structuredClone(row),
      );
    },
    async fetch(schema, ids) {
      const rows = table(schema.name);
      return ids.flatMap((id) => {
        const row = rows.get(id);
        return row ? [structuredClone(row)] : [];
      });
    },
    async write(changes) {
      for (const { table: name, id, row } of changes) {
        if (row) table(name).set(id, structuredClone(row));
        else table(name).delete(id);
      }
    },
  };
}

export const STORE_VERIFICATION_ID = "store:verified-v1";
const BULK_BYTES = 8 * 1024 * 1024;

export function storeIndexName(table: string): string {
  return `${APP_ENV.OPENSEARCH_STORE_PREFIX}-${table}`;
}

export function storeMetaIndexName(): string {
  return `${APP_ENV.OPENSEARCH_STORE_PREFIX}--meta`;
}

function indexPath(index: string, suffix = ""): string {
  return `/${encodeURIComponent(index)}${suffix}`;
}

function errorType(error: unknown): string | undefined {
  return error && typeof error === "object" && "type" in error
    ? (error.type as string | undefined)
    : undefined;
}

export async function ensureStoreIndex(
  table: TableSchema | string,
): Promise<void> {
  const name = typeof table === "string" ? table : storeIndexName(table.name);
  try {
    await archiveRequest(
      indexPath(name),
      {
        settings: {
          "index.number_of_replicas": 0,
          "index.codec": "best_compression",
        },
        // Rows are only addressed by id, so nothing is indexed.
        mappings: { dynamic: false, properties: {} },
      },
      "PUT",
    );
  } catch (error) {
    if (errorType(error) !== "resource_already_exists_exception") throw error;
  }
}

/** Requires the marker written after a verified import of the bot's state. */
export async function requireVerifiedStore(
  attempts = 60,
  retryDelayMs = 2_000,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await archiveRequest<{ _source?: { verified?: boolean } }>(
        indexPath(storeMetaIndexName(), `/_doc/${STORE_VERIFICATION_ID}`),
      );
      if (result._source?.verified !== true) break;
      return;
    } catch (error) {
      const status =
        error && typeof error === "object" && "status" in error
          ? Number(error.status)
          : undefined;
      if (attempt >= attempts || (status !== undefined && status < 500)) break;
      await Bun.sleep(retryDelayMs);
    }
  }
  throw new Error(
    "The OpenSearch state store has not been imported and verified. Run bun run migrate:store first.",
  );
}

type ScrollResponse = {
  _scroll_id?: string;
  hits: { hits: { _id: string; _source: Row }[] };
};

async function scrollAll(
  index: string,
  size = 1000,
): Promise<{ id: string; row: Row }[]> {
  const rows: { id: string; row: Row }[] = [];
  let response = await archiveRequest<ScrollResponse>(
    indexPath(index, "/_search?scroll=2m"),
    { size, query: { match_all: {} } },
  );
  try {
    while (response.hits.hits.length > 0) {
      for (const hit of response.hits.hits)
        rows.push({ id: hit._id, row: hit._source });
      if (!response._scroll_id) break;
      response = await archiveRequest<ScrollResponse>("/_search/scroll", {
        scroll: "2m",
        scroll_id: response._scroll_id,
      });
    }
  } finally {
    if (response._scroll_id)
      await archiveRequest(
        "/_search/scroll",
        { scroll_id: response._scroll_id },
        "DELETE",
      ).catch(() => {});
  }
  return rows;
}

export async function readStoreIndex(table: TableSchema) {
  const index = storeIndexName(table.name);
  // Searches only see refreshed writes; make the latest ones visible first.
  await archiveRequest(indexPath(index, "/_refresh"), undefined, "POST");
  return scrollAll(index);
}

export async function writeStoreChanges(
  changes: readonly StoreChange[],
): Promise<void> {
  let lines: string[] = [];
  let bytes = 0;
  let count = 0;
  const send = async () => {
    if (lines.length === 0) return;
    const body = `${lines.join("\n")}\n`;
    const expected = count;
    lines = [];
    bytes = 0;
    count = 0;
    const result = await archiveRequest<{
      items: Record<
        string,
        { _id: string; status: number; error?: { type?: string } }
      >[];
    }>("/_bulk", body);
    if (result.items.length !== expected)
      throw new Error("OpenSearch did not acknowledge every state change.");
    for (const item of result.items) {
      const [action, outcome] = Object.entries(item)[0] ?? [];
      if (!outcome) throw new Error("OpenSearch returned an empty bulk item.");
      if (action === "delete" && outcome.status === 404) continue;
      if (outcome.status >= 300)
        throw new Error(
          `OpenSearch rejected a state change for ${outcome._id}: ${outcome.status} ${outcome.error?.type ?? ""}`,
        );
    }
  };
  for (const { table, id, row } of changes) {
    const action = JSON.stringify(
      row
        ? { index: { _index: storeIndexName(table), _id: id } }
        : { delete: { _index: storeIndexName(table), _id: id } },
    );
    const document = row ? JSON.stringify(row) : undefined;
    const size = action.length + (document?.length ?? 0) + 2;
    if (bytes + size > BULK_BYTES) await send();
    lines.push(action);
    if (document) lines.push(document);
    bytes += size;
    count++;
  }
  await send();
}

export async function fetchStoreRows(
  table: TableSchema,
  ids: readonly string[],
): Promise<Row[]> {
  if (ids.length === 0) return [];
  const result = await archiveRequest<{
    docs: { _id: string; found?: boolean; _source?: Row; error?: unknown }[];
  }>("/_mget", {
    docs: ids.map((id) => ({ _index: storeIndexName(table.name), _id: id })),
  });
  return result.docs.flatMap((doc) => {
    if (doc.error) throw new Error(`OpenSearch could not read ${doc._id}.`);
    return doc.found && doc._source ? [doc._source] : [];
  });
}

/** Stores the bot's state in one OpenSearch index per table. */
export function createOpenSearchPersistence(): StorePersistence {
  return {
    lazy: true,
    ensure: ensureStoreIndex,
    async load(table) {
      return (await readStoreIndex(table)).map(({ row }) => row);
    },
    fetch: fetchStoreRows,
    write: writeStoreChanges,
  };
}
