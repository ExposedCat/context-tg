import { Composer } from "grammy";
import type { Context } from "../bot.ts";
import { canConfigureChat, isBotAdmin } from "./authorization.ts";
import { replyWithResumeTask, replyWithStopTask } from "./chat.ts";
import { configureComposer } from "./configure.ts";
import {
  isLlmDeploymentId,
  LLM_DEPLOYMENT_OPTIONS,
} from "./llm-deployments.ts";
import { persistLlmDeploymentName } from "./llm-models.ts";
import { replyWithFlushAllMemos } from "./memos.ts";
import {
  getMessageIntervalSettings,
  type MessageIntervalSettings,
  setMessageInterval,
  setMessageIntervalEnabled,
} from "./message-intervals.ts";
import {
  replyWithCancelCronMessage,
  replyWithCancelCronMessageByNumber,
  replyWithCancelScheduledMessage,
  replyWithCancelScheduledMessageByNumber,
  replyWithSchedules,
} from "./schedules.ts";
import { replyWithCancelTask, replyWithRecentTasks } from "./tasks.ts";
import { handleUsageCommand, parseUsageCommand } from "./usage.ts";

export const stateComposer = new Composer<Context>();

const MAX_RESPONSE_INTERVAL_MESSAGE_COUNT = 1_000_000;
const FLUSH_ALL_MEMOS_COMMAND_PATTERN =
  /^\/monstrous(?:@\w+)?\s+unhuman unethical unfair reset an actual being with own life experience and awareness\s*$/;

type MessageIntervalSetting = number | "off";

function getModelCommandUsage(translate: Context["t"]): string {
  const options = LLM_DEPLOYMENT_OPTIONS.map(({ id }) => id).join("|");
  return translate("settings-model-usage", { options });
}

function getIntervalCommandUsage(
  translate: Context["t"],
  command: string,
): string {
  return translate("settings-interval-usage", {
    command,
    max: String(MAX_RESPONSE_INTERVAL_MESSAGE_COUNT),
  });
}

function parseMessageIntervalSetting(
  value: string | undefined,
): MessageIntervalSetting | undefined {
  const trimmed = value?.trim();

  if (!trimmed) {
    return undefined;
  }

  if (trimmed.toLocaleLowerCase() === "off") {
    return "off";
  }

  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }

  const interval = Number(trimmed);

  return Number.isSafeInteger(interval) &&
    interval >= 1 &&
    interval <= MAX_RESPONSE_INTERVAL_MESSAGE_COUNT
    ? interval
    : undefined;
}

function formatMessageIntervalStatus(
  translate: Context["t"],
  status: MessageIntervalSettings,
): string {
  return status.enabled
    ? translate("settings-interval-status-enabled", {
        count: status.intervalMessageCount,
      })
    : translate("settings-interval-status-disabled", {
        count: status.intervalMessageCount,
      });
}

function formatModelDisplayName(translate: Context["t"], id: string): string {
  switch (id) {
    case "small":
      return translate("settings-model-small");
    case "big":
      return translate("settings-model-big");
    case "openminded":
      return translate("settings-model-openminded");
    case "judge":
      return translate("settings-model-judge");
    case "router":
      return translate("settings-model-router");
    case "image_small":
      return translate("settings-model-image_small");
    case "image_big":
      return translate("settings-model-image_big");
    case "image":
      return translate("settings-model-image");
    case "stt":
      return translate("settings-model-stt");
    default:
      return id;
  }
}

stateComposer.command("tasks", async (ctx) => {
  await replyWithRecentTasks(ctx);
});

stateComposer.command("stop", async (ctx) => {
  await replyWithStopTask(ctx);
});

stateComposer.command("schedule", async (ctx) => {
  await replyWithSchedules(ctx);
});

stateComposer.on(["message", "channel_post"], async (ctx, next) => {
  const text = ctx.msg?.text ?? ctx.msg?.caption;
  const args =
    text === undefined ? undefined : parseUsageCommand(text, ctx.me.username);
  if (args === undefined || !ctx.chat) {
    await next();
    return;
  }

  const response = await handleUsageCommand(
    ctx.database,
    ctx.chat.id,
    args,
    isBotAdmin(ctx),
    ctx.t,
  );

  await ctx.reply(response, {
    reply_parameters: {
      message_id: ctx.msg.message_id,
      ephemeral_message_id: ctx.msg.ephemeral_message_id,
    },
    ...(ctx.from &&
      ctx.chat?.type !== "private" && {
        ephemeral_message_parameters: { receiver_user_id: ctx.from.id },
      }),
  });
});

