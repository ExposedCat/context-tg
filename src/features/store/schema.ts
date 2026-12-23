// Tables kept by the document store. Generated from the final SQLite schema
// the bot used before its state moved to OpenSearch.

export type ColumnType = "integer" | "text";

export type ColumnSchema = {
  name: string;
  type: ColumnType;
  nullable?: boolean;
  default?: unknown;
};

export type UniqueConstraint = {
  columns: readonly string[];
  /** Partial uniqueness: only rows matching this predicate take part. */
  where?: (row: Readonly<Record<string, unknown>>) => boolean;
};

export type TableSchema = {
  name: string;
  columns: readonly ColumnSchema[];
  primaryKey: readonly string[];
  unique?: readonly UniqueConstraint[];
  /** Integer primary key assigned after the highest value ever used. */
  autoIncrement?: string;
  /**
   * Large tables are not cached in memory; every query must address rows by
   * primary key.
   */
  lazy?: boolean;
};

type ColumnOptions = { nullable?: boolean; default?: unknown };
const integer = (name: string, options: ColumnOptions = {}): ColumnSchema => ({
  name,
  type: "integer",
  ...options,
});
const text = (name: string, options: ColumnOptions = {}): ColumnSchema => ({
  name,
  type: "text",
  ...options,
});

export const STORE_TABLES: readonly TableSchema[] = [
  {
    name: "banished_automatic_responses",
    columns: [integer("chat_id"), integer("topic_id")],
    primaryKey: ["chat_id", "topic_id"],
  },
  {
    name: "calendar_challenges",
    columns: [
      integer("chat_id"),
      integer("user_id"),
      text("calendar_id"),
      text("token"),
      text("title"),
      text("day"),
      integer("created_at"),
      integer("expires_at"),
      integer("verified_at", { nullable: true }),
      integer("message_id", { nullable: true }),
      text("calendar_name", { default: "" }),
    ],
    primaryKey: ["chat_id"],
    unique: [{ columns: ["token"] }],
  },
  {
    name: "calendar_event_archives",
    columns: [
      integer("chat_id"),
      text("calendar_id"),
      text("event_id"),
      text("resource_json"),
      integer("saved_at"),
    ],
    primaryKey: ["chat_id", "calendar_id", "event_id"],
  },
  {
    name: "calendar_watches",
    columns: [
      integer("chat_id"),
      text("calendar_id"),
      text("verification_id"),
      text("registration_id"),
      integer("thread_id", { nullable: true }),
      integer("enabled", { default: 0 }),
      text("sync_token", { nullable: true }),
      integer("last_polled_at", { default: 0 }),
    ],
    primaryKey: ["chat_id", "calendar_id"],
  },
  {
    name: "chat_calendar_links",
    columns: [
      integer("chat_id"),
      text("calendar_id"),
      text("name"),
      text("time_zone"),
      integer("linked_by"),
      integer("verified_at"),
      text("verification_id"),
    ],
    primaryKey: ["chat_id", "calendar_id"],
  },
  {
    name: "chat_calendar_settings",
    columns: [integer("chat_id"), integer("enabled", { default: 0 })],
    primaryKey: ["chat_id"],
  },
  {
    name: "chat_calendars",
    columns: [
      integer("chat_id"),
      text("calendar_id"),
      text("name"),
      text("time_zone"),
      integer("linked_by"),
      integer("verified_at"),
      text("verification_id"),
    ],
    primaryKey: ["chat_id"],
  },
  {
    name: "chat_housik_trips",
    columns: [
      integer("chat_id"),
      text("trip_id"),
      integer("enabled_by"),
      integer("enabled_at"),
    ],
    primaryKey: ["chat_id", "trip_id"],
  },
  {
    name: "chat_llm_settings",
    columns: [
      integer("chat_id"),
      text("deployment"),
      text("key"),
      text("value", { nullable: true }),
    ],
    primaryKey: ["chat_id", "deployment", "key"],
  },
  {
    name: "chat_proactive_responses",
    columns: [
      integer("chat_id"),
      integer("message_count", { default: 0 }),
      integer("interval_message_count", { default: 100 }),
      integer("enabled", { default: 1 }),
    ],
    primaryKey: ["chat_id"],
  },
  {
    name: "chat_trolling",
    columns: [
      integer("chat_id"),
      integer("message_count", { default: 0 }),
      integer("interval_message_count", { default: 100 }),
      integer("enabled", { default: 1 }),
      text("trolling_mode", { default: "clean" }),
    ],
    primaryKey: ["chat_id"],
  },
  {
    name: "credit_limits",
    columns: [
      integer("chat_id"),
      integer("quota"),
      integer("unlimited", { default: 0 }),
    ],
    primaryKey: ["chat_id"],
  },
  {
    name: "credit_usage",
    columns: [
      integer("chat_id"),
      text("usage_date"),
      integer("used", { default: 0 }),
      integer("text_tokens", { default: 0 }),
    ],
    primaryKey: ["chat_id", "usage_date"],
  },
  {
    name: "cron_messages",
    columns: [
      text("id"),
      text("chat_id"),
      integer("thread_id", { nullable: true }),
      text("message"),
      text("short_elaboration", { nullable: true }),
      text("rrule"),
      text("starts_at"),
      text("timezone"),
      text("next_run_at", { nullable: true }),
      text("next_allowed_at", { nullable: true }),
      text("created_at"),
      text("status", { default: "active" }),
      text("last_sent_at", { nullable: true }),
      text("canceled_at", { nullable: true }),
      text("last_error", { nullable: true }),
    ],
    primaryKey: ["id"],
  },
  {
    name: "emoji_packs",
    columns: [text("name"), integer("position"), text("created_at")],
    primaryKey: ["name"],
  },
  {
    name: "global_emoji_packs",
    columns: [text("name"), integer("position"), text("created_at")],
    primaryKey: ["name"],
  },
  {
    name: "guest_response_threads",
    columns: [
      integer("chat_id"),
      text("response_fingerprint"),
      integer("trigger_message_id"),
      integer("thread_id"),
      text("agent_id", { nullable: true }),
      text("response_id"),
      text("inline_message_id", { nullable: true }),
      text("created_at"),
      text("updated_at"),
      text("conversation_key", { nullable: true }),
      integer("caller_id", { nullable: true }),
      text("content_fingerprint", { nullable: true }),
    ],
    primaryKey: ["chat_id", "response_fingerprint"],
  },
  {
    name: "guest_thread_links",
    columns: [
      text("conversation_key"),
      integer("chat_id"),
      integer("message_id"),
      integer("thread_id"),
      text("agent_id", { nullable: true }),
      text("agent_name", { nullable: true }),
      text("response_id", { nullable: true }),
    ],
    primaryKey: ["conversation_key", "chat_id", "message_id"],
  },
  {
    name: "images",
    columns: [
      text("id"),
      text("file_id"),
      text("created_at"),
      text("media_type", { default: "photo" }),
    ],
    primaryKey: ["id"],
  },
  {
    name: "pdfs",
    columns: [
      text("id"),
      text("file_id"),
      integer("chat_id", { nullable: true }),
      text("file_name", { nullable: true }),
      integer("file_size", { nullable: true }),
      text("created_at"),
    ],
    primaryKey: ["id"],
  },
  {
    name: "llm_chat_responses",
    columns: [
      text("response_id"),
      text("previous_response_id", { nullable: true }),
      text("messages"),
      text("created_at"),
      text("updated_at"),
    ],
    primaryKey: ["response_id"],
    lazy: true,
  },
  {
    name: "llm_response_memory",
    columns: [text("response_id"), text("memory_state")],
    primaryKey: ["response_id"],
    lazy: true,
  },
  {
    name: "llm_settings",
    columns: [text("key"), text("value", { nullable: true })],
    primaryKey: ["key"],
  },
  {
    name: "memos",
    columns: [
      integer("id"),
      integer("chat_id"),
      text("agent_id"),
      text("text"),
      text("created_at"),
      text("reviewed_at", { nullable: true }),
      text("bucket", { default: "chat" }),
      integer("user_id", { nullable: true }),
    ],
    primaryKey: ["id"],
    autoIncrement: "id",
  },
  {
    name: "message_journal",
    columns: [
      integer("chat_id"),
      integer("message_id"),
      integer("edit_date"),
      integer("observed_at"),
      text("revision"),
      text("payload", { nullable: true }),
      integer("next_attempt_at", { nullable: true }),
      integer("from_reply", { default: 0 }),
    ],
    primaryKey: ["chat_id", "message_id"],
  },
  {
    name: "poll_votes",
    columns: [
      text("poll_id"),
      text("voter_key"),
      integer("voter_id"),
      text("voter_name"),
      text("option_ids_json"),
      text("option_persistent_ids_json"),
      text("updated_at"),
    ],
    primaryKey: ["poll_id", "voter_key"],
  },
  {
    name: "polls",
    columns: [
      text("poll_id"),
      integer("chat_id"),
      integer("message_id"),
      integer("topic_id", { nullable: true }),
      integer("thread_id"),
      text("agent_id", { default: "normal" }),
      text("agent_name", { nullable: true }),
      text("response_id", { nullable: true }),
      text("question"),
      text("description", { nullable: true }),
      text("poll_type", { default: "regular" }),
      integer("is_anonymous", { default: 0 }),
      integer("allows_multiple_answers", { default: 0 }),
      integer("allows_revoting", { default: 1 }),
      integer("allow_adding_options", { default: 0 }),
      integer("hide_results_until_closes", { default: 0 }),
      text("options_json"),
      text("correct_option_ids_json", { nullable: true }),
      text("explanation", { nullable: true }),
      integer("total_voter_count", { default: 0 }),
      integer("is_closed", { default: 0 }),
      integer("close_date", { nullable: true }),
      text("watch_mode", { default: "none" }),
      integer("watch_min_voters", { nullable: true }),
      integer("watch_debounce_seconds", { default: 10 }),
      text("watch_note", { nullable: true }),
      integer("watch_expires_at", { nullable: true }),
      integer("wake_count", { default: 0 }),
      text("last_notified_snapshot_json", { nullable: true }),
      text("created_at"),
      text("updated_at"),
      text("closed_at", { nullable: true }),
    ],
    primaryKey: ["poll_id"],
    unique: [{ columns: ["chat_id", "message_id"] }],
  },
  {
    name: "scheduled_messages",
    columns: [
      text("id"),
      integer("chat_id"),
      integer("thread_id", { nullable: true }),
      text("message"),
      text("scheduled_at"),
      text("created_at"),
      text("status", { default: "scheduled" }),
      text("sent_at", { nullable: true }),
      text("canceled_at", { nullable: true }),
      text("last_error", { nullable: true }),
      text("short_elaboration", { nullable: true }),
    ],
    primaryKey: ["id"],
    unique: [
      {
        columns: ["chat_id", "scheduled_at"],
        where: (row) => row.status === "scheduled" || row.status === "sending",
      },
    ],
  },
  {
    name: "tasks",
    columns: [
      integer("chat_id"),
      integer("message_id"),
      text("task_text"),
      integer("started_at"),
      text("status", { default: "working" }),
      integer("finished_at", { nullable: true }),
      integer("thread_id", { nullable: true }),
    ],
    primaryKey: ["chat_id", "message_id"],
  },
  {
    name: "threads",
    columns: [
      integer("chat_id"),
      integer("message_id"),
      text("response_id", { nullable: true }),
      text("agent_id", { nullable: true }),
      integer("thread_id", { nullable: true }),
      text("agent_name", { nullable: true }),
    ],
    primaryKey: ["chat_id", "message_id"],
  },
  {
    name: "user_settings",
    columns: [
      integer("user_id"),
      integer("finance_mcp_enabled", { default: 0 }),
      integer("calendar_mcp_enabled", { default: 0 }),
    ],
    primaryKey: ["user_id"],
  },
  {
    name: "voice_transcriptions",
    columns: [text("file_unique_id"), text("text"), text("created_at")],
    primaryKey: ["file_unique_id"],
  },
];

export function getRowId(
  table: TableSchema,
  row: Readonly<Record<string, unknown>>,
): string {
  return JSON.stringify(table.primaryKey.map((column) => row[column] ?? null));
}
