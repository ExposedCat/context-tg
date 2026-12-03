export type ChatProactiveResponsesTable = {
  chat_id: number;
  message_count: number;
  interval_message_count: number;
  enabled: number;
};

/** Share of completed intervals that actually trigger a proactive reply. */
export const PROACTIVE_TRIGGER_CHANCE = 0.25;