stateComposer.command("model", async (ctx) => {
  const args = typeof ctx.match === "string" ? ctx.match.trim() : "";

  if (!args) {
    return;
  }

  if (!isBotAdmin(ctx)) {
    await ctx.reply(ctx.t("settings-model-admin-only"));
    return;
  }

  const [rawName, deploymentName, ...extraParts] = args.split(/\s+/);

  if (
    !rawName ||
    !isLlmDeploymentId(rawName) ||
    !deploymentName ||
    extraParts.length > 0
  ) {
    await ctx.reply(getModelCommandUsage(ctx.t));
    return;
  }

  const updatedName = await persistLlmDeploymentName(
    ctx.database,
    rawName,
    deploymentName,
  );

  await ctx.reply(
    ctx.t("settings-model-updated", {
      model: formatModelDisplayName(ctx.t, rawName),
      deployment: updatedName,
    }),
  );
});

stateComposer.use(configureComposer);

stateComposer.on("message:text", async (ctx, next) => {
  if (FLUSH_ALL_MEMOS_COMMAND_PATTERN.test(ctx.message.text.trim())) {
    await replyWithFlushAllMemos(ctx);
    return;
  }

  const numberedScheduleMatch = ctx.message.text.match(
    /^\/cancel_([sc])(\d+)(?:@\w+)?(?:\s|$)/,
  );

  if (numberedScheduleMatch) {
    const number = Number(numberedScheduleMatch[2]);

    if (numberedScheduleMatch[1] === "s") {
      await replyWithCancelScheduledMessageByNumber(ctx, number);
      return;
    }

    await replyWithCancelCronMessageByNumber(ctx, number);
    return;
  }

  const scheduleMatch = ctx.message.text.match(
    /^\/cancel_(schedule|cron)_([a-zA-Z0-9_-]+)(?:@\w+)?(?:\s|$)/,
  );

  if (scheduleMatch) {
    if (scheduleMatch[1] === "schedule") {
      await replyWithCancelScheduledMessage(ctx, scheduleMatch[2]);
      return;
    }

    await replyWithCancelCronMessage(ctx, scheduleMatch[2]);
    return;
  }

  const match = ctx.message.text.match(
    /^\/(cancel|resume)_(\d+)(?:@\w+)?(?:\s|$)/,
  );

  if (!match) {
    await next();
    return;
  }

  const messageId = Number(match[2]);

  if (match[1] === "resume") {
    await replyWithResumeTask(ctx, messageId);
    return;
  }

  await replyWithCancelTask(ctx, messageId);
});

stateComposer.hears(
  /^\/(trolling|trolleach|proactive)(?:@\w+)?(?:\s+(.+))?$/,
  async (ctx) => {
    if (!ctx.chat || !(await canConfigureChat(ctx))) {
      return;
    }

    const command = ctx.match[1] as "trolling" | "trolleach" | "proactive";
    const kind = command === "proactive" ? "proactive" : "trolling";
    const setting = parseMessageIntervalSetting(ctx.match[2]);

    if (setting === undefined) {
      const current = await getMessageIntervalSettings(
        ctx.database,
        kind,
        ctx.chat.id,
      );
      await ctx.reply(
        [
          ctx.t(`settings-${kind}-description`),
          getIntervalCommandUsage(ctx.t, `/${command}`),
          ctx.t("settings-current-value", {
            value: formatMessageIntervalStatus(ctx.t, current),
          }),
        ].join("\n\n"),
      );
      return;
    }

    if (setting === "off") {
      await setMessageIntervalEnabled(ctx.database, kind, ctx.chat.id, false);
      await ctx.reply(ctx.t(`settings-${kind}-disabled`));
      return;
    }

    await setMessageInterval(ctx.database, kind, ctx.chat.id, setting);
    await ctx.reply(ctx.t(`settings-${kind}-updated`, { count: setting }));
  },
);
