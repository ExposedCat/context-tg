import { createDebug } from "@grammyjs/debug";
import { I18n, type I18nFlavor } from "@grammyjs/i18n";
import {
  type OpenTelemetryContext,
  openTelemetry,
  type SpanDefinitions,
} from "@grammyjs/opentelemetry";
import { limit } from "@grammyjs/ratelimiter";
import { run } from "@grammyjs/runner";
import { DiagLogLevel } from "@opentelemetry/api";
import { Bot, type Context as GrammyContext, type Transformer } from "grammy";
import { safelyMaybeSendAutomaticResponse } from "./features/automatic-responses.ts";
import { banishComposer } from "./features/banish.ts";
import { calendarComposer } from "./features/calendar.ts";
import { startCalendarWatchDispatcher } from "./features/calendar-watch.ts";
import {
  chatComposer,
  handlePollWakeRequest,
  isSmartForwardUpdate,
} from "./features/chat.ts";
import type { Database } from "./features/database.ts";
import {
  createEmojiPackTransformer,
  emojiPacksComposer,
} from "./features/emoji-packs.ts";
import {
  createMessageIndexTransformer,
  messagesComposer,
  rememberIncomingMessages,
  rememberVoiceBeforeTranscription,
  setIndexedTextMessageHandler,
  startMessageIndexDispatcher,
} from "./features/messages.ts";
import { pollsComposer, startPollDispatcher } from "./features/polls.ts";
import { createPrivateTopicMiddleware } from "./features/private-topics.ts";
import { startScheduleDispatcher } from "./features/schedules.ts";
import { stateComposer } from "./features/state.ts";
import type { BotTelemetryEvents } from "./features/telemetry.ts";
import { tripsComposer } from "./features/trips.ts";
import { voiceTranscriptionComposer } from "./features/voice-transcription.ts";
import { delay } from "./utils/async.ts";

const RUNNER_CONCURRENCY = 500;
const USER_RATE_LIMIT_TIME_FRAME_MS = 2000;
const USER_RATE_LIMIT_MAX_UPDATES = 10;
const TELEGRAM_RATE_LIMIT_RETRY_DELAY_MS = 3000;
const TELEGRAM_RATE_LIMIT_MAX_RETRIES = 5;
const BOT_COMMAND_LOCALES = ["ru", "uk", "de"] as const;
const BOT_COMMANDS = [
  {
    command: "help",
    descriptionKey: "command-help-description",
    is_ephemeral: true,
  },
  {
    command: "settings",
    descriptionKey: "command-settings-description",
    is_ephemeral: true,
  },
  {
    command: "banish",
    descriptionKey: "command-banish-description",
    is_ephemeral: true,
  },
  {
    command: "emoji",
    descriptionKey: "command-emoji-description",
    is_ephemeral: true,
  },
  { command: "packs", descriptionKey: "command-packs-description" },
  { command: "tasks", descriptionKey: "command-tasks-description" },
  { command: "stop", descriptionKey: "command-stop-description" },
  { command: "schedule", descriptionKey: "command-schedule-description" },
  {
    command: "calendar",
    descriptionKey: "command-calendar-description",
    is_ephemeral: true,
  },
  {
    command: "trips",
    descriptionKey: "command-trips-description",
    is_ephemeral: true,
  },
  {
    command: "usage",
    descriptionKey: "command-usage-description",
    is_ephemeral: true,
  },
] as const;

const logDebug = createDebug("app:bot:debug");
const logError = createDebug("app:bot:error");

export type Context = GrammyContext &
  I18nFlavor &
  OpenTelemetryContext<SpanDefinitions, BotTelemetryEvents> & {
    database: Database;
  };

