import { Composer, GrammyError } from "grammy";
import type { Context } from "../bot.ts";
import { escapeHtml, escapeHtmlAttribute } from "../utils/text.ts";
import { canConfigureChat, isBotAdmin } from "./authorization.ts";
import {
  getCalendarMcpEnabled,
  setCalendarMcpEnabled,
} from "./calendar-settings.ts";
import { listEmojiPacks, removeEmojiPack } from "./emoji-packs.ts";
import { LLM_DEPLOYMENT_OPTIONS } from "./llm-deployments.ts";
import {
  getChatDebugMode,
  getChatProgressEnabled,
  getChatRouterEnabled,
  getChatVoiceTranscriptionEnabled,
  getGlobalReasoningEffort,
  isLlmSettingsDeployment,
  type LlmSettingsDeployment,
  parseReasoningSetting,
  persistChatDebugMode,
  persistChatProgressEnabled,
  persistChatRouterEnabled,
  persistChatVoiceTranscriptionEnabled,
  persistGlobalReasoningEffort,
} from "./llm-models.ts";
import {
  getMessageIntervalSettings,
  setMessageIntervalEnabled,
} from "./message-intervals.ts";
import {
  getTrollingMode,
  isTrollingMode,
  setTrollingMode,
  TROLLING_MODES,
} from "./trolling-mode.ts";
import { getFinanceMcpEnabled, setFinanceMcpEnabled } from "./user-settings.ts";

export const configureComposer = new Composer<Context>();
const EFFORTS = ["none", "low", "medium", "high", "xhigh"] as const;
type Page = "menu" | "emoji" | "models" | "trolling" | "proactive" | "effort";

function button(label: string, action: string, style?: string): string {
  return `<tg-button type="callback_data"${style ? ` style="${style}"` : ""} data="cfg:${escapeHtmlAttribute(action)}">${escapeHtml(label)}</tg-button>`;
}

function toggle(ctx: Context, action: string, enabled: boolean): string {
  return button(
    ctx.t(enabled ? "configure-enabled" : "configure-disabled"),
    action,
    enabled ? "success" : "danger",
  );
}

