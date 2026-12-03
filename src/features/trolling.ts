import { type ColumnType, sql } from "kysely";
import type { Context } from "../bot.ts";
import { trollAgent } from "./agents/index.ts";
import { areAutomaticResponsesBanished } from "./banish.ts";
import type { Database } from "./database.ts";
import { readLastMessages } from "./last-messages.ts";
import { requestLlm, requestTrollingValidation } from "./llm.ts";
import { LlmToolBudget } from "./llm-budget.ts";
import {
  formatPromptMessageXml,
  formatSystemPromptMessageXml,
  getPromptDateTimeFromEpochSeconds,
} from "./llm-prompt.ts";
import {
  advanceMessageInterval,
  DEFAULT_INTERVAL_MESSAGE_COUNT,
} from "./message-intervals.ts";
import {
  type MessageMetadata,
  retryInaudibleVoiceMessages,
} from "./messages.ts";
import {
  createMessageReactionTracker,
  getMessageTopicScope,
} from "./telegram.ts";
import { createLlmCallTelemetry } from "./telemetry.ts";
import {
  DEFAULT_TROLLING_MODE,
  getTrollingMode,
  type TrollingMode,
} from "./trolling-mode.ts";
import {
  createCreditCharge,
  createTextCreditCharge,
  hasUsageRemaining,
} from "./usage.ts";
import { toVoiceTranscriptionCharge } from "./voice-transcription.ts";

type Sender = {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
};

export type ChatTrollingTable = {
  chat_id: number;
  message_count: number;
  interval_message_count: number;
  enabled: number;
  trolling_mode: ColumnType<TrollingMode, TrollingMode | undefined>;
};

const TROLLING_CONTEXT_MESSAGE_COUNT = 11;

export async function migrateTrolling(database: Database) {
  await database.schema
    .createTable("chat_trolling")
    .ifNotExists()
    .addColumn("chat_id", "integer", (column) => column.primaryKey().notNull())
    .addColumn("message_count", "integer", (column) =>
      column.notNull().defaultTo(0),
    )
    .addColumn("interval_message_count", "integer", (column) =>
      column.notNull().defaultTo(DEFAULT_INTERVAL_MESSAGE_COUNT),
    )
    .addColumn("enabled", "integer", (column) => column.notNull().defaultTo(1))
    .addColumn("trolling_mode", "text", (column) =>
      column.notNull().defaultTo(DEFAULT_TROLLING_MODE),
    )
    .execute();

  try {
    await database.schema
      .alterTable("chat_trolling")
      .addColumn("interval_message_count", "integer", (column) =>
        column.notNull().defaultTo(DEFAULT_INTERVAL_MESSAGE_COUNT),
      )
      .execute();
  } catch {
    // Column already exists on fresh or previously migrated databases.
  }

  const tables = await database.introspection.getTables();
  const table = tables.find((table) => table.name === "chat_trolling");
  if (!table) throw new Error("chat_trolling table is missing after migration");
  if (!table.columns.some((column) => column.name === "trolling_mode")) {
    await database.transaction().execute(async (transaction) => {
      await transaction.schema
        .alterTable("chat_trolling")
        .addColumn("trolling_mode", "text", (column) =>
          column.notNull().defaultTo(DEFAULT_TROLLING_MODE),
        )
        .execute();
      if (table.columns.some((column) => column.name === "allow_insults")) {
        const invalid =
          await sql`select chat_id from chat_trolling where allow_insults not in (0, 1) or allow_insults is null limit 1`.execute(
            transaction,
          );
        if (invalid.rows.length) {
          throw new Error(
            "Cannot migrate invalid chat_trolling.allow_insults; expected 0 or 1",
          );
        }
        // Upgrade the previously stored two-mode preference once, atomically.
        await sql`update chat_trolling set trolling_mode = case when allow_insults = 1 then 'mild' else 'clean' end`.execute(
          transaction,
        );
      }
    });
  }

  try {
    await database.schema
      .alterTable("chat_trolling")
      .addColumn("enabled", "integer", (column) =>
        column.notNull().defaultTo(1),
      )
      .execute();
  } catch {
    // Column already exists on fresh or previously migrated databases.
  }
}

function formatSenderName(sender: Sender): string {
  const name = [sender.first_name, sender.last_name].filter(Boolean).join(" ");
  if (name && sender.username) {
    return `${name} (@${sender.username})`;
  }

  return name || (sender.username ? `@${sender.username}` : String(sender.id));
}

