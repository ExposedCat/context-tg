import { Kysely } from "kysely";
import type { BanishedAutomaticResponsesTable } from "./banish.ts";
import type {
  CalendarChallengeTable,
  ChatCalendarSettingsTable,
  ChatCalendarTable,
} from "./calendar-settings.ts";
import type {
  CalendarEventArchiveTable,
  CalendarWatchTable,
} from "./calendar-storage.ts";
import type { EmojiPacksTable, GlobalEmojiPacksTable } from "./emoji-packs.ts";
import type { ChatHousikTripTable } from "./housik-mcp.ts";
import type { ImagesTable } from "./images.ts";
import type { LlmResponseHistoryTable } from "./llm-chat-responses.ts";
import {
  type ChatLlmSettingsTable,
  type LlmSettingsTable,
  loadLlmSettings,
} from "./llm-models.ts";
import type { MemosTable } from "./memos.ts";
import type { MessageJournalTable } from "./message-journal.ts";
import type { PdfsTable } from "./pdfs.ts";
import type { PollsTable, PollVotesTable } from "./polls.ts";
import type { ChatProactiveResponsesTable } from "./proactive.ts";
import type { CronMessagesTable, ScheduledMessagesTable } from "./schedules.ts";
import { StoreDialect } from "./store/dialect.ts";
import { DocumentStore, type StorePersistence } from "./store/engine.ts";
import { createMemoryPersistence } from "./store/persistence.ts";
import { failInterruptedTasks, type TasksTable } from "./tasks.ts";
import type {
  GuestResponseThreadsTable,
  GuestThreadLinksTable,
  ThreadsTable,
} from "./threads.ts";
import type { ChatTrollingTable } from "./trolling.ts";
import type { ChatUsageLimitsTable, ChatUsageTable } from "./usage.ts";
import type { UserSettingsTable } from "./user-settings.ts";
import type { VoiceTranscriptionsTable } from "./voice-transcription.ts";

export type DatabaseSchema = {
  banished_automatic_responses: BanishedAutomaticResponsesTable;
  chat_calendars: ChatCalendarTable;
  chat_calendar_links: ChatCalendarTable;
  calendar_event_archives: CalendarEventArchiveTable;
  calendar_watches: CalendarWatchTable;
  chat_calendar_settings: ChatCalendarSettingsTable;
  calendar_challenges: CalendarChallengeTable;
  chat_housik_trips: ChatHousikTripTable;
  user_settings: UserSettingsTable;
  threads: ThreadsTable;
  guest_response_threads: GuestResponseThreadsTable;
  guest_thread_links: GuestThreadLinksTable;
  llm_chat_responses: LlmResponseHistoryTable;
  llm_response_memory: { response_id: string; memory_state: string };
  llm_settings: LlmSettingsTable;
  chat_llm_settings: ChatLlmSettingsTable;
  tasks: TasksTable;
  scheduled_messages: ScheduledMessagesTable;
  cron_messages: CronMessagesTable;
  credit_limits: ChatUsageLimitsTable;
  credit_usage: ChatUsageTable;
  chat_proactive_responses: ChatProactiveResponsesTable;
  chat_trolling: ChatTrollingTable;
  emoji_packs: EmojiPacksTable;
  global_emoji_packs: GlobalEmojiPacksTable;
  memos: MemosTable;
  message_journal: MessageJournalTable;
  polls: PollsTable;
  poll_votes: PollVotesTable;
  images: ImagesTable;
  pdfs: PdfsTable;
  voice_transcriptions: VoiceTranscriptionsTable;
};

export type Database = Kysely<DatabaseSchema>;

/**
 * Opens the bot's state store. Production passes OpenSearch persistence;
 * without it, state lives in memory, which tests use.
 */
export function initDatabase(
  persistence: StorePersistence = createMemoryPersistence(),
) {
  return async (): Promise<Database> => {
    const store = new DocumentStore(persistence);
    await store.load();
    const database = new Kysely<DatabaseSchema>({
      dialect: new StoreDialect(store),
    });
    await failInterruptedTasks(database);
    await loadLlmSettings(database);
    return database;
  };
}
