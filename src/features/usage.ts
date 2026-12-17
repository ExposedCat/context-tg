import type { TranslateFunction } from "@grammyjs/i18n";
import type { Generated } from "kysely";
import type { Context } from "../bot.ts";
import { isBotAdmin, isBotAdminId } from "./authorization.ts";
import type { Database } from "./database.ts";
import { TOKENS_PER_CREDIT } from "./text-tokens.ts";

export type ChatUsageLimitsTable = {
  chat_id: number;
  quota: number;
  unlimited: number;
};
export type ChatUsageTable = {
  chat_id: number;
  usage_date: string;
  used: number;
  text_tokens: Generated<number>;
};
export type TextCreditCharge = {
  charge: (tokens: number) => Promise<boolean>;
  hasRemaining: () => Promise<boolean>;
};
export class CreditLimitError extends Error {
  constructor(status: UsageStatus, amount: number) {
    super(
      status.used >= status.quota
        ? `Daily credit limit reached (${status.used.toFixed(2)}/${status.quota}). Resets at 00:00 UTC.`
        : `Not enough credits for this action: ${Math.max(0, status.quota - status.used).toFixed(2)} available; ${amount.toFixed(2)} required. Resets at 00:00 UTC.`,
    );
    this.name = "CreditLimitError";
  }
}
type UsageStatus = { used: number; quota: number; unlimited: boolean };
type CreditKind =
  | "request"
  | "tool"
  | "web_search"
  | "image_attempt"
  | "voice_transcription";
export type CreditCharge = (kind: CreditKind, tool?: string) => Promise<void>;
const CREDIT_PRICES = {
  request: 1,
  tool: 1,
  web_search: 1,
  image_attempt: 5,
  // Fractional prices are debited as their text-token equivalent.
  voice_transcription: 0.1,
} as const;

export function getUsageDate(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}
function defaultQuota(chatId: number): number {
  return chatId < 0 ? 50 : 20;
}
export async function getUsageStatus(
  database: Database,
  chatId: number,
  date = getUsageDate(),
): Promise<UsageStatus> {
  const [limit, usage] = await Promise.all([
    database
      .selectFrom("credit_limits")
      .selectAll()
      .where("chat_id", "=", chatId)
      .executeTakeFirst(),
    database
      .selectFrom("credit_usage")
      .selectAll()
      .where("chat_id", "=", chatId)
      .where("usage_date", "=", date)
      .executeTakeFirst(),
  ]);
  return {
    used: (usage?.used ?? 0) + (usage?.text_tokens ?? 0) / TOKENS_PER_CREDIT,
    quota: limit?.quota ?? defaultQuota(chatId),
    unlimited: limit?.unlimited === 1,
  };
}
export async function hasUsageRemaining(
  database: Database,
  chatId: number,
  userId?: number,
): Promise<boolean> {
  if (isBotAdminId(userId)) return true;
  const status = await getUsageStatus(database, chatId);
  return status.unlimited || status.used < status.quota;
}

/** Text tokens the chat can still spend today. */
async function getRemainingTextTokens(
  database: Database,
  chatId: number,
  date: string,
): Promise<number> {
  const [limit, usage] = await Promise.all([
    database
      .selectFrom("credit_limits")
      .selectAll()
      .where("chat_id", "=", chatId)
      .executeTakeFirst(),
    database
      .selectFrom("credit_usage")
      .selectAll()
      .where("chat_id", "=", chatId)
      .where("usage_date", "=", date)
      .executeTakeFirst(),
  ]);
  if (limit?.unlimited === 1) return Number.MAX_SAFE_INTEGER;
  const quota = limit?.quota ?? defaultQuota(chatId);
  return (
    quota * TOKENS_PER_CREDIT -
    ((usage?.used ?? 0) * TOKENS_PER_CREDIT + (usage?.text_tokens ?? 0))
  );
}