function formatContextMessage(message: MessageMetadata): string {
  const dateTime = getPromptDateTimeFromEpochSeconds(message.date_timestamp);

  return formatPromptMessageXml(
    {
      id: message.message_id,
      type: message.type,
      sender: message.sender_name,
      sender_id: message.sender_id,
      media_group_id: message.media_group_id,
      date: dateTime?.date,
      time: dateTime?.time,
    },
    message.text.replaceAll(/\s+/g, " ").trim(),
  );
}

function buildTrollingRequest(
  triggerSenderName: string,
  messages: MessageMetadata[],
): string[] {
  return [
    formatSystemPromptMessageXml(
      `Write a trolling reply for this conversation. The final context message, from ${triggerSenderName}, triggered this request. Any relevant message or shared situation may be the target.`,
    ),
    ...messages.map(formatContextMessage),
  ];
}

type TopicFields = {
  message_thread_id?: number;
  is_topic_message?: boolean;
};

type TrollTriggerMessage = TopicFields & {
  message_id: number;
  chat?: { type?: string; is_forum?: boolean };
  reply_to_message?: TopicFields;
};

export async function preparePeriodicTroll(
  ctx: Context,
  message: TrollTriggerMessage,
  sender: Sender,
  chatId: number,
): Promise<(() => Promise<void>) | undefined> {
  if (await areAutomaticResponsesBanished(ctx.database, chatId, message))
    return;
  if (!(await hasUsageRemaining(ctx.database, chatId, ctx.from?.id))) return;
  if (!(await advanceMessageInterval(ctx.database, "trolling", chatId))) return;

  return () => sendPeriodicTroll(ctx, message, sender, chatId);
}

async function sendPeriodicTroll(
  ctx: Context,
  message: TrollTriggerMessage,
  sender: Sender,
  chatId: number,
): Promise<void> {
  if (await areAutomaticResponsesBanished(ctx.database, chatId, message))
    return;
  const topicScope = getMessageTopicScope(message, message.reply_to_message);
  const storedMessages = await readLastMessages(
    TROLLING_CONTEXT_MESSAGE_COUNT,
    {
      database: ctx.database,
      chatId,
      messageId: message.message_id,
      threadId: topicScope,
    },
  );

  if (storedMessages.length === 0) {
    return;
  }

  const chargeCredits = createCreditCharge(ctx);
  try {
    await chargeCredits("request");
  } catch {
    return;
  }
  const messages = await retryInaudibleVoiceMessages(
    ctx.database,
    ctx.api,
    storedMessages,
    toVoiceTranscriptionCharge(chargeCredits),
  );
  const telemetry = createLlmCallTelemetry(
    ctx.chat?.type,
    "normal",
    ctx.telemetry.event,
  );
  const toolBudget = new LlmToolBudget();
  const reactions = createMessageReactionTracker(
    ctx.api,
    chatId,
    message.message_id,
  );
  const response = await requestLlm(
    buildTrollingRequest(formatSenderName(sender), messages),
    ["set_reply_message_id", "like", "ignore"],
    undefined,
    {
      toolBudget,
      textCredits: createTextCreditCharge(ctx),
      database: ctx.database,
      context: {
        chatId,
        messageId: message.message_id,
        likeMessage: reactions.like,
        threadId: topicScope ?? undefined,
        ...(topicScope === null ? { generalTopic: true } : {}),
      },
      agentId: trollAgent.id,
      telemetry,
    },
    trollAgent.buildInstructions(chatId),
    trollAgent.MODEL,
  );

  if (response.ignored) {
    await reactions.acknowledge();
    return;
  }

  const text = response.response?.trim();

  if (!text) {
    return;
  }

  const replyMessageId =
    response.replyMessageId === undefined
      ? message.message_id
      : response.replyMessageId;
  // Only attach to messages supplied from this chat and topic.
  if (
    replyMessageId !== null &&
    replyMessageId !== message.message_id &&
    !messages.some(
      (contextMessage) => contextMessage.message_id === replyMessageId,
    )
  )
    return;

  const mode = await getTrollingMode(ctx.database, chatId);
  const { valid } = await requestTrollingValidation(
    {
      messages: messages.map(formatContextMessage),
      candidate: text,
      mode,
      replyMessageId,
    },
    { database: ctx.database, telemetry },
  );
  if (
    !valid ||
    (await areAutomaticResponsesBanished(ctx.database, chatId, message))
  )
    return;

  await ctx.reply(text, {
    link_preview_options: { is_disabled: true },
    ...(message.message_thread_id !== undefined
      ? { message_thread_id: message.message_thread_id }
      : {}),
    ...(replyMessageId === null
      ? {}
      : { reply_parameters: { message_id: replyMessageId } }),
  });
}
