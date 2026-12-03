import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { Kysely } from "kysely";
import {
  type BanishedAutomaticResponsesTable,
  migrateBanishedAutomaticResponses,
} from "./banish.ts";
import {
  type CalendarChallengeTable,
  type ChatCalendarSettingsTable,
  type ChatCalendarTable,
  migrateCalendars,
} from "./calendar-settings.ts";
import {
  type CalendarEventArchiveTable,
  type CalendarWatchTable,
  migrateCalendarOperations,
} from "./calendar-storage.ts";
import {
  type EmojiPacksTable,
  type GlobalEmojiPacksTable,
  migrateEmojiPacks,
} from "./emoji-packs.ts";
import { APP_ENV } from "./env.ts";
import { type ImagesTable, migrateImages } from "./images.ts";
import {
  type LlmResponseHistoryTable,
  migrateLlmResponseHistory,
} from "./llm-chat-responses.ts";
import {
  type ChatLlmSettingsTable,
  type LlmSettingsTable,
  loadLlmSettings,
  migrateLlmSettings,
} from "./llm-models.ts";
import { type MemosTable, migrateMemos } from "./memos.ts";
import {
  type MessageJournalTable,
  migrateMessageJournal,
} from "./message-journal.ts";
import {
  type ChatProactiveResponsesTable,
  migrateProactiveResponses,
} from "./proactive.ts";
import {
  type CronMessagesTable,
  migrateSchedules,
  type ScheduledMessagesTable,
} from "./schedules.ts";
import { createSqliteDialect, openSqlite } from "./sqlite.ts";
import { migrateTasks, type TasksTable } from "./tasks.ts";
import {
  type GuestResponseThreadsTable,
  type GuestThreadLinksTable,
  migrateThreads,
  type ThreadsTable,
} from "./threads.ts";
import { type ChatTrollingTable, migrateTrolling } from "./trolling.ts";
import {
  type ChatUsageLimitsTable,
  type ChatUsageTable,
  migrateUsage,
} from "./usage.ts";
import {
  migrateUserSettings,
  type UserSettingsTable,
} from "./user-settings.ts";
import {
  migrateVoiceTranscriptions,
  type VoiceTranscriptionsTable,
} from "./voice-transcription.ts";

export type DatabaseSchema = {
  banished_automatic_responses: BanishedAutomaticResponsesTable;
  chat_calendars: ChatCalendarTable;
  chat_calendar_links: ChatCalendarTable;
  calendar_event_archives: CalendarEventArchiveTable;
  calendar_watches: CalendarWatchTable;
  chat_calendar_settings: ChatCalendarSettingsTable;
  calendar_challenges: CalendarChallengeTable;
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
  images: ImagesTable;
  voice_transcriptions: VoiceTranscriptionsTable;
};

export type Database = Kysely<DatabaseSchema>;

async function ensureDatabaseDirectory(databasePath: string) {
  if (databasePath === ":memory:") {
    return;
  }

  await mkdir(dirname(databasePath), { recursive: true });
}

export function initDatabase(databasePath = APP_ENV.SQLITE_PATH) {
  const connect = async (): Promise<Database> => {
    await ensureDatabaseDirectory(databasePath);

    const database = new Kysely<DatabaseSchema>({
      dialect: createSqliteDialect(openSqlite(databasePath)),
    });

    await migrateThreads(database);
    await migrateLlmResponseHistory(database);
    await migrateLlmSettings(database);
    await migrateUserSettings(database);
    await migrateCalendars(database);
    await migrateCalendarOperations(database);
    await migrateTasks(database);
    await migrateSchedules(database);
    await migrateUsage(database);
    await migrateProactiveResponses(database);
    await migrateTrolling(database);
    await migrateBanishedAutomaticResponses(database);
    await migrateEmojiPacks(database);
    await migrateMemos(database);
    await migrateImages(database);
    await migrateMessageJournal(database);
    await migrateVoiceTranscriptions(database);
    await loadLlmSettings(database);

    return database;
  };

  return connect;
}
