import type { LlmProgressSegment, ToolName } from "./llm.ts";

export const PROGRESS_INTERVAL_MS = 30_000;
export const PROGRESS_TOOL_INTERVAL_MS = 60_000;
export const PROGRESS_PLACEHOLDER_INTERVAL_MS = 5 * 60_000;
const PROGRESS_PLACEHOLDERS = [
  "Thinking...",
  "Working...",
  "Analyzing...",
  "Processing...",
] as const;

const TOOL_PROGRESS_LABELS = {
  web_search: ["searched web", "searched web {count} times"],
  read_web_page: ["read webpage", "read {count} webpages"],
  search_images: ["searched images", "searched images {count} times"],
  search_danbooru: ["searched Danbooru", "searched Danbooru {count} times"],
  search_danbooru_tags: [
    "looked up Danbooru tags",
    "looked up Danbooru tags {count} times",
  ],
  read_image: ["read image", "read {count} images"],
  read_pdf: ["read PDF", "read {count} PDFs"],
  search_chat: ["searched chat", "searched chat {count} times"],
  get_message_context: [
    "read message context",
    "read message context {count} times",
  ],
  read_last_messages: [
    "read recent messages",
    "read recent messages {count} times",
  ],
  read_youtube_video: ["read YouTube video", "read {count} YouTube videos"],
  generate_image: ["generated image", "generated {count} images"],
  set_reply_message_id: [
    "selected reply target",
    "selected reply target {count} times",
  ],
  stop_pending_threads: [
    "stopped pending threads",
    "stopped pending threads {count} times",
  ],
  ignore: ["skipped response", "skipped {count} responses"],
  like: ["liked message", "liked message {count} times"],
  schedule_message: ["scheduled message", "scheduled {count} messages"],
  cron_message: [
    "scheduled recurring message",
    "scheduled {count} recurring messages",
  ],
  get_scheduled_messages: [
    "checked scheduled messages",
    "checked scheduled messages {count} times",
  ],
  cancel_scheduled_message: [
    "canceled scheduled message",
    "canceled {count} scheduled messages",
  ],
  remember: ["saved memory", "saved {count} memories"],
  forget: ["removed memory", "removed {count} memories"],
  calendar_get_calendar: ["checked calendar", "checked calendar {count} times"],
  calendar_list_events: [
    "searched calendar events",
    "searched calendar events {count} times",
  ],
  calendar_get_event: ["read calendar event", "read {count} calendar events"],
  calendar_create_event: [
    "created calendar event",
    "created {count} calendar events",
  ],
  calendar_update_event: [
    "edited calendar event",
    "edited {count} calendar events",
  ],
  calendar_list_calendars: [
    "listed calendars",
    "listed calendars {count} times",
  ],
  calendar_list_instances: [
    "read recurring events",
    "read recurring events {count} times",
  ],
  calendar_cancel_event: [
    "cancelled calendar event",
    "cancelled {count} calendar events",
  ],
  calendar_restore_event: [
    "restored calendar event",
    "restored {count} calendar events",
  ],
  calendar_split_series: [
    "changed following events",
    "changed following events {count} times",
  ],
  calendar_respond_to_event: [
    "responded to invitation",
    "responded to {count} invitations",
  ],
  calendar_free_busy: [
    "checked availability",
    "checked availability {count} times",
  ],
  calendar_get_colors: [
    "checked calendar colors",
    "checked calendar colors {count} times",
  ],
  calendar_import_event: [
    "imported calendar event",
    "imported {count} calendar events",
  ],
  calendar_export_events: [
    "exported calendar events",
    "exported calendar events {count} times",
  ],
  calendar_move_event: [
    "moved calendar event",
    "moved {count} calendar events",
  ],
  calendar_update_calendar: [
    "edited calendar settings",
    "edited calendar settings {count} times",
  ],
  calendar_create_calendar: ["created calendar", "created {count} calendars"],
  calendar_list_sharing: [
    "checked calendar sharing",
    "checked calendar sharing {count} times",
  ],
  calendar_set_sharing: [
    "changed calendar sharing",
    "changed calendar sharing {count} times",
  ],
  calendar_unlink_calendar: [
    "disconnected calendar",
    "disconnected {count} calendars",
  ],
  calendar_watch_calendar: [
    "enabled calendar updates",
    "enabled calendar updates {count} times",
  ],
  calendar_unwatch_calendar: [
    "stopped calendar updates",
    "stopped calendar updates {count} times",
  ],
  calendar_batch_update_events: [
    "edited calendar events",
    "edited calendar events {count} times",
  ],
  create_poll: ["created a poll", "created {count} polls"],
  close_poll: ["closed a poll", "closed {count} polls"],
  get_poll: ["checked poll results", "checked {count} polls"],
  update_poll_watch: [
    "updated poll alerts",
    "updated poll alerts {count} times",
  ],
  reply_with_voice: [
    "recorded a voice reply",
    "recorded {count} voice replies",
  ],
} satisfies Record<
  Exclude<ToolName, `finance_${string}` | `housik_${string}`>,
  [string, string]
>;

const HOUSIK_LIST_TOOLS = new Set([
  "housik_get_lists",
  "housik_save_shopping_list",
  "housik_delete_shopping_list",
  "housik_save_shopping_item",
  "housik_update_shopping_item_quantity",
  "housik_toggle_shopping_item",
  "housik_set_shopping_item_portion",
  "housik_set_shopping_item_image",
  "housik_delete_shopping_item",
  "housik_save_bring_item",
  "housik_toggle_bring_item",
  "housik_claim_bring_item",
  "housik_delete_bring_item",
]);

