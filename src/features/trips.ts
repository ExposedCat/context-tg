import { createDebug } from "@grammyjs/debug";
import { Composer, GrammyError } from "grammy";
import type { Context } from "../bot.ts";
import { escapeHtml, escapeHtmlAttribute } from "../utils/text.ts";
import { APP_ENV } from "./env.ts";
import {
  getEnabledHousikTripIds,
  type HousikTripSummary,
  listUserHousikTrips,
  setHousikTripEnabled,
} from "./housik-mcp.ts";

const logError = createDebug("app:trips:error");

export const tripsComposer = new Composer<Context>();

async function tripKey(tripId: string): Promise<string> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(tripId),
  );
  return Array.from(new Uint8Array(hash).slice(0, 8), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function toggleButton(
  ctx: Context,
  userId: number,
  key: string,
  enabled: boolean,
): string {
  const label = ctx.t(enabled ? "configure-enabled" : "configure-disabled");
  const style = enabled ? "success" : "danger";
  const next = enabled ? "0" : "1";
  return `<tg-button type="callback_data" style="${style}" data="tr:${userId}:${escapeHtmlAttribute(key)}:${next}">${escapeHtml(label)}</tg-button>`;
}

function replyOptions(ctx: Context) {
  return {
    ...(ctx.msg?.message_thread_id && {
      message_thread_id: ctx.msg.message_thread_id,
    }),
    reply_parameters: {
      message_id: ctx.message?.message_id,
      ephemeral_message_id: ctx.message?.ephemeral_message_id,
    },
    ...(ctx.from &&
      ctx.chat?.type !== "private" && {
        ephemeral_message_parameters: { receiver_user_id: ctx.from.id },
      }),
  };
}

async function buildTripsMessage(
  ctx: Context,
  result: { linked: boolean; trips: HousikTripSummary[] },
): Promise<{ html: string; skip_entity_detection: true }> {
  if (!ctx.chat || !ctx.from) throw new Error("Trips requires chat and user");
  const url = escapeHtmlAttribute(APP_ENV.HOUSIK_WEB_URL);
  if (!result.linked) {
    return {
      html: `<p>${escapeHtml(ctx.t("trips-not-linked"))} <a href="${url}">Housik</a></p>`,
      skip_entity_detection: true,
    };
  }
  if (result.trips.length === 0) {
    return {
      html: `<p>${escapeHtml(ctx.t("trips-empty"))} <a href="${url}">Housik</a></p>`,
      skip_entity_detection: true,
    };
  }
  const enabledIds = new Set(
    await getEnabledHousikTripIds(ctx.database, ctx.chat.id),
  );
  const userId = ctx.from.id;
  const rows = await Promise.all(
    result.trips.map(async (trip) => {
      const key = await tripKey(trip.id);
      const enabled = enabledIds.has(trip.id);
      const meta = trip.start ? ` (${escapeHtml(trip.start)})` : "";
      return `<p><b>${escapeHtml(trip.name)}</b>${meta} ${toggleButton(ctx, userId, key, enabled)}</p>`;
    }),
  );
  return {
    html: rows.join("\n"),
    skip_entity_detection: true,
  };
}

tripsComposer.command("trips", async (ctx) => {
  if (!ctx.chat || !ctx.from) return;
  try {
    const result = await listUserHousikTrips(ctx.from.id);
    await ctx.replyWithRichMessage(
      await buildTripsMessage(ctx, result),
      replyOptions(ctx),
    );
  } catch (error) {
    logError("Failed to load Housik trips", { error });
    await ctx.replyWithRichMessage(
      {
        html: `<p>${escapeHtml(ctx.t("trips-unavailable"))}</p>`,
        skip_entity_detection: true,
      },
      replyOptions(ctx),
    );
  }
});

tripsComposer.callbackQuery(/^tr:(\d+):([a-f0-9]{16}):([01])$/, async (ctx) => {
  if (!ctx.chat || !ctx.from) return;
  const targetUserId = ctx.match[1];
  const key = ctx.match[2];
  const enable = ctx.match[3] === "1";

  if (targetUserId !== String(ctx.from.id)) {
    await ctx.answerCallbackQuery({
      text: ctx.t("trips-own-only"),
      show_alert: true,
    });
    return;
  }

  let result: { linked: boolean; trips: HousikTripSummary[] };
  try {
    result = await listUserHousikTrips(ctx.from.id);
  } catch (error) {
    logError("Failed to refresh Housik trips on toggle", { error });
    await ctx.answerCallbackQuery({
      text: ctx.t("trips-unavailable"),
      show_alert: true,
    });
    return;
  }

  const keys = await Promise.all(result.trips.map((trip) => tripKey(trip.id)));
  const matched = result.trips[keys.indexOf(key)];
  if (!matched) {
    await ctx.answerCallbackQuery({
      text: ctx.t("trips-not-found"),
      show_alert: true,
    });
  } else {
    await setHousikTripEnabled(
      ctx.database,
      ctx.chat.id,
      matched.id,
      ctx.from.id,
      enable,
    );
    await ctx.answerCallbackQuery();
  }

  try {
    const message = await buildTripsMessage(ctx, result);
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
