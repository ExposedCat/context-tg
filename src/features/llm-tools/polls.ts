import {
  closeTrackedPoll,
  createAndTrackPoll,
  getPollView,
  listPollViews,
  POLL_WATCH_MODES,
  type PollSelector,
  type PollType,
  PollValidationError,
  type PollWatchMode,
  updatePollWatch,
} from "../polls.ts";
import type { FunctionToolRunner } from "./types.ts";
import {
  getFiniteNumber,
  getJsonError,
  getMissingContextResponse,
  getMissingDatabaseResponse,
  getString,
} from "./utils.ts";

export const createPollToolDefinition = {
  type: "function",
  name: "create_poll",
  description:
    "Send a Telegram poll or quiz in the current chat/topic and track its votes. Defaults to non-anonymous (is_anonymous=false) so you can see who voted; set is_anonymous=true if the user asks for an anonymous poll (Telegram does not send per-user voter identities for anonymous polls). Set watch_mode to control automatic wake-ups: 'none' (default, track passively in DB), 'on_close' (wake once when closed), or 'on_vote' (wake in debounced batches as votes arrive, optionally gated by watch_min_voters). You can change or stop wake-ups later with update_poll_watch.",
  parameters: {
    type: "object",
    properties: {
      question: {
        type: "string",
        description: "Poll question, 1-300 characters.",
      },
      options: {
        type: "array",
        items: { type: "string" },
        description:
          "Answer options (2-12 items, or 1-12 if allow_adding_options=true), each 1-100 characters.",
      },
      description: {
        type: "string",
        description: "Optional poll description, up to 1024 characters.",
      },
      type: {
        type: "string",
        enum: ["regular", "quiz"],
        description: "Poll type: 'regular' (default) or 'quiz'.",
      },
      is_anonymous: {
        type: "boolean",
        description:
          "True for anonymous voting (hides who voted from everyone including the bot). Defaults to false.",
      },
      allows_multiple_answers: {
        type: "boolean",
        description: "Allow selecting multiple options. Defaults to false.",
      },
      allows_revoting: {
        type: "boolean",
        description:
          "Allow changing votes after submitting. Defaults to true for regular polls and false for quizzes.",
      },
      shuffle_options: {
        type: "boolean",
        description: "Show answer options in random order for each user.",
      },
      allow_adding_options: {
        type: "boolean",
        description:
          "Allow participants to add new options after creation (only for non-anonymous regular polls).",
      },
      hide_results_until_closes: {
        type: "boolean",
        description: "Hide voting results until the poll closes.",
      },
      correct_option_ids: {
        type: "array",
        items: { type: "integer" },
        description:
          "Required for quiz polls: 0-based indices of the correct answer option(s).",
      },
      explanation: {
        type: "string",
        description:
          "Optional quiz explanation shown after answering (up to 200 characters, max 2 newlines).",
      },
      open_period: {
        type: "integer",
        description:
          "Seconds the poll stays open (5 to 2628000). Mutually exclusive with close_date.",
      },
      close_date: {
        type: ["integer", "string"],
        description:
          "When the poll auto-closes: Unix timestamp in seconds or local date/time 'YYYY-MM-DD HH:mm' / ISO 8601 (5 to 2628000s in the future). Mutually exclusive with open_period.",
      },
      disable_notification: {
        type: "boolean",
        description: "Send the poll silently without notification sound.",
      },
      protect_content: {
        type: "boolean",
        description: "Protect the poll from forwarding and saving.",
      },
      reply_to_message_id: {
        type: "integer",
        description: "Optional Telegram message ID to reply to.",
      },
      watch_mode: {
        type: "string",
        enum: POLL_WATCH_MODES,
        description:
          "Feedback wake-up mode: 'none' (default, passive tracking only), 'on_close' (wake once when closed), 'on_vote' (wake in debounced batches on new votes/changes).",
      },
      watch_min_voters: {
        type: ["integer", "null"],
        description:
          "Optional minimum total voters before 'on_vote' wakes you up (quorum threshold).",
      },
      watch_debounce_seconds: {
        type: "integer",
        description:
          "Debounce window in seconds for 'on_vote' batching (2-300, default 10).",
      },
      watch_note: {
        type: ["string", "null"],
        description:
          "Short note to yourself describing what to do when votes arrive or the poll closes (up to 500 characters).",
      },
    },
    required: ["question", "options"],
    additionalProperties: false,
  },
  strict: false,
} as const;

export const closePollToolDefinition = {
  type: "function",
  name: "close_poll",
  description:
    "Close a bot-created poll in the current chat and return its final results. Provide poll_id or message_id.",
  parameters: {
    type: "object",
    properties: {
      poll_id: {
        type: "string",
        description: "Telegram poll_id returned by create_poll or get_poll.",
      },
      message_id: {
        type: "integer",
        description: "Telegram message_id of the poll message.",
      },
    },
    additionalProperties: false,
  },
  strict: false,
} as const;

