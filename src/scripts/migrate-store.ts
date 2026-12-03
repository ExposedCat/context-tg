// Copies the bot's SQLite state into the OpenSearch store and verifies it.
//
//   bun run migrate:store --precopy          large tables, while the bot runs
//   bun run migrate:store --sources-stopped  everything, with the bot stopped
//
// The final run writes the marker the bot requires at startup and refuses to
// run again afterwards, because that would overwrite newer state.

import { Database as Sqlite } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { APP_ENV } from "../features/env.ts";
import { archiveRequest } from "../features/opensearch-messages.ts";
import type { Row } from "../features/store/engine.ts";
import {
  ensureStoreIndex,
  readStoreIndex,
  STORE_VERIFICATION_ID,
  storeIndexName,
  storeMetaIndexName,
  writeStoreChanges,
} from "../features/store/persistence.ts";
import {
  getRowId,
  STORE_TABLES,
  type TableSchema,
} from "../features/store/schema.ts";

const BATCH_SIZE = 200;
// Conversation snapshots reach tens of megabytes, so batches are also
// bounded by size.
const BATCH_BYTES = 4 * 1024 * 1024;
const RETRY_DELAYS_MS = [2_000, 5_000, 15_000];
const PRECOPY_ID = "store:precopy";
// Rows changed this close to the pre-copy start are copied again in full.
const PRECOPY_MARGIN_MS = 10 * 60_000;
// Fields that show whether a large row changed since it was copied.
const FINGERPRINTS: Record<string, readonly string[]> = {
  llm_chat_responses: ["updated_at"],
};

type Totals = Record<string, number>;

function isTransient(error: unknown): boolean {
  const detail = error as { name?: string; status?: number };
  return (
    detail?.name === "TimeoutError" ||
    error instanceof TypeError ||
    (typeof detail?.status === "number" && detail.status >= 500)
  );
}

/** Retries idempotent steps that failed for transient reasons. */
async function withRetry<T>(step: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await step();
    } catch (error) {
      const wait = RETRY_DELAYS_MS[attempt];
      if (wait === undefined || !isTransient(error)) throw error;
      log("retrying after", (error as Error).name, (error as Error).message);
      await Bun.sleep(wait);
    }
  }
}

function rowBytes(row: Row): number {
  let bytes = 0;
  for (const value of Object.values(row))
    bytes += typeof value === "string" ? value.length : 16;
  return bytes;
}

function log(...args: unknown[]) {
  console.log(new Date().toISOString(), ...args);
}

async function getMeta<T>(id: string): Promise<T | undefined> {
  await ensureStoreIndex(storeMetaIndexName());
  try {
    const result = await archiveRequest<{ found?: boolean; _source?: T }>(
      `/${storeMetaIndexName()}/_doc/${encodeURIComponent(id)}`,
    );
    return result.found ? result._source : undefined;
  } catch (error) {
    if ((error as { status?: number }).status === 404) return undefined;
    throw error;
  }
}

/** Stored documents by id, optionally limited to some fields. */
async function getStored(
  table: TableSchema,
  ids: readonly string[],
  fields?: readonly string[],
): Promise<Map<string, Row>> {
  const query = fields ? `?_source_includes=${fields.join(",")}` : "";
  const result = await archiveRequest<{
    docs: { _id: string; found?: boolean; _source?: Row; error?: unknown }[];
  }>(`/_mget${query}`, {
    docs: ids.map((id) => ({ _index: storeIndexName(table.name), _id: id })),
  });
  const stored = new Map<string, Row>();
  for (const doc of result.docs) {
    if (doc.error) throw new Error(`OpenSearch could not read ${doc._id}.`);
    if (doc.found && doc._source) stored.set(doc._id, doc._source);
  }
  return stored;
}

async function putMeta(id: string, document: object, create = false) {
  await archiveRequest(
    `/${storeMetaIndexName()}/${create ? "_create" : "_doc"}/${encodeURIComponent(id)}?refresh=wait_for`,
    document,
    "PUT",
  );
}

function hasTable(sqlite: Sqlite, name: string): boolean {
  return Boolean(
    sqlite
      .query("select 1 from sqlite_master where type = 'table' and name = ?")
      .get(name),
  );
}