async function packKey(name: string): Promise<string> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(name),
  );
  return Array.from(new Uint8Array(hash).slice(0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function buildRichConfigureMessage(
  ctx: Context,
  page: Page = "menu",
  selected?: LlmSettingsDeployment,
): Promise<{ html: string; skip_entity_detection: true }> {
  if (!ctx.chat) throw new Error("Configure requires a chat");
  const chatId = ctx.chat.id;
  const t = (key: string) => escapeHtml(ctx.t(key));
  const configure = (target: string, active = false) =>
    button(ctx.t("configure-button"), target, active ? "primary" : undefined);
  let html: string;
  if (page === "menu") {
    const rows: string[] = [];
    const canConfigure = await canConfigureChat(ctx);
    if (canConfigure)
      rows.push(`<p>${t("configure-emoji")} ${configure("emoji")}</p>`);
    if (isBotAdmin(ctx)) {
      rows.push(`<p>${t("configure-models")} ${configure("models")}</p>`);
      const enabled = await getChatDebugMode(ctx.database, ctx.chat.id);
      rows.push(
        `<p>${t("settings-kind-debug")} ${toggle(ctx, `debug:${enabled ? "off" : "on"}`, enabled)}</p>`,
      );
    }
    if (canConfigure || ctx.chat.type === "private") {
      const progressEnabled = await getChatProgressEnabled(
        ctx.database,
        chatId,
      );
      rows.push(
        `<p>${t("configure-progress")} ${toggle(ctx, `progress:${progressEnabled ? "off" : "on"}`, progressEnabled)}</p>`,
      );
      const routerEnabled = await getChatRouterEnabled(ctx.database, chatId);
      rows.push(
        `<p>${t("configure-router")} ${toggle(ctx, `router:${routerEnabled ? "off" : "on"}`, routerEnabled)}</p>`,
      );
      const voiceEnabled = await getChatVoiceTranscriptionEnabled(
        ctx.database,
        chatId,
      );
      rows.push(
        `<p>${t("configure-voice")} ${toggle(ctx, `voice:${voiceEnabled ? "off" : "on"}`, voiceEnabled)}</p>`,
      );
      const calendarEnabled = await getCalendarMcpEnabled(ctx.database, chatId);
      rows.push(
        `<p>${t("configure-calendar-mcp")} ${toggle(ctx, `calendar:${chatId}:${calendarEnabled ? "off" : "on"}`, calendarEnabled)}</p>`,
      );
    }
    if (canConfigure) {
      rows.push(`<p>${t("configure-trolling")} ${configure("trolling")}</p>`);
      rows.push(`<p>${t("configure-proactive")} ${configure("proactive")}</p>`);
    }
    if (isBotAdmin(ctx))
      rows.push(`<p>${t("configure-effort")} ${configure("effort")}</p>`);
    if (ctx.from) {
      const enabled = await getFinanceMcpEnabled(ctx.database, ctx.from.id);
      rows.push(
        `<p>${t("configure-finance-mcp")} ${toggle(ctx, `finance:${ctx.from.id}:${enabled ? "off" : "on"}`, enabled)}</p>`,
      );
    }
    html = rows.join("\n");
  } else if (page === "emoji") {
    const packs = await listEmojiPacks(ctx.database);
    const items = await Promise.all(
      packs.map(
        async (pack) =>
          `<li>${escapeHtml(pack.name)} ${button(ctx.t("configure-remove"), `remove:${await packKey(pack.name)}`)}</li>`,
      ),
    );
    html = items.length
      ? `<ul>${items.join("")}</ul>`
      : `<p>${t("configure-no-emoji")}</p>`;
  } else if (page === "models") {
    html = `<table><tr><th>${t("configure-kind")}</th><th>${t("configure-deployment")}</th></tr>${LLM_DEPLOYMENT_OPTIONS.map((model) => `<tr><td>${escapeHtml(model.id.startsWith("image") || model.id === "stt" ? ctx.t(`settings-model-${model.id}`) : model.id)}</td><td>${escapeHtml(model.deploymentName || ctx.t("settings-model-not-set"))}</td></tr>`).join("")}</table><p>${t("configure-model-usage")}</p>`;
  } else if (page === "trolling" || page === "proactive") {
    const status = await getMessageIntervalSettings(
      ctx.database,
      page,
      ctx.chat.id,
    );
    html = `<p>${escapeHtml(ctx.t(`configure-${page}-description`, { count: status.intervalMessageCount }))}</p><p>${toggle(ctx, `${page}:${status.enabled ? "off" : "on"}`, status.enabled)}${status.enabled ? ` · <code>/${page} ${status.intervalMessageCount}</code>` : ""}</p>`;
    if (page === "trolling") {
      const mode = await getTrollingMode(ctx.database, chatId);
      html += `<p>${t("configure-trolling-mode")}</p><tg-button-row>${TROLLING_MODES.map((value) => button(ctx.t(`trolling-mode-${value}`), `trolling-mode:${value}`, mode === value ? "primary" : undefined)).join("")}</tg-button-row>`;
    }
  } else {
    const models = await Promise.all(
      LLM_DEPLOYMENT_OPTIONS.filter((model) => model.withReasoning).map(
        async (model) => {
          const effort = await getGlobalReasoningEffort(ctx.database, model.id);
          return { id: model.id, effort };
        },
      ),
    );
    const rows = models.map(({ id, effort }) => {
      const active = selected === "all" || selected === id;
      const cell = (value: string) =>
        `<td>${active ? `<mark>${escapeHtml(value)}</mark>` : escapeHtml(value)}</td>`;
      return `<tr>${cell(id)}${cell(ctx.t(`settings-value-${effort ?? "null"}`))}<td>${configure(`effort:${id}`, active)}</td></tr>`;
    });
    html = `<table><tr><th>${t("configure-kind")}</th><th>${t("configure-effort")}</th><th>${t("configure-button")}</th></tr>${rows.join("")}</table><p>${button(ctx.t("configure-all"), "effort:all", selected === "all" ? "primary" : undefined)}</p>`;
    if (selected) {
      const firstEffort = models[0]?.effort;
      const current =
        selected === "all"
          ? models.every(({ effort }) => effort === firstEffort)
            ? firstEffort
            : undefined
          : models.find(({ id }) => id === selected)?.effort;
      html += `<tg-button-row>${EFFORTS.map((effort) => button(ctx.t(`settings-value-${effort}`), `set:${selected}:${effort}`, effort === current ? "primary" : undefined)).join("")}</tg-button-row>`;
    }
  }
  if (page === "models" || page === "effort")
    html = `<p>${t("configure-global-scope")}</p>${html}`;
  if (page !== "menu")
    html += `<p>${button(ctx.t("configure-back"), "menu")}</p>`;
  return { html, skip_entity_detection: true };
}

configureComposer.command("help", async (ctx) => {
  if (!ctx.chat || !ctx.from) return;
  await ctx.reply(ctx.t("help-message"), {
    reply_parameters: {
      message_id: ctx.msg.message_id,
      ephemeral_message_id: ctx.msg.ephemeral_message_id,
    },
    ...(ctx.chat.type !== "private" && {
      ephemeral_message_parameters: { receiver_user_id: ctx.from.id },
    }),
  });
});

configureComposer.command("settings", async (ctx) => {
  if (!ctx.chat || !ctx.from) return;
  await ctx.replyWithRichMessage(await buildRichConfigureMessage(ctx), {
    reply_parameters: {
      message_id: ctx.msg.message_id,
      ephemeral_message_id: ctx.msg.ephemeral_message_id,
    },
    ...(ctx.chat.type !== "private" && {
      ephemeral_message_parameters: { receiver_user_id: ctx.from.id },
    }),
  });
});

configureComposer.command("emoji", async (ctx) => {
  if (!ctx.chat || !ctx.from) return;
  const options = {
    reply_parameters: {
      message_id: ctx.msg.message_id,
      ephemeral_message_id: ctx.msg.ephemeral_message_id,
    },
    ...(ctx.chat.type !== "private" && {
      ephemeral_message_parameters: { receiver_user_id: ctx.from.id },
    }),
  };
  if (!(await canConfigureChat(ctx))) {
    await ctx.reply(ctx.t("settings-admin-warning-chat"), options);
    return;
  }
  await ctx.replyWithRichMessage(
    await buildRichConfigureMessage(ctx, "emoji"),
    options,
  );
});

configureComposer.callbackQuery(/^cfg:/, async (ctx) => {
  const [action, target, value, extra] = ctx.callbackQuery.data
    .slice(4)
    .split(":");
  if (
    !ctx.chat ||
    !ctx.from ||
    (!["menu", "finance"].includes(action) &&
      !(
        ["progress", "calendar", "router", "voice"].includes(action) &&
        ctx.chat.type === "private"
      ) &&
      !(await canConfigureChat(ctx)))
  ) {
    await ctx.answerCallbackQuery({
      text: ctx.t("settings-admin-warning-chat"),
      show_alert: true,
    });
    return;
  }
  if (
    ["models", "debug", "effort", "set"].includes(action) &&
    !isBotAdmin(ctx)
  ) {
    await ctx.answerCallbackQuery({
      text: ctx.t("settings-error-debug-reasoning-admin-only"),
      show_alert: true,
    });
    return;
  }
  let page: Page = "menu";
  let selected: LlmSettingsDeployment | undefined;
  const invalid = async () => {
    await ctx.answerCallbackQuery({
      text: ctx.t("settings-error-unknown-configuration"),
      show_alert: true,
    });
  };
  if (
    extra ||
    (value && action !== "set" && action !== "finance" && action !== "calendar")
  )
    return await invalid();
  if (action === "finance" && (value === "on" || value === "off")) {
    if (target !== String(ctx.from.id)) {
      await ctx.answerCallbackQuery({
        text: ctx.t("configure-user-settings-own"),
        show_alert: true,
      });
      return;
    }
    await setFinanceMcpEnabled(ctx.database, ctx.from.id, value === "on");
  } else if (action === "calendar" && (value === "on" || value === "off")) {
    if (target !== String(ctx.chat.id)) return await invalid();
    await setCalendarMcpEnabled(ctx.database, ctx.chat.id, value === "on");
  } else if (action === "progress" && (target === "on" || target === "off")) {
    await persistChatProgressEnabled(
      ctx.database,
      ctx.chat.id,
      target === "on",
    );
  } else if (action === "router" && (target === "on" || target === "off")) {
    await persistChatRouterEnabled(ctx.database, ctx.chat.id, target === "on");
  } else if (action === "voice" && (target === "on" || target === "off")) {
    await persistChatVoiceTranscriptionEnabled(
      ctx.database,
      ctx.chat.id,
      target === "on",
    );
  } else if (action === "debug" && (target === "on" || target === "off")) {
    await persistChatDebugMode(ctx.database, ctx.chat.id, target === "on");
  } else if (
    (action === "trolling" || action === "proactive") &&
    (!target || target === "on" || target === "off")
  ) {
    page = action;
    if (target) {
      await setMessageIntervalEnabled(
        ctx.database,
        action,
        ctx.chat.id,
        target === "on",
      );
    }
  } else if (action === "trolling-mode" && isTrollingMode(target)) {
    await setTrollingMode(ctx.database, ctx.chat.id, target);
    page = "trolling";
  } else if (action === "remove" && target) {
    const packs = await listEmojiPacks(ctx.database);
    const keys = await Promise.all(packs.map((pack) => packKey(pack.name)));
    const pack = packs[keys.indexOf(target)];
    if (pack) await removeEmojiPack(ctx.database, pack.name, "emoji_packs");
    page = "emoji";
  } else if (
    action === "effort" &&
    (!target || isLlmSettingsDeployment(target))
  ) {
    page = "effort";
    selected = target as LlmSettingsDeployment | undefined;
  } else if (
    action === "set" &&
    target &&
    isLlmSettingsDeployment(target) &&
    EFFORTS.some((effort) => effort === value)
  ) {
    const effort = parseReasoningSetting(value);
    if (effort === undefined) return await invalid();
    await persistGlobalReasoningEffort(ctx.database, target, effort);
    page = "effort";
    selected = target;
  } else if (["menu", "emoji", "models"].includes(action) && !target) {
    page = action as Page;
  } else {
    return await invalid();
  }
  await ctx.answerCallbackQuery();
  try {
    const message = await buildRichConfigureMessage(ctx, page, selected);
    if (ctx.msg?.ephemeral_message_id !== undefined) {
      await ctx.editEphemeralMessageText(message);
    } else {
      await ctx.editMessageText(message);
    }
  } catch (error) {
    if (
      !(error instanceof GrammyError) ||
      !error.description.includes("message is not modified")
    )
      throw error;
  }
});