export const getPollToolDefinition = {
  type: "function",
  name: "get_poll",
  description:
    "Read live results, voter breakdown (for non-anonymous polls), and watch settings for one poll (by poll_id or message_id) or list recent tracked polls in the current chat when both are omitted.",
  parameters: {
    type: "object",
    properties: {
      poll_id: {
        type: "string",
        description: "Optional Telegram poll_id to inspect a specific poll.",
      },
      message_id: {
        type: "integer",
        description: "Optional Telegram message_id to inspect a specific poll.",
      },
      include_closed: {
        type: "boolean",
        description:
          "When listing polls, include closed polls as well. Defaults to true.",
      },
      limit: {
        type: "integer",
        description: "Maximum polls to return when listing (1-20, default 10).",
      },
    },
    additionalProperties: false,
  },
  strict: false,
} as const;

export const updatePollWatchToolDefinition = {
  type: "function",
  name: "update_poll_watch",
  description:
    "Change or disable automatic wake-ups for an open tracked poll in the current chat. Use this to switch between 'none', 'on_close', and 'on_vote', update quorum (watch_min_voters), debounce window, or watch_note.",
  parameters: {
    type: "object",
    properties: {
      poll_id: {
        type: "string",
        description: "Telegram poll_id of the poll.",
      },
      message_id: {
        type: "integer",
        description: "Telegram message_id of the poll.",
      },
      watch_mode: {
        type: "string",
        enum: POLL_WATCH_MODES,
        description: "New wake-up mode: 'none', 'on_close', or 'on_vote'.",
      },
      watch_min_voters: {
        type: ["integer", "null"],
        description: "New minimum voter threshold, or null to clear.",
      },
      watch_debounce_seconds: {
        type: "integer",
        description: "New debounce window in seconds (2-300).",
      },
      watch_note: {
        type: ["string", "null"],
        description: "New note for future wake-ups, or null to clear.",
      },
    },
    additionalProperties: false,
  },
  strict: false,
} as const;

function getOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function getOptionalInteger(value: unknown): number | undefined {
  const num = getFiniteNumber(value);
  return num !== undefined && Number.isSafeInteger(num) ? num : undefined;
}

function getSelector(args: Record<string, unknown> | null): PollSelector {
  const pollId = getString(args?.poll_id).trim() || undefined;
  const messageId = getOptionalInteger(args?.message_id);
  return {
    ...(pollId ? { pollId } : {}),
    ...(messageId !== undefined && messageId > 0 ? { messageId } : {}),
  };
}

function formatPollError(error: unknown, action: string): string {
  if (error instanceof PollValidationError) {
    return getJsonError(`Cannot ${action}: ${error.message}`);
  }
  const details = error instanceof Error ? error.message : String(error);
  return getJsonError(`Cannot ${action}: ${details}`);
}

export const executeCreatePoll: FunctionToolRunner = async (
  args,
  context,
  options,
) => {
  const missingContext = getMissingContextResponse("create poll", context);
  if (missingContext || !context) return missingContext ?? "";

  const missingDatabase = getMissingDatabaseResponse(
    "create poll",
    options?.database,
  );
  if (missingDatabase || !options?.database) return missingDatabase ?? "";

  if (!options.api) {
    return getJsonError("Cannot create poll: Telegram API is unavailable.");
  }

  const rawOptions = Array.isArray(args?.options)
    ? args.options.filter((item): item is string => typeof item === "string")
    : [];
  const rawCorrectIds = Array.isArray(args?.correct_option_ids)
    ? args.correct_option_ids.filter(
        (item): item is number =>
          typeof item === "number" && Number.isSafeInteger(item),
      )
    : undefined;
  const rawCloseDate = args?.close_date;
  const closeDate =
    typeof rawCloseDate === "number" || typeof rawCloseDate === "string"
      ? rawCloseDate
      : undefined;
  const rawMinVoters = args?.watch_min_voters;
  const watchMinVoters =
    rawMinVoters === null ? null : getOptionalInteger(rawMinVoters);
  const rawWatchNote = args?.watch_note;
  const watchNote =
    rawWatchNote === null
      ? null
      : typeof rawWatchNote === "string"
        ? rawWatchNote
        : undefined;

  try {
    const view = await createAndTrackPoll(options.database, options.api, {
      chatId: context.chatId,
      topicId: context.threadId,
      threadId:
        context.conversationThreadId ?? context.threadId ?? context.messageId,
      agentId: options.agentId ?? "normal",
      agentName: context.agentName,
      replyToMessageId: getOptionalInteger(args?.reply_to_message_id),
      question: getString(args?.question),
      options: rawOptions,
      description:
        typeof args?.description === "string" ? args.description : undefined,
      type:
        typeof args?.type === "string" ? (args.type as PollType) : undefined,
      isAnonymous: getOptionalBoolean(args?.is_anonymous),
      allowsMultipleAnswers: getOptionalBoolean(args?.allows_multiple_answers),
      allowsRevoting: getOptionalBoolean(args?.allows_revoting),
      shuffleOptions: getOptionalBoolean(args?.shuffle_options),
      allowAddingOptions: getOptionalBoolean(args?.allow_adding_options),
      hideResultsUntilCloses: getOptionalBoolean(
        args?.hide_results_until_closes,
      ),
      correctOptionIds: rawCorrectIds,
      explanation:
        typeof args?.explanation === "string" ? args.explanation : undefined,
      openPeriod: getOptionalInteger(args?.open_period),
      closeDate,
      disableNotification: getOptionalBoolean(args?.disable_notification),
      protectContent: getOptionalBoolean(args?.protect_content),
      watchMode:
        typeof args?.watch_mode === "string"
          ? (args.watch_mode as PollWatchMode)
          : undefined,
      watchMinVoters,
      watchDebounceSeconds: getOptionalInteger(args?.watch_debounce_seconds),
      watchNote,
    });

    context.onPollCreated?.(view.poll_id);
    return {
      output: JSON.stringify({ poll: view }),
      createdPollId: view.poll_id,
    };
  } catch (error) {
    return formatPollError(error, "create poll");
  }
};