function createTelegramRateLimitRetryTransformer(): Transformer {
  return async (prev, method, payload, signal) => {
    for (
      let retries = 0;
      retries <= TELEGRAM_RATE_LIMIT_MAX_RETRIES;
      retries++
    ) {
      const response = await prev(method, payload, signal);

      if (
        response.ok ||
        response.error_code !== 429 ||
        retries === TELEGRAM_RATE_LIMIT_MAX_RETRIES
      ) {
        return response;
      }

      logDebug("Telegram rate limit hit, retrying API request", {
        method,
        retry: retries + 1,
        maxRetries: TELEGRAM_RATE_LIMIT_MAX_RETRIES,
        delayMs: TELEGRAM_RATE_LIMIT_RETRY_DELAY_MS,
      });

      await delay(
        TELEGRAM_RATE_LIMIT_RETRY_DELAY_MS,
        signal as unknown as AbortSignal,
        new Error("Telegram API retry aborted"),
      );
    }

    throw new Error("Telegram API retry loop exited unexpectedly");
  };
}

export function initBot(token: string, database: Database) {
  const bot = new Bot<Context>(token);
  const { telemetryMiddleware, telemetryTransformer } = openTelemetry<
    SpanDefinitions,
    BotTelemetryEvents
  >("context-tg", {
    logLevel: DiagLogLevel.WARN,
  });
  bot.api.config.use(createTelegramRateLimitRetryTransformer());
  bot.api.config.use(createEmojiPackTransformer(database, bot.api));
  bot.api.config.use(telemetryTransformer);
  bot.api.config.use(createMessageIndexTransformer(database, bot.api));
  setIndexedTextMessageHandler(safelyMaybeSendAutomaticResponse);

  const i18n = new I18n<Context>({
    directory: "locales",
    defaultLocale: "en",
  });

  const limitUserUpdates = limit({
    timeFrame: USER_RATE_LIMIT_TIME_FRAME_MS,
    limit: USER_RATE_LIMIT_MAX_UPDATES,
    alwaysReply: true,
    onLimitExceeded: async (ctx: Context) => {
      await rememberIncomingMessages(ctx);
    },
  });
  bot.use(createPrivateTopicMiddleware());
  bot.use(telemetryMiddleware);
  bot.use((ctx, next) => {
    ctx.database = database;
    return next();
  });
  bot.use(async (ctx, next) => {
    // Smart forwards and poll state updates have their own batching/debouncing.
    if (
      ctx.poll ||
      ctx.pollAnswer ||
      (await isSmartForwardUpdate(ctx, database))
    )
      return await next();
    return await limitUserUpdates(ctx, next);
  });

  bot.use(i18n);

  bot.use(rememberVoiceBeforeTranscription);
  bot.use(voiceTranscriptionComposer);
  bot.use(messagesComposer);
  bot.use(pollsComposer);
  bot.use(banishComposer);
  bot.use(emojiPacksComposer);
  bot.use(calendarComposer);
  bot.use(tripsComposer);
  bot.use(stateComposer);
  bot.use(chatComposer);

  bot.catch((error) => logError("Grammy error", { error }));

  return async () => {
    await bot.init();
    const getLocalizedCommands = (locale: string, ephemeral: boolean) =>
      BOT_COMMANDS.map(({ command, descriptionKey, ...options }) => ({
        command,
        description: i18n.t(locale, descriptionKey),
        ...(ephemeral ? options : {}),
      }));

    // Private chats can't send ephemeral commands, so they get the menu without
    // the flag. Writing each scope also replaces menus left by earlier deploys,
    // since group and private scopes take precedence over the default one.
    for (const [type, ephemeral] of [
      ["default", false],
      ["all_private_chats", false],
      ["all_group_chats", true],
    ] as const) {
      const scope = { type };
      await bot.api.setMyCommands(getLocalizedCommands("en", ephemeral), {
        scope,
      });
      for (const locale of BOT_COMMAND_LOCALES) {
        await bot.api.setMyCommands(getLocalizedCommands(locale, ephemeral), {
          scope,
          language_code: locale,
        });
      }
    }

    await startScheduleDispatcher(database, bot.api);
    await startPollDispatcher(database, bot.api, (event) =>
      handlePollWakeRequest(database, bot.api, event),
    );
    startCalendarWatchDispatcher(database, bot.api);
    startMessageIndexDispatcher(database, bot.api);
    await bot.api.deleteWebhook();

    run(bot, {
      runner: { fetch: { allowed_updates: [] } },
      sink: { concurrency: RUNNER_CONCURRENCY },
    });
  };
}