function toStoreRow(table: TableSchema, source: Row): Row {
  const row: Row = {};
  for (const column of table.columns)
    row[column.name] =
      column.name in source && source[column.name] !== undefined
        ? source[column.name]
        : (column.default ?? null);
  return row;
}

async function recreateIndex(index: string): Promise<void> {
  await archiveRequest(
    `/${encodeURIComponent(index)}`,
    undefined,
    "DELETE",
  ).catch((error: { status?: number }) => {
    if (error.status !== 404) throw error;
  });
  await ensureStoreIndex(index);
}

async function countIndex(index: string): Promise<number> {
  await archiveRequest(
    `/${encodeURIComponent(index)}/_refresh`,
    undefined,
    "POST",
  );
  const result = await archiveRequest<{ count: number }>(
    `/${encodeURIComponent(index)}/_count`,
  );
  return result.count;
}

/** Small tables: copy everything and compare every row. */
async function copyCachedTable(
  sqlite: Sqlite,
  table: TableSchema,
): Promise<number> {
  await recreateIndex(storeIndexName(table.name));
  const source = hasTable(sqlite, table.name)
    ? (sqlite.query(`select * from "${table.name}"`).all() as Row[])
    : [];
  const expected = new Map(
    source.map((raw) => {
      const row = toStoreRow(table, raw);
      return [getRowId(table, row), row] as const;
    }),
  );
  if (expected.size !== source.length)
    throw new Error(`${table.name} has duplicate primary keys.`);
  const changes = [...expected].map(([id, row]) => ({
    table: table.name,
    id,
    row,
  }));
  for (let start = 0; start < changes.length; start += 1_000)
    await writeStoreChanges(changes.slice(start, start + 1_000));
  const stored = await readStoreIndex(table);
  if (stored.length !== expected.size)
    throw new Error(
      `${table.name}: copied ${stored.length} of ${expected.size} rows.`,
    );
  for (const { id, row } of stored)
    if (!isDeepStrictEqual(row, expected.get(id)))
      throw new Error(`${table.name} row ${id} does not match the source.`);
  return expected.size;
}

/** Large tables: copy rows that are missing or changed, verifying each write. */
async function syncLazyTable(
  sqlite: Sqlite,
  table: TableSchema,
  rewriteSince?: number,
): Promise<{ total: number; written: number }> {
  if (!hasTable(sqlite, table.name)) return { total: 0, written: 0 };
  const fingerprint = FINGERPRINTS[table.name];
  let total = 0;
  let written = 0;
  let batch: Row[] = [];
  let batchBytes = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    const rows = batch.map((raw) => toStoreRow(table, raw));
    batch = [];
    batchBytes = 0;
    await withRetry(() => syncRows(rows));
    total += rows.length;
    if (Math.floor(total / 5_000) !== Math.floor((total - rows.length) / 5_000))
      log(table.name, { total, written });
  };
  const syncRows = async (rows: Row[]) => {
    const ids = rows.map((row) => getRowId(table, row));
    const current = await getStored(table, ids, fingerprint);
    const changed = rows.filter((row, index) => {
      const existing = current.get(ids[index] as string);
      if (!existing) return true;
      if (
        rewriteSince !== undefined &&
        typeof row.updated_at === "string" &&
        Date.parse(row.updated_at) >= rewriteSince
      )
        return true;
      return fingerprint
        ? fingerprint.some((field) => existing[field] !== row[field])
        : !isDeepStrictEqual(existing, row);
    });
    if (changed.length > 0) {
      await writeStoreChanges(
        changed.map((row) => ({
          table: table.name,
          id: getRowId(table, row),
          row,
        })),
      );
      const copies = await getStored(
        table,
        changed.map((row) => getRowId(table, row)),
      );
      for (const row of changed)
        if (!isDeepStrictEqual(copies.get(getRowId(table, row)), row))
          throw new Error(
            `${table.name} row ${getRowId(table, row)} does not match the source.`,
          );
      written += changed.length;
    }
  };
  for (const row of sqlite
    .query(`select * from "${table.name}"`)
    .iterate() as IterableIterator<Row>) {
    batch.push(row);
    batchBytes += rowBytes(row);
    if (batch.length >= BATCH_SIZE || batchBytes >= BATCH_BYTES) await flush();
  }
  await flush();
  return { total, written };
}