async function addUsage(
  database: Database,
  chatId: number,
  date: string,
  { used = 0, textTokens = 0 }: { used?: number; textTokens?: number },
): Promise<void> {
  await database
    .insertInto("credit_usage")
    .values({
      chat_id: chatId,
      usage_date: date,
      used,
      text_tokens: textTokens,
    })
    .onConflict((conflict) =>
      conflict.columns(["chat_id", "usage_date"]).doUpdateSet((eb) => ({
        used: eb("credit_usage.used", "+", used),
        text_tokens: eb("credit_usage.text_tokens", "+", textTokens),
      })),
    )
    .execute();
}

export function getUsageOwner(ctx: Context, guest = false): number {
  if (!ctx.chat) throw new Error("Credit usage requires a chat.");
  if (guest && ctx.chat.type === "private") {
    // In a guest DM the chat can identify the other participant.
    if (!ctx.from) throw new Error("Credit usage requires a sender.");
    return ctx.from.id;
  }
  return ctx.chat.id;
}

export function createChatTextCreditCharge(
  database: Database,
  chatId: number,
  options?: {
    emit?: Context["telemetry"]["event"];
    chatType?: "private" | "group";
    guest?: boolean;
  },
): TextCreditCharge {
  return {
    hasRemaining: () => hasUsageRemaining(database, chatId),
    charge: async (tokens) => {
      if (!Number.isSafeInteger(tokens) || tokens < 0)
        throw new Error("Invalid token usage.");
      // Serialize the read and debit so parallel batches share one balance.
      // Only real output is charged; excess output and final wrap-ups are free
      // once a finite balance reaches its quota.
      const result = await database.transaction().execute(async (db) => {
        const date = getUsageDate();
        const status = await getUsageStatus(db, chatId, date);
        const remaining = await getRemainingTextTokens(db, chatId, date);
        const charged = status.unlimited
          ? tokens
          : Math.min(tokens, Math.max(0, remaining));
        if (charged > 0)
          await addUsage(db, chatId, date, { textTokens: charged });
        return {
          charged,
          unlimited: status.unlimited,
          remaining: status.unlimited || remaining > charged,
        };
      });
      if (result.charged > 0 && options?.emit)
        options.emit("credit_usage", {
          credits: result.charged / TOKENS_PER_CREDIT,
          credit_kind: "text",
          usage_owner: chatId,
          usage_limit: result.unlimited ? "unlimited" : "limited",
          chat_type: options.chatType ?? "group",
          mode: options.guest ? "guest" : "normal",
          tools: [],
        });
      return result.remaining;
    },
  };
}

export function createTextCreditCharge(
  ctx: Context,
  guest = false,
): TextCreditCharge {
  if (isBotAdmin(ctx)) {
    return {
      hasRemaining: async () => true,
      charge: async () => true,
    };
  }
  const chatId = getUsageOwner(ctx, guest);
  return createChatTextCreditCharge(ctx.database, chatId, {
    emit: ctx.telemetry.event,
    chatType: ctx.chat?.type === "private" ? "private" : "group",
    guest,
  });
}
export async function consumeUsage(
  database: Database,
  chatId: number,
  amount = 1,
) {
  if (!Number.isSafeInteger(amount) || amount <= 0)
    throw new Error("Invalid credit amount.");
  const date = getUsageDate();
  // The transaction keeps parallel calls within the same balance.
  const ok = await database.transaction().execute(async (db) => {
    if (
      amount * TOKENS_PER_CREDIT >
      (await getRemainingTextTokens(db, chatId, date))
    )
      return false;
    await addUsage(db, chatId, date, { used: amount });
    return true;
  });
  return { ...(await getUsageStatus(database, chatId, date)), ok };
}
async function consumeTextTokens(
  database: Database,
  chatId: number,
  tokens: number,
) {
  const date = getUsageDate();
  const ok = await database.transaction().execute(async (db) => {
    if (tokens > (await getRemainingTextTokens(db, chatId, date))) return false;
    await addUsage(db, chatId, date, { textTokens: tokens });
    return true;
  });
  return { ...(await getUsageStatus(database, chatId, date)), ok };
}
export function createChatCreditCharge(
  database: Database,
  chatId: number,
  options?: {
    emit?: Context["telemetry"]["event"];
    chatType?: "private" | "group";
    guest?: boolean;
  },
): CreditCharge {
  return async (kind, tool) => {
    const amount = CREDIT_PRICES[kind];
    const status = Number.isInteger(amount)
      ? await consumeUsage(database, chatId, amount)
      : await consumeTextTokens(
          database,
          chatId,
          Math.ceil(amount * TOKENS_PER_CREDIT),
        );
    if (!status.ok) throw new CreditLimitError(status, amount);
    options?.emit?.("credit_usage", {
      credits: amount,
      credit_kind: kind,
      usage_owner: chatId,
      usage_limit: status.unlimited ? "unlimited" : "limited",
      chat_type: options.chatType ?? "group",
      mode: options.guest ? "guest" : "normal",
      tools: tool ? [tool] : [],
    });
  };
}