export const executeClosePoll: FunctionToolRunner = async (
  args,
  context,
  options,
) => {
  const missingContext = getMissingContextResponse("close poll", context);
  if (missingContext || !context) return missingContext ?? "";

  const missingDatabase = getMissingDatabaseResponse(
    "close poll",
    options?.database,
  );
  if (missingDatabase || !options?.database) return missingDatabase ?? "";

  if (!options.api) {
    return getJsonError("Cannot close poll: Telegram API is unavailable.");
  }

  const selector = getSelector(args);
  if (!selector.pollId && selector.messageId === undefined) {
    return getJsonError("Cannot close poll: provide poll_id or message_id.");
  }

  try {
    const view = await closeTrackedPoll(
      options.database,
      options.api,
      context.chatId,
      selector,
    );
    return JSON.stringify({ closed: true, poll: view });
  } catch (error) {
    return formatPollError(error, "close poll");
  }
};

export const executeGetPoll: FunctionToolRunner = async (
  args,
  context,
  options,
) => {
  const missingContext = getMissingContextResponse("get poll", context);
  if (missingContext || !context) return missingContext ?? "";

  const missingDatabase = getMissingDatabaseResponse(
    "get poll",
    options?.database,
  );
  if (missingDatabase || !options?.database) return missingDatabase ?? "";

  const selector = getSelector(args);
  if (selector.pollId || selector.messageId !== undefined) {
    const view = await getPollView(options.database, context.chatId, selector);
    if (!view) {
      return getJsonError("Poll was not found in this chat.");
    }
    return JSON.stringify({ poll: view });
  }

  const polls = await listPollViews(options.database, context.chatId, {
    includeClosed: getOptionalBoolean(args?.include_closed) ?? true,
    limit: getOptionalInteger(args?.limit),
  });
  return JSON.stringify({ polls });
};

export const executeUpdatePollWatch: FunctionToolRunner = async (
  args,
  context,
  options,
) => {
  const missingContext = getMissingContextResponse(
    "update poll watch",
    context,
  );
  if (missingContext || !context) return missingContext ?? "";

  const missingDatabase = getMissingDatabaseResponse(
    "update poll watch",
    options?.database,
  );
  if (missingDatabase || !options?.database) return missingDatabase ?? "";

  const selector = getSelector(args);
  if (!selector.pollId && selector.messageId === undefined) {
    return getJsonError(
      "Cannot update poll watch: provide poll_id or message_id.",
    );
  }

  const rawMinVoters = args?.watch_min_voters;
  const watchMinVoters =
    rawMinVoters === undefined
      ? undefined
      : rawMinVoters === null
        ? null
        : getOptionalInteger(rawMinVoters);
  const rawWatchNote = args?.watch_note;
  const watchNote =
    rawWatchNote === undefined
      ? undefined
      : rawWatchNote === null
        ? null
        : typeof rawWatchNote === "string"
          ? rawWatchNote
          : undefined;

  try {
    const view = await updatePollWatch(
      options.database,
      context.chatId,
      selector,
      {
        watchMode:
          typeof args?.watch_mode === "string"
            ? (args.watch_mode as PollWatchMode)
            : undefined,
        watchMinVoters,
        watchDebounceSeconds: getOptionalInteger(args?.watch_debounce_seconds),
        watchNote,
      },
    );
    return JSON.stringify({ poll: view });
  } catch (error) {
    return formatPollError(error, "update poll watch");
  }
};
