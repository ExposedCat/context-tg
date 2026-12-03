import { Database as Sqlite } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { APP_ENV } from "../features/env.ts";
import type { MessageJournalTable } from "../features/message-journal.ts";
import {
  getCollectionPath,
  isMessageMetadata,
  type MessageMetadata,
  qdrantRequest,
} from "../features/messages.ts";
import {
  ARCHIVE_MIGRATION_ID,
  type ArchiveMessage,
  archiveMessage,
  archiveMessageId,
  archivePath,
  archiveRequest,
  MESSAGE_VECTOR_DIMENSIONS,
  messageArchiveMapping,
} from "../features/opensearch-messages.ts";

type LegacyPoint = {
  id: string | number;
  payload?: Partial<MessageMetadata>;
  vector?: unknown;
};

type ImportMessage = ArchiveMessage & { import_run: string };
type Write = { id: string; document: Record<string, unknown> };

const BATCH_SIZE = 200;
// Qdrant pages are read in order while this many batches are written and
// verified at once.
const CONCURRENT_BATCHES = 4;

async function getDocuments<T>(ids: string[]): Promise<Map<string, T>> {
  if (ids.length === 0) return new Map();
  const response = await archiveRequest<{
    docs: { _id: string; found?: boolean; _source?: T; error?: unknown }[];
  }>(archivePath("/_mget"), { ids });
  if (response.docs.length !== ids.length)
    throw new Error("OpenSearch returned an incomplete verification response.");
  const found = new Map<string, T>();
  for (const doc of response.docs) {
    if (doc.error)
      throw new Error(`OpenSearch could not read document ${doc._id}.`);
    if (doc.found && doc._source) found.set(doc._id, doc._source);
  }
  return found;
}

async function writeAndVerify(writes: Write[]): Promise<void> {
  const lines = writes.flatMap(({ id, document }) => [
    JSON.stringify({
      index: { _index: APP_ENV.OPENSEARCH_MESSAGES_INDEX, _id: id },
    }),
    JSON.stringify(document),
  ]);
  const result = await archiveRequest<{
    items: {
      index: { _id: string; status: number; error?: { type: string } };
    }[];
  }>("/_bulk", `${lines.join("\n")}\n`);
  if (result.items.length !== writes.length)
    throw new Error(
      "OpenSearch did not acknowledge every document in the batch.",
    );
  for (const { index } of result.items) {
    if (index.status >= 300)
      throw new Error(
        `Import failed for ${index._id}: ${index.status} ${index.error?.type ?? ""}`,
      );
  }
  const copies = await getDocuments(writes.map(({ id }) => id));
  for (const { id, document } of writes) {
    // The source is JSON. Compare numbers and fields after removing undefined keys.
    if (
      !isDeepStrictEqual(copies.get(id), JSON.parse(JSON.stringify(document)))
    ) {
      throw new Error(`Imported document ${id} does not match the source.`);
    }
  }
}

async function createUnverifiedIndex(): Promise<void> {
  try {
    await archiveRequest(archivePath(), messageArchiveMapping(), "PUT");
  } catch (error) {
    if (
      !(
        error &&
        typeof error === "object" &&
        "type" in error &&
        error.type === "resource_already_exists_exception"
      )
    )
      throw error;
  }
  if ((await getDocuments([ARCHIVE_MIGRATION_ID])).has(ARCHIVE_MIGRATION_ID)) {
    throw new Error(
      "This index is already verified. Use a new index name for a new migration.",
    );
  }
}

function checkedMessage(
  payload: Partial<MessageMetadata> | undefined,
  source: string,
): MessageMetadata {
  if (
    payload &&
    isMessageMetadata(payload) &&
    Number.isSafeInteger(payload.chat_id) &&
    Number.isSafeInteger(payload.message_id) &&
    payload.message_id > 0
  ) {
    const botId = Number(APP_ENV.BOT_TOKEN.split(":", 1)[0]);
    return payload.sender_id === botId
      ? { ...payload, sent_by_agent: true }
      : payload;
  }
  throw new Error(
    `${source} has no usable Telegram message identity or payload. Cutover is blocked.`,
  );
}

// Telegram never addresses message 0. Guest commands were stored that way;
// they keep their raw source copy but get no message document.
function isUnaddressable(payload: Partial<MessageMetadata> | undefined) {
  return (
    payload !== undefined &&
    isMessageMetadata(payload) &&
    Number.isSafeInteger(payload.chat_id) &&
    payload.message_id === 0
  );
}