/** Tables the bot no longer uses are kept verbatim for reference. */
async function copyLegacyTables(sqlite: Sqlite): Promise<Totals> {
  const known = new Set(STORE_TABLES.map(({ name }) => name));
  const totals: Totals = {};
  const legacy = (
    sqlite
      .query(
        "select name from sqlite_master where type = 'table' and name not like 'sqlite_%'",
      )
      .all() as { name: string }[]
  )
    .map(({ name }) => name)
    .filter((name) => !known.has(name));
  for (const name of legacy) {
    const index = storeIndexName(`legacy-${name}`);
    await recreateIndex(index);
    const rows = sqlite
      .query(`select rowid as __rowid, * from "${name}"`)
      .all() as Row[];
    for (let start = 0; start < rows.length; start += 1_000) {
      const lines = rows.slice(start, start + 1_000).flatMap((row) => [
        JSON.stringify({
          index: { _index: index, _id: String(row.__rowid) },
        }),
        JSON.stringify(row),
      ]);
      const result = await archiveRequest<{ errors: boolean }>(
        "/_bulk",
        `${lines.join("\n")}\n`,
      );
      if (result.errors)
        throw new Error(`Could not copy legacy table ${name}.`);
    }
    const copied = await countIndex(index);
    if (copied !== rows.length)
      throw new Error(
        `Legacy table ${name}: copied ${copied} of ${rows.length} rows.`,
      );
    totals[`legacy:${name}`] = rows.length;
  }
  return totals;
}

export async function migrateStore(
  sqlitePath: string,
  mode: "precopy" | "final",
): Promise<Totals> {
  if (!APP_ENV.OPENSEARCH_URL) throw new Error("Set OPENSEARCH_URL.");
  if (await getMeta(STORE_VERIFICATION_ID))
    throw new Error(
      "The store is already verified and in use. Importing again would overwrite newer state.",
    );
  const sqlite = new Sqlite(sqlitePath, { readonly: true });
  try {
    // One read transaction gives a consistent snapshot of every table.
    sqlite.exec("BEGIN");
    const lazy = STORE_TABLES.filter((table) => table.lazy);
    const totals: Totals = {};

    if (mode === "precopy") {
      const startedAt = Date.now();
      for (const table of lazy) {
        await ensureStoreIndex(table);
        const { total, written } = await syncLazyTable(sqlite, table);
        log("pre-copied", table.name, { total, written });
        totals[table.name] = total;
      }
      await putMeta(PRECOPY_ID, { started_at: startedAt, totals });
      return totals;
    }

    const precopy = await getMeta<{ started_at: number }>(PRECOPY_ID);
    const rewriteSince =
      precopy === undefined
        ? undefined
        : precopy.started_at - PRECOPY_MARGIN_MS;
    for (const table of STORE_TABLES) {
      if (table.lazy) {
        await ensureStoreIndex(table);
        const { total, written } = await syncLazyTable(
          sqlite,
          table,
          rewriteSince,
        );
        const stored = await countIndex(storeIndexName(table.name));
        if (stored !== total)
          throw new Error(
            `${table.name}: the store holds ${stored} rows, the source ${total}.`,
          );
        log("synced", table.name, { total, written });
        totals[table.name] = total;
      } else {
        totals[table.name] = await copyCachedTable(sqlite, table);
        log("copied", table.name, totals[table.name]);
      }
    }
    Object.assign(totals, await copyLegacyTables(sqlite));
    await putMeta(
      STORE_VERIFICATION_ID,
      { verified: true, created_at: new Date().toISOString(), totals },
      true,
    );
    return totals;
  } finally {
    sqlite.close();
  }
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const mode = args.includes("--precopy")
    ? "precopy"
    : args.includes("--sources-stopped")
      ? "final"
      : undefined;
  if (!mode || args.length !== 1)
    throw new Error(
      "Usage: bun run migrate:store --precopy | --sources-stopped. Stop the bot before the final import.",
    );
  const totals = await migrateStore(APP_ENV.SQLITE_PATH, mode);
  log(mode === "final" ? "Verified state import" : "Pre-copy done", totals);
}