const HOUSIK_MONEY_TOOLS = new Set([
  "housik_list_receipts",
  "housik_update_receipt",
  "housik_delete_receipt",
  "housik_list_expenses",
  "housik_save_expense",
  "housik_delete_expense",
  "housik_set_expense_choice",
  "housik_list_payments",
  "housik_record_payment",
  "housik_confirm_payment",
  "housik_undo_payment",
]);

function getProgressToolEntry(tool: ToolName): {
  key: string;
  labels: [string, string];
} {
  if (tool.startsWith("finance_")) {
    return {
      key: "finance",
      labels: ["read finance report", "read {count} finance reports"],
    };
  }
  if (tool.startsWith("housik_")) {
    if (HOUSIK_LIST_TOOLS.has(tool)) {
      return {
        key: "housik_lists",
        labels: ["updated trip list", "updated trip lists {count} times"],
      };
    }
    if (HOUSIK_MONEY_TOOLS.has(tool)) {
      return {
        key: "housik_money",
        labels: [
          "checked trip finances",
          "checked trip finances {count} times",
        ],
      };
    }
    return {
      key: "housik_trip",
      labels: ["checked trip", "checked trip {count} times"],
    };
  }
  return {
    key: tool,
    labels: TOOL_PROGRESS_LABELS[tool as keyof typeof TOOL_PROGRESS_LABELS],
  };
}

export function formatProgressToolSummary(tools: readonly ToolName[]): string {
  const counts = new Map<string, { labels: [string, string]; count: number }>();
  for (const tool of tools) {
    const { key, labels } = getProgressToolEntry(tool);
    const existing = counts.get(key);
    if (existing) {
      existing.count++;
    } else {
      counts.set(key, { labels, count: 1 });
    }
  }
  const summary = [...counts.values()]
    .map(({ labels, count }) =>
      count === 1 ? labels[0] : labels[1].replace("{count}", String(count)),
    )
    .join(", ");
  return summary ? summary[0].toUpperCase() + summary.slice(1) : "";
}

/** One queue per request: text and its tools stay together across timer ticks. */
export function createProgressUpdates(options: {
  send: (segments: LlmProgressSegment[]) => Promise<void>;
  onError: (error: unknown) => void;
  signal?: AbortSignal;
  schedule?: (callback: () => void, delay: number) => () => void;
  random?: () => number;
  batchSize?: (segments: LlmProgressSegment[]) => number;
  now?: () => number;
}) {
  const schedule =
    options.schedule ??
    ((callback, delay) => {
      const timeout = setTimeout(callback, delay);
      return () => clearTimeout(timeout);
    });
  const random = options.random ?? Math.random;
  const now = options.now ?? (() => performance.now());
  let lastRealProgressAt = now();
  let lastPlaceholderAt = lastRealProgressAt;
  let pending: LlmProgressSegment[] = [];
  let stopped = false;
  let timer: (() => void) | undefined;
  let sending: Promise<void> | undefined;

  function arm(delay = PROGRESS_INTERVAL_MS) {
    if (stopped) return;
    timer = schedule(() => {
      timer = undefined;
      sending = flush();
    }, delay);
  }

  async function flush() {
    if (stopped) return;
    const hasText = pending.some((segment) => segment.text?.trim());
    const hasTools = pending.some((segment) => segment.tools.length > 0);
    const idleFor = now() - Math.max(lastRealProgressAt, lastPlaceholderAt);
    const idleInterval = hasTools
      ? PROGRESS_TOOL_INTERVAL_MS
      : PROGRESS_PLACEHOLDER_INTERVAL_MS;
    if (!hasText && idleFor < idleInterval) {
      arm(Math.min(PROGRESS_INTERVAL_MS, idleInterval - idleFor));
      return;
    }
    const count = options.batchSize?.(pending) ?? pending.length;
    const batch = pending.slice(0, count);
    pending = pending.slice(count);
    const hasRealText = batch.some((segment) => segment.text?.trim());
    const tools = batch.flatMap((segment) => segment.tools);
    const segments = hasRealText
      ? batch
      : [
          {
            text:
              formatProgressToolSummary(tools) ||
              PROGRESS_PLACEHOLDERS[
                Math.floor(random() * PROGRESS_PLACEHOLDERS.length)
              ],
            tools: [...new Set(tools)],
          },
        ];
    try {
      await options.send(segments);
      if (hasRealText) lastRealProgressAt = now();
      else lastPlaceholderAt = now();
    } catch (error) {
      pending = [...batch, ...pending];
      options.onError(error);
    } finally {
      arm();
    }
  }

  function halt() {
    stopped = true;
    timer?.();
    timer = undefined;
  }

  options.signal?.addEventListener("abort", halt, { once: true });
  if (options.signal?.aborted) halt();
  arm();

  return {
    add(segments: LlmProgressSegment[]) {
      if (stopped) return;
      if (segments.some((segment) => segment.text?.trim()))
        lastRealProgressAt = now();
      pending.push(
        ...segments.map((segment) => ({
          ...segment,
          tools: [...segment.tools],
        })),
      );
    },
    async stop(): Promise<LlmProgressSegment[]> {
      halt();
      options.signal?.removeEventListener("abort", halt);
      await sending;
      const remaining = pending;
      pending = [];
      return remaining;
    },
  };
}