export function createCreditCharge(ctx: Context, guest = false): CreditCharge {
  if (isBotAdmin(ctx)) return async () => {};
  const owner = getUsageOwner(ctx, guest);
  return createChatCreditCharge(ctx.database, owner, {
    emit: ctx.telemetry.event,
    chatType: ctx.chat?.type === "private" ? "private" : "group",
    guest,
  });
}
export function parseUsageCommand(
  text: string,
  botUsername: string,
): string | undefined {
  const match = text
    .trim()
    .match(/^\/usage(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (
    !match ||
    (match[1] && match[1].toLowerCase() !== botUsername.toLowerCase())
  ) {
    return undefined;
  }
  return match[2]?.trim() ?? "";
}

export function parseGuestUsageCommand(
  text: string,
  botUsername: string,
): string | undefined {
  const [mention, command, ...args] = text.trim().split(/\s+/);
  const normalizedUsername = botUsername.toLocaleLowerCase();

  if (mention?.toLocaleLowerCase() !== `@${normalizedUsername}`) {
    return undefined;
  }

  return parseUsageCommand([command, ...args].join(" "), botUsername);
}

export async function handleUsageCommand(
  database: Database,
  chatId: number,
  args: string,
  canSetQuota: boolean,
  translate: TranslateFunction,
): Promise<string> {
  const arg = args.trim().toLowerCase();
  if (arg) {
    if (!canSetQuota) return translate("settings-usage-admin-only");
    if (!/^[+-](?:[0-9]+|unlimited)$/.test(arg))
      return translate("settings-usage-usage");
    const current = await getUsageStatus(database, chatId);
    const isToggle = arg.endsWith("unlimited");
    const delta = isToggle ? 0 : Number(arg);
    const quota = Math.max(0, current.quota + delta);
    if (!Number.isSafeInteger(delta) || !Number.isSafeInteger(quota))
      return translate("settings-usage-usage");
    await database
      .insertInto("credit_limits")
      .values({
        chat_id: chatId,
        quota,
        unlimited: isToggle
          ? Number(arg[0] === "+")
          : Number(current.unlimited),
      })
      .onConflict((c) =>
        c.column("chat_id").doUpdateSet((eb) => ({
          quota: isToggle ? eb.ref("credit_limits.quota") : quota,
          unlimited: isToggle
            ? Number(arg[0] === "+")
            : eb.ref("credit_limits.unlimited"),
        })),
      )
      .execute();
  }
  const s = isBotAdminId(chatId)
    ? { used: 0, quota: 0, unlimited: true }
    : await getUsageStatus(database, chatId);
  return [
    translate("settings-usage-title", { date: getUsageDate() }),
    translate("settings-usage-line", {
      used: s.used.toFixed(2),
      quota: s.unlimited ? "∞" : s.quota,
    }),
    "",
    translate("settings-usage-prices", { tokens: TOKENS_PER_CREDIT }),
  ].join("\n");
}