function withEmbedding(
  document: ArchiveMessage,
  vector?: unknown,
): ArchiveMessage {
  if (document.deleted) return document;
  if (
    Array.isArray(vector) &&
    vector.length === MESSAGE_VECTOR_DIMENSIONS &&
    vector.every(
      (value) => typeof value === "number" && Number.isFinite(value),
    ) &&
    vector.some((value) => value !== 0)
  )
    return { ...document, vector };
  return { ...document, embedding_due_at: 0 };
}

async function qdrantCount(): Promise<number> {
  const response = await qdrantRequest<{ count: number }>(
    getCollectionPath("/points/count?consistency=all"),
    {
      method: "POST",
      body: JSON.stringify({ exact: true }),
      signal: AbortSignal.timeout(30_000),
    },
  );
  return response.result.count;
}

async function importQdrant(run: string): Promise<number> {
  const expected = await qdrantCount();
  let scanned = 0;
  let offset: string | number | undefined;
  const claims = new Map<string, { legacyId: string; done?: Promise<void> }>();
  const inFlight: Promise<void>[] = [];
  do {
    const { result } = await qdrantRequest<{
      points: LegacyPoint[];
      next_page_offset?: string | number | null;
    }>(getCollectionPath("/points/scroll?consistency=all"), {
      method: "POST",
      body: JSON.stringify({
        limit: BATCH_SIZE,
        with_payload: true,
        with_vector: true,
        offset,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const sources = result.points.map((point) => ({
      id: `source:qdrant:${String(point.id)}`,
      document: { record_type: "qdrant_source", import_run: run, point },
    }));
    const batch = result.points.flatMap((point) => {
      const legacyId = String(point.id);
      if (isUnaddressable(point.payload)) return [];
      const message = checkedMessage(point.payload, `Qdrant point ${legacyId}`);
      const id = archiveMessageId(message.chat_id, message.message_id);
      const document: ImportMessage = {
        ...withEmbedding(
          archiveMessage(message.chat_id, message.message_id, message),
          point.vector,
        ),
        import_run: run,
        legacy_id: legacyId,
        revision: `legacy:${legacyId}`,
        edit_date: message.edited_at ?? 0,
        observed_at: 0,
      };
      return [{ id, document, legacyId }];
    });
    // Every point keeps its verbatim source copy. When several points represent
    // the same Telegram message, the highest legacy ID becomes the message
    // document. Claims are planned in page order before any write starts, and
    // a batch replacing an earlier batch's document waits for that write.
    const changes = new Map<string, ImportMessage>();
    const earlier = new Set<Promise<void>>();
    for (const { id, document, legacyId } of batch) {
      const claim = claims.get(id);
      if (claim && claim.legacyId >= legacyId) continue;
      if (claim?.done) earlier.add(claim.done);
      changes.set(id, document);
      claims.set(id, { legacyId });
    }
    const writes: Write[] = [
      ...sources,
      ...[...changes].map(([id, document]) => ({ id, document })),
    ];
    const done = (async () => {
      await Promise.all(earlier);
      if (writes.length > 0) await writeAndVerify(writes);
    })();
    // Failures surface when the batch is awaited below.
    done.catch(() => {});
    for (const id of changes.keys()) {
      const claim = claims.get(id);
      if (claim) claim.done = done;
    }
    inFlight.push(done);
    if (inFlight.length >= CONCURRENT_BATCHES) await inFlight.shift();
    scanned += result.points.length;
    const next = result.next_page_offset ?? undefined;
    if (next !== undefined && next === offset)
      throw new Error("Qdrant scroll did not advance.");
    offset = next;
  } while (offset !== undefined);
  await Promise.all(inFlight);

  if (scanned !== expected || (await qdrantCount()) !== expected)
    throw new Error(
      `Qdrant changed during import or pagination was incomplete. Expected ${expected}, copied ${scanned}.`,
    );
  return scanned;
}

type SourceJournalRow = Omit<MessageJournalTable, "from_reply"> & {
  from_reply?: number;
};

function hasMatchingVectorInput(
  left: MessageMetadata | undefined,
  right: MessageMetadata,
): boolean {
  return (
    left !== undefined &&
    left.text === right.text &&
    left.sender_name === right.sender_name &&
    isDeepStrictEqual(left.media, right.media)
  );
}

async function importJournalBatch(
  rows: SourceJournalRow[],
  run: string,
): Promise<void> {
  const ids = rows.map((row) => archiveMessageId(row.chat_id, row.message_id));
  const legacy = await getDocuments<ImportMessage>(ids);
  const writes = rows.flatMap((row, index) => {
    const id = ids[index];
    const previous = legacy.get(id);
    const message =
      row.payload === null
        ? null
        : checkedMessage(JSON.parse(row.payload), `SQLite message ${id}`);
    if (
      message &&
      (row.chat_id !== message.chat_id || row.message_id !== message.message_id)
    )
      throw new Error(
        `SQLite message ${id} has a different identity in its payload.`,
      );
    const vector =
      message && hasMatchingVectorInput(previous?.message, message)
        ? previous?.vector
        : undefined;
    const canonical = withEmbedding(
      archiveMessage(row.chat_id, row.message_id, message),
      vector,
    );
    // The existing journal will already retry these rows after cutover.
    if (row.next_attempt_at !== null) delete canonical.embedding_due_at;
    return [
      {
        id: `source:sqlite:${row.chat_id}:${row.message_id}`,
        document: { record_type: "sqlite_source", import_run: run, row },
      },
      {
        id,
        document: {
          ...canonical,
          import_run: run,
          revision: row.revision,
          edit_date: row.edit_date,
          observed_at: row.observed_at,
        },
      },
    ];
  });
  await writeAndVerify(writes);
}

async function importJournal(sqlite: Sqlite, run: string): Promise<number> {
  const exists = sqlite
    .query(
      "select 1 from sqlite_master where type = 'table' and name = 'message_journal'",
    )
    .get();
  if (!exists) return 0;
  const expected = sqlite
    .query<{ total: number }, []>(
      "select count(*) as total from message_journal",
    )
    .get()?.total;
  const rows = sqlite.query<SourceJournalRow, []>(
    "select * from message_journal order by chat_id, message_id",
  );
  let batch: SourceJournalRow[] = [];
  let scanned = 0;
  for (const row of rows.iterate()) {
    batch.push(row);
    if (batch.length < BATCH_SIZE) continue;
    await importJournalBatch(batch, run);
    scanned += batch.length;
    batch = [];
  }
  if (batch.length > 0) {
    await importJournalBatch(batch, run);
    scanned += batch.length;
  }
  if (scanned !== expected)
    throw new Error(
      `SQLite changed during import or pagination was incomplete. Expected ${expected}, copied ${scanned}.`,
    );
  return scanned;
}

async function count(query: Record<string, unknown>): Promise<number> {
  const result = await archiveRequest<{
    count: number;
    _shards: { failed: number };
  }>(archivePath("/_count"), { query });
  if (result._shards.failed > 0)
    throw new Error(
      "OpenSearch archive verification could not read every shard.",
    );
  return result.count;
}

export async function migrateMessageArchive(
  sqlitePath: string,
  emptyQdrant: boolean,
): Promise<{ qdrant: number; sqlite: number; messages: number }> {
  if (emptyQdrant && APP_ENV.QDRANT_URL)
    throw new Error(
      "Unset QDRANT_URL to explicitly initialize an archive without a Qdrant source.",
    );
  if (!emptyQdrant && !APP_ENV.QDRANT_URL)
    throw new Error(
      "Set QDRANT_URL for import, or explicitly pass --empty-qdrant for an empty source.",
    );
  const sqlite = new Sqlite(sqlitePath, { readonly: true });
  const run = crypto.randomUUID();
  try {
    sqlite.exec("BEGIN");
    await createUnverifiedIndex();
    const qdrant = emptyQdrant ? 0 : await importQdrant(run);
    const journal = await importJournal(sqlite, run);
    await archiveRequest(archivePath("/_refresh"), undefined, "POST");
    const [copiedQdrant, copiedJournal, previousCount, messages] =
      await Promise.all([
        count({ term: { record_type: "qdrant_source" } }),
        count({ term: { record_type: "sqlite_source" } }),
        count({ bool: { must_not: [{ term: { import_run: run } }] } }),
        count({ term: { record_type: "message" } }),
      ]);
    if (
      copiedQdrant !== qdrant ||
      copiedJournal !== journal ||
      previousCount !== 0
    )
      throw new Error(
        "Target totals do not match this import. Leave the source untouched and retry into a fresh index.",
      );
    if (!emptyQdrant && (await qdrantCount()) !== qdrant)
      throw new Error("Qdrant changed before cutover.");
    const totals = { qdrant, sqlite: journal, messages };
    await archiveRequest(
      archivePath(`/_create/${ARCHIVE_MIGRATION_ID}?refresh=wait_for`),
      {
        verified: true,
        created_at: new Date().toISOString(),
        totals,
      },
      "PUT",
    );
    return totals;
  } finally {
    sqlite.close();
  }
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (
    !args.includes("--sources-stopped") ||
    args.some((arg) => arg !== "--sources-stopped" && arg !== "--empty-qdrant")
  )
    throw new Error(
      "Usage: bun run migrate:message-archive --sources-stopped [--empty-qdrant]. Stop all source writers before importing.",
    );
  const totals = await migrateMessageArchive(
    APP_ENV.SQLITE_PATH,
    args.includes("--empty-qdrant"),
  );
  console.log("Verified message archive import", totals);
}
