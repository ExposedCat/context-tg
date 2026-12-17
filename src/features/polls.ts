import { createDebug } from "@grammyjs/debug";
import { type Api, Composer } from "grammy";
import type {
  Chat,
  Message,
  Poll,
  PollAnswer,
  PollOption,
  PollOptionAdded,
  PollOptionDeleted,
  User,
} from "grammy/types";
import type { ColumnType, Selectable } from "kysely";
import type { Context } from "../bot.ts";
import { escapeXml, escapeXmlAttribute } from "../utils/text.ts";
import type { AgentId } from "./agents/types.ts";
import type { Database } from "./database.ts";

export const POLL_WATCH_MODES = ["none", "on_close", "on_vote"] as const;
export type PollWatchMode = (typeof POLL_WATCH_MODES)[number];
export type PollType = "regular" | "quiz";
export type PollWakeReason = "vote" | "closed";

export type StoredPollOption = {
  persistent_id: string;
  text: string;
  voter_count: number;
  added_by_user_id?: number;
  added_by_name?: string;
};

export type StoredPollVote = {
  voter_key: string;
  voter_id: number;
  voter_name: string;
  option_ids: number[];
  option_persistent_ids: string[];
  updated_at: string;
};

type PollSnapshot = {
  is_closed: boolean;
  total_voter_count: number;
  options: Array<{
    persistent_id: string;
    text: string;
    voter_count: number;
  }>;
  votes: Array<{
    voter_key: string;
    voter_id: number;
    voter_name: string;
    option_persistent_ids: string[];
  }>;
};

export type PollsTable = {
  poll_id: string;
  chat_id: number;
  message_id: number;
  topic_id: ColumnType<number | null, number | null | undefined, number | null>;
  thread_id: number;
  agent_id: ColumnType<AgentId, AgentId | undefined, AgentId>;
  agent_name: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  response_id: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  question: string;
  description: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  poll_type: ColumnType<PollType, PollType | undefined, PollType>;
  is_anonymous: ColumnType<number, number | undefined, number>;
  allows_multiple_answers: ColumnType<number, number | undefined, number>;
  allows_revoting: ColumnType<number, number | undefined, number>;
  allow_adding_options: ColumnType<number, number | undefined, number>;
  hide_results_until_closes: ColumnType<number, number | undefined, number>;
  options_json: string;
  correct_option_ids_json: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  explanation: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  total_voter_count: ColumnType<number, number | undefined, number>;
  is_closed: ColumnType<number, number | undefined, number>;
  close_date: ColumnType<
    number | null,
    number | null | undefined,
    number | null
  >;
  watch_mode: ColumnType<
    PollWatchMode,
    PollWatchMode | undefined,
    PollWatchMode
  >;
  watch_min_voters: ColumnType<
    number | null,
    number | null | undefined,
    number | null
  >;
  watch_debounce_seconds: ColumnType<number, number | undefined, number>;
  watch_note: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  watch_expires_at: ColumnType<
    number | null,
    number | null | undefined,
    number | null
  >;
  wake_count: ColumnType<number, number | undefined, number>;
  last_notified_snapshot_json: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  created_at: string;
  updated_at: string;
  closed_at: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
};

export type PollVotesTable = {
  poll_id: string;
  voter_key: string;
  voter_id: number;
  voter_name: string;
  option_ids_json: string;
  option_persistent_ids_json: string;
  updated_at: string;
};

export type PollRow = Selectable<PollsTable>;
type PollVoteRow = Selectable<PollVotesTable>;

export type PollSelector = {
  pollId?: string;
  messageId?: number;
};

export type CreatePollInput = {
  chatId: number;
  topicId?: number;
  threadId: number;
  agentId: AgentId;
  agentName?: string;
  replyToMessageId?: number;
  question: string;
  options: string[];
  description?: string;
  type?: PollType;
  isAnonymous?: boolean;
  allowsMultipleAnswers?: boolean;
  allowsRevoting?: boolean;
  shuffleOptions?: boolean;
  allowAddingOptions?: boolean;
  hideResultsUntilCloses?: boolean;
  correctOptionIds?: number[];
  explanation?: string;
  openPeriod?: number;
  closeDate?: number | string;
  disableNotification?: boolean;
  protectContent?: boolean;
  watchMode?: PollWatchMode;
  watchMinVoters?: number | null;
  watchDebounceSeconds?: number;
  watchNote?: string | null;
};

export type UpdatePollWatchInput = {
  watchMode?: PollWatchMode;
  watchMinVoters?: number | null;
  watchDebounceSeconds?: number;
  watchNote?: string | null;
};

export type PollView = {
  poll_id: string;
  message_id: number;
  question: string;
  description?: string;
  type: PollType;
  is_anonymous: boolean;
  allows_multiple_answers: boolean;
  allows_revoting: boolean;
  allow_adding_options: boolean;
  hide_results_until_closes: boolean;
  is_closed: boolean;
  close_date?: number;
  total_voter_count: number;
  explanation?: string;
  options: Array<{
    index: number;
    persistent_id: string;
    text: string;
    voter_count: number;
    is_correct?: boolean;
    added_by?: string;
    voters?: Array<{ user_id: number; name: string }>;
  }>;
  watch: {
    mode: PollWatchMode;
    min_voters: number | null;
    debounce_seconds: number;
    note: string | null;
    wake_count: number;
    max_wakes: number;
  };
  created_at: string;
  closed_at?: string;
};

export type PollWakeEvent = {
  poll: PollRow;
  view: PollView;
  reason: PollWakeReason;
  eventXml: string;
};

export type PollWakeHandler = (event: PollWakeEvent) => Promise<void>;

export class PollValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PollValidationError";
  }
}

const logDebug = createDebug("app:polls:debug");
const logError = createDebug("app:polls:error");

const MAX_QUESTION_LENGTH = 300;
const MAX_OPTION_LENGTH = 100;
const MAX_OPTIONS = 12;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_EXPLANATION_LENGTH = 200;
const MAX_EXPLANATION_NEWLINES = 2;
const MIN_OPEN_PERIOD_SECONDS = 5;
const MAX_OPEN_PERIOD_SECONDS = 2_628_000;
const MIN_DEBOUNCE_SECONDS = 2;
const MAX_DEBOUNCE_SECONDS = 300;
export const DEFAULT_WATCH_DEBOUNCE_SECONDS = 10;
const MAX_WATCH_NOTE_LENGTH = 500;
const DEFAULT_WATCH_TTL_MS = 72 * 60 * 60 * 1000;
export const MAX_POLL_WAKES = 25;
const CLOSE_TIMER_GRACE_MS = 1_500;
const MAX_TIMEOUT_MS = 2_147_483_647;
const LOCAL_DATE_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?$/;

type PollRuntime = {
  api?: Api;
  onWake?: PollWakeHandler;
  debounceTimers: Map<string, ReturnType<typeof setTimeout>>;
  firstPendingAt: Map<string, number>;
  closeTimers: Map<string, ReturnType<typeof setTimeout>>;
  inFlight: Set<string>;
  pendingCreation: Set<string>;
  pendingReasons: Map<string, PollWakeReason>;
};

const runtimes = new WeakMap<Database, PollRuntime>();

function getRuntime(database: Database): PollRuntime {
  let runtime = runtimes.get(database);
  if (!runtime) {
    runtime = {
      debounceTimers: new Map(),
      firstPendingAt: new Map(),
      closeTimers: new Map(),
      inFlight: new Set(),
      pendingCreation: new Set(),
      pendingReasons: new Map(),
    };
    runtimes.set(database, runtime);
  }
  return runtime;
}

function nowIso(): string {
  return new Date().toISOString();
}

function formatUserOrChatName(
  user?: Pick<User, "first_name" | "last_name" | "username" | "id">,
  chat?: Pick<Chat, "id"> & {
    title?: string;
    first_name?: string;
    last_name?: string;
    username?: string;
  },
): string {
  if (user) {
    const full = [user.first_name, user.last_name]
      .filter(Boolean)
      .join(" ")
      .trim();
    if (full) return user.username ? `${full} (@${user.username})` : full;
    return user.username ? `@${user.username}` : `user:${user.id}`;
  }
  if (chat) {
    if (chat.title)
      return chat.username ? `${chat.title} (@${chat.username})` : chat.title;
    const full = [chat.first_name, chat.last_name]
      .filter(Boolean)
      .join(" ")
      .trim();
    if (full) return chat.username ? `${full} (@${chat.username})` : full;
    return chat.username ? `@${chat.username}` : `chat:${chat.id}`;
  }
  return "Unknown";
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parsePollOptions(row: PollRow): StoredPollOption[] {
  return parseJson<StoredPollOption[]>(row.options_json, []);
}

function parseCorrectOptionIds(row: PollRow): number[] | undefined {
  const parsed = parseJson<number[] | undefined>(
    row.correct_option_ids_json,
    undefined,
  );
  return Array.isArray(parsed) ? parsed : undefined;
}

function parsePollVotes(rows: PollVoteRow[]): StoredPollVote[] {
  return rows.map((row) => ({
    voter_key: row.voter_key,
    voter_id: row.voter_id,
    voter_name: row.voter_name,
    option_ids: parseJson<number[]>(row.option_ids_json, []),
    option_persistent_ids: parseJson<string[]>(
      row.option_persistent_ids_json,
      [],
    ),
    updated_at: row.updated_at,
  }));
}

function toStoredOptions(options: readonly PollOption[]): StoredPollOption[] {
  return options.map((option, index) => {
    const addedByUser = option.added_by_user;
    const addedByChat = option.added_by_chat;
    const addedByName =
      addedByUser || addedByChat
        ? formatUserOrChatName(addedByUser, addedByChat)
        : undefined;
    return {
      persistent_id: option.persistent_id || `opt_${index}`,
      text: option.text,
      voter_count: option.voter_count,
      ...(addedByUser ? { added_by_user_id: addedByUser.id } : {}),
      ...(addedByName ? { added_by_name: addedByName } : {}),
    };
  });
}

function parseCloseDateSeconds(value: number | string): number {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new PollValidationError(
        "close_date must be a positive Unix timestamp in seconds or a date string.",
      );
    }
    return value;
  }
  const trimmed = value.trim();
  const localMatch = trimmed.match(LOCAL_DATE_TIME_PATTERN);
  const date = localMatch
    ? new Date(
        Number(localMatch[1]),
        Number(localMatch[2]) - 1,
        Number(localMatch[3]),
        Number(localMatch[4]),
        Number(localMatch[5]),
        Number(localMatch[6] ?? 0),
        0,
      )
    : new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    throw new PollValidationError(
      "close_date must be a valid Unix timestamp or YYYY-MM-DD HH:mm / ISO 8601 date.",
    );
  }
  return Math.floor(date.getTime() / 1000);
}

function normalizeWatchMode(mode: string | undefined): PollWatchMode {
  if (mode === undefined) return "none";
  if ((POLL_WATCH_MODES as readonly string[]).includes(mode)) {
    return mode as PollWatchMode;
  }
  throw new PollValidationError(
    `watch_mode must be one of: ${POLL_WATCH_MODES.join(", ")}.`,
  );
}

function normalizeDebounceSeconds(value: number | undefined): number {
  if (value === undefined) return DEFAULT_WATCH_DEBOUNCE_SECONDS;
  if (
    !Number.isSafeInteger(value) ||
    value < MIN_DEBOUNCE_SECONDS ||
    value > MAX_DEBOUNCE_SECONDS
  ) {
    throw new PollValidationError(
      `watch_debounce_seconds must be an integer between ${MIN_DEBOUNCE_SECONDS} and ${MAX_DEBOUNCE_SECONDS}.`,
    );
  }
  return value;
}

function normalizeMinVoters(value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new PollValidationError(
      "watch_min_voters must be a positive integer or null.",
    );
  }
  return value;
}

function normalizeWatchNote(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_WATCH_NOTE_LENGTH) {
    throw new PollValidationError(
      `watch_note must be at most ${MAX_WATCH_NOTE_LENGTH} characters.`,
    );
  }
  return trimmed;
}

function computeWatchExpiresAt(
  mode: PollWatchMode,
  closeDate: number | null,
  nowMs: number,
): number | null {
  if (mode !== "on_vote") return null;
  if (closeDate !== null) {
    return closeDate * 1000 + 60_000;
  }
  return nowMs + DEFAULT_WATCH_TTL_MS;
}

function buildSnapshot(
  row: PollRow,
  options: StoredPollOption[],
  votes: StoredPollVote[],
): PollSnapshot {
  return {
    is_closed: row.is_closed === 1,
    total_voter_count: row.total_voter_count,
    options: options.map((option) => ({
      persistent_id: option.persistent_id,
      text: option.text,
      voter_count: option.voter_count,
    })),
    votes: votes
      .map((vote) => ({
        voter_key: vote.voter_key,
        voter_id: vote.voter_id,
        voter_name: vote.voter_name,
        option_persistent_ids: [...vote.option_persistent_ids].sort(),
      }))
      .sort((a, b) => a.voter_key.localeCompare(b.voter_key)),
  };
}

function resolveVoteOptionIds(
  vote: StoredPollVote,
  options: StoredPollOption[],
): string[] {
  if (vote.option_persistent_ids.length > 0) {
    return vote.option_persistent_ids;
  }
  return vote.option_ids
    .map((index) => options[index]?.persistent_id)
    .filter((id): id is string => Boolean(id));
}

function buildPollView(row: PollRow, votes: StoredPollVote[]): PollView {
  const options = parsePollOptions(row);
  const correctIds = new Set(parseCorrectOptionIds(row) ?? []);
  const votersByOption = new Map<
    string,
    Array<{ user_id: number; name: string }>
  >();

  if (row.is_anonymous === 0) {
    for (const vote of votes) {
      for (const persistentId of resolveVoteOptionIds(vote, options)) {
        let list = votersByOption.get(persistentId);
        if (!list) {
          list = [];
          votersByOption.set(persistentId, list);
        }
        list.push({ user_id: vote.voter_id, name: vote.voter_name });
      }
    }
  }

  return {
    poll_id: row.poll_id,
    message_id: row.message_id,
    question: row.question,
    ...(row.description ? { description: row.description } : {}),
    type: row.poll_type,
    is_anonymous: row.is_anonymous === 1,
    allows_multiple_answers: row.allows_multiple_answers === 1,
    allows_revoting: row.allows_revoting === 1,
    allow_adding_options: row.allow_adding_options === 1,
    hide_results_until_closes: row.hide_results_until_closes === 1,
    is_closed: row.is_closed === 1,
    ...(row.close_date !== null ? { close_date: row.close_date } : {}),
    total_voter_count: row.total_voter_count,
    ...(row.explanation ? { explanation: row.explanation } : {}),
    options: options.map((option, index) => ({
      index,
      persistent_id: option.persistent_id,
      text: option.text,
      voter_count: option.voter_count,
      ...(row.poll_type === "quiz"
        ? { is_correct: correctIds.has(index) }
        : {}),
      ...(option.added_by_name ? { added_by: option.added_by_name } : {}),
      ...(row.is_anonymous === 0
        ? { voters: votersByOption.get(option.persistent_id) ?? [] }
        : {}),
    })),
    watch: {
      mode: row.watch_mode,
      min_voters: row.watch_min_voters,
      debounce_seconds: row.watch_debounce_seconds,
      note: row.watch_note,
      wake_count: row.wake_count,
      max_wakes: MAX_POLL_WAKES,
    },
    created_at: row.created_at,
    ...(row.closed_at ? { closed_at: row.closed_at } : {}),
  };
}

type PollDelta = {
  hasChanges: boolean;
  closedNow: boolean;
  addedOptions: StoredPollOption[];
  removedOptions: Array<{ persistent_id: string; text: string }>;
  voteChanges: Array<{
    voter_id: number;
    voter_name: string;
    action: "voted" | "changed" | "retracted";
    from: string[];
    to: string[];
  }>;
  countChanges: Array<{
    text: string;
    before: number;
    after: number;
  }>;
};

function computePollDelta(
  previous: PollSnapshot | undefined,
  current: PollSnapshot,
  currentOptions: StoredPollOption[],
  isAnonymous: boolean,
): PollDelta {
  const prevOptionsById = new Map(
    (previous?.options ?? []).map((option) => [option.persistent_id, option]),
  );
  const currOptionsById = new Map(
    currentOptions.map((option) => [option.persistent_id, option]),
  );
  const labelOf = (persistentId: string) =>
    currOptionsById.get(persistentId)?.text ??
    prevOptionsById.get(persistentId)?.text ??
    persistentId;

  const addedOptions = previous
    ? currentOptions.filter(
        (option) => !prevOptionsById.has(option.persistent_id),
      )
    : [];
  const removedOptions = previous
    ? previous.options.filter(
        (option) => !currOptionsById.has(option.persistent_id),
      )
    : [];

  const voteChanges: PollDelta["voteChanges"] = [];
  if (!isAnonymous) {
    const prevVotes = new Map(
      (previous?.votes ?? []).map((vote) => [vote.voter_key, vote]),
    );
    const currVotes = new Map(
      current.votes.map((vote) => [vote.voter_key, vote]),
    );

    for (const [key, curr] of currVotes) {
      const prev = prevVotes.get(key);
      if (!prev) {
        voteChanges.push({
          voter_id: curr.voter_id,
          voter_name: curr.voter_name,
          action: "voted",
          from: [],
          to: curr.option_persistent_ids.map(labelOf),
        });
      } else if (
        prev.option_persistent_ids.join("\0") !==
        curr.option_persistent_ids.join("\0")
      ) {
        voteChanges.push({
          voter_id: curr.voter_id,
          voter_name: curr.voter_name,
          action: "changed",
          from: prev.option_persistent_ids.map(labelOf),
          to: curr.option_persistent_ids.map(labelOf),
        });
      }
    }

    for (const [key, prev] of prevVotes) {
      if (!currVotes.has(key)) {
        voteChanges.push({
          voter_id: prev.voter_id,
          voter_name: prev.voter_name,
          action: "retracted",
          from: prev.option_persistent_ids.map(labelOf),
          to: [],
        });
      }
    }
  }

  const countChanges: PollDelta["countChanges"] = [];
  for (const option of current.options) {
    const before = prevOptionsById.get(option.persistent_id)?.voter_count ?? 0;
    if (option.voter_count !== before) {
      countChanges.push({
        text: option.text,
        before,
        after: option.voter_count,
      });
    }
  }

  const closedNow = current.is_closed && previous?.is_closed !== true;
  const hasChanges =
    closedNow ||
    addedOptions.length > 0 ||
    removedOptions.length > 0 ||
    voteChanges.length > 0 ||
    countChanges.length > 0;

  return {
    hasChanges,
    closedNow,
    addedOptions,
    removedOptions,
    voteChanges,
    countChanges,
  };
}

function formatPollResultsXml(view: PollView, indent: string): string[] {
  const lines = [`${indent}<results>`];
  for (const option of view.options) {
    const attrs = [
      `index="${option.index}"`,
      `persistent_id="${escapeXmlAttribute(option.persistent_id)}"`,
      `votes="${option.voter_count}"`,
      ...(option.is_correct !== undefined
        ? [`correct="${option.is_correct}"`]
        : []),
      ...(option.added_by
        ? [`added_by="${escapeXmlAttribute(option.added_by)}"`]
        : []),
      ...(option.voters && option.voters.length > 0
        ? [
            `voters="${escapeXmlAttribute(option.voters.map((v) => v.name).join(", "))}"`,
          ]
        : []),
    ].join(" ");
    lines.push(
      `${indent}  <option ${attrs}>${escapeXml(option.text)}</option>`,
    );
  }
  lines.push(`${indent}</results>`);
  return lines;
}

export function formatPollWakeEventXml(
  view: PollView,
  delta: PollDelta,
  reason: PollWakeReason,
): string {
  const attrs = [
    `poll_id="${escapeXmlAttribute(view.poll_id)}"`,
    `message_id="${view.message_id}"`,
    `trigger="${reason === "closed" ? "closed" : "votes"}"`,
    `closed="${view.is_closed}"`,
    `anonymous="${view.is_anonymous}"`,
    `total_voters="${view.total_voter_count}"`,
    `watch_mode="${view.watch.mode}"`,
    `wake="${view.watch.wake_count}/${view.watch.max_wakes}"`,
  ].join(" ");

  const lines = ["<events>", `  <poll-event ${attrs}>`];
  lines.push(`    <question>${escapeXml(view.question)}</question>`);
  if (view.watch.note) {
    lines.push(`    <watch-note>${escapeXml(view.watch.note)}</watch-note>`);
  }

  const changeLines: string[] = [];
  if (delta.closedNow) {
    changeLines.push('      <status action="closed" />');
  }
  for (const option of delta.addedOptions) {
    const addedBy = option.added_by_name
      ? ` by="${escapeXmlAttribute(option.added_by_name)}"`
      : "";
    changeLines.push(
      `      <option-change action="added"${addedBy}>${escapeXml(option.text)}</option-change>`,
    );
  }
  for (const option of delta.removedOptions) {
    changeLines.push(
      `      <option-change action="removed">${escapeXml(option.text)}</option-change>`,
    );
  }
  for (const vote of delta.voteChanges) {
    const fromAttr =
      vote.from.length > 0
        ? ` from="${escapeXmlAttribute(vote.from.join(", "))}"`
        : "";
    const baseAttrs = `voter="${escapeXmlAttribute(vote.voter_name)}" voter_id="${vote.voter_id}" action="${vote.action}"${fromAttr}`;
    if (vote.to.length > 0) {
      changeLines.push(
        `      <vote ${baseAttrs}>${escapeXml(vote.to.join(", "))}</vote>`,
      );
    } else {
      changeLines.push(`      <vote ${baseAttrs} />`);
    }
  }
  if (delta.voteChanges.length === 0) {
    for (const change of delta.countChanges) {
      changeLines.push(
        `      <tally-change before="${change.before}" after="${change.after}">${escapeXml(change.text)}</tally-change>`,
      );
    }
  }
  if (changeLines.length > 0) {
    lines.push("    <changes>", ...changeLines, "    </changes>");
  }

  lines.push(...formatPollResultsXml(view, "    "));
  lines.push("  </poll-event>", "</events>");
  return lines.join("\n");
}

export async function formatLivePollContextXml(
  database: Database,
  chatId: number,
  messageId: number,
): Promise<string | undefined> {
  const view = await getPollView(database, chatId, { messageId });
  if (!view) return undefined;
  const attrs = [
    `poll_id="${escapeXmlAttribute(view.poll_id)}"`,
    `message_id="${view.message_id}"`,
    `type="${view.type}"`,
    `closed="${view.is_closed}"`,
    `anonymous="${view.is_anonymous}"`,
    `total_voters="${view.total_voter_count}"`,
    `watch_mode="${view.watch.mode}"`,
  ].join(" ");
  return [
    `<poll-state ${attrs}>`,
    `  <question>${escapeXml(view.question)}</question>`,
    ...(view.watch.note
      ? [`  <watch-note>${escapeXml(view.watch.note)}</watch-note>`]
      : []),
    ...formatPollResultsXml(view, "  "),
    "</poll-state>",
  ].join("\n");
}

export function formatTelegramPollSummary(poll: unknown): string | undefined {
  if (!poll || typeof poll !== "object") return undefined;
  const record = poll as Record<string, unknown>;
  const question =
    typeof record.question === "string" ? record.question.trim() : "";
  const rawOptions = Array.isArray(record.options) ? record.options : [];
  const options = rawOptions
    .flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const opt = item as Record<string, unknown>;
      if (typeof opt.text !== "string" || !opt.text.trim()) return [];
      const votes =
        typeof opt.voter_count === "number" && opt.voter_count > 0
          ? ` (${opt.voter_count})`
          : "";
      return [`${opt.text.trim()}${votes}`];
    })
    .slice(0, MAX_OPTIONS);
  if (!question && options.length === 0) return undefined;
  const parts = [
    question ? `[poll ${question}]` : "[poll]",
    ...(options.length > 0 ? [`Options: ${options.join(" | ")}`] : []),
  ];
  return parts.join("\n");
}

function clearDebounceTimer(runtime: PollRuntime, pollId: string) {
  const timer = runtime.debounceTimers.get(pollId);
  if (timer) {
    clearTimeout(timer);
    runtime.debounceTimers.delete(pollId);
  }
  runtime.firstPendingAt.delete(pollId);
}

function clearCloseTimer(runtime: PollRuntime, pollId: string) {
  const timer = runtime.closeTimers.get(pollId);
  if (timer) {
    clearTimeout(timer);
    runtime.closeTimers.delete(pollId);
  }
}

function scheduleCloseTimer(
  database: Database,
  pollId: string,
  closeDateSeconds: number,
) {
  const runtime = getRuntime(database);
  clearCloseTimer(runtime, pollId);

  const targetMs = closeDateSeconds * 1000 + CLOSE_TIMER_GRACE_MS;
  const delayMs = targetMs - Date.now();
  if (delayMs <= 0) {
    const timer = setTimeout(() => {
      runtime.closeTimers.delete(pollId);
      void handlePollCloseTimerFired(database, pollId);
    }, 0);
    timer.unref();
    runtime.closeTimers.set(pollId, timer);
    return;
  }

  const chunkMs = Math.min(delayMs, MAX_TIMEOUT_MS);
  const timer = setTimeout(() => {
    runtime.closeTimers.delete(pollId);
    if (Date.now() < targetMs) {
      scheduleCloseTimer(database, pollId, closeDateSeconds);
      return;
    }
    void handlePollCloseTimerFired(database, pollId);
  }, chunkMs);
  timer.unref();
  runtime.closeTimers.set(pollId, timer);
}

async function handlePollCloseTimerFired(
  database: Database,
  pollId: string,
): Promise<void> {
  try {
    const row = await database
      .selectFrom("polls")
      .selectAll()
      .where("poll_id", "=", pollId)
      .executeTakeFirst();
    if (!row || row.is_closed === 1) return;
    if (row.close_date === null || row.close_date * 1000 > Date.now()) return;

    const now = nowIso();
    await database
      .updateTable("polls")
      .set({ is_closed: 1, closed_at: now, updated_at: now })
      .where("poll_id", "=", pollId)
      .where("is_closed", "=", 0)
      .execute();

    if (row.watch_mode !== "none") {
      schedulePollWake(database, pollId, "closed", 0);
    }
  } catch (error) {
    logError("Poll close timer failed", { pollId, error });
  }
}

function mergePendingReason(
  existing: PollWakeReason | undefined,
  incoming: PollWakeReason,
): PollWakeReason {
  return existing === "closed" || incoming === "closed" ? "closed" : "vote";
}

function schedulePollWake(
  database: Database,
  pollId: string,
  reason: PollWakeReason,
  debounceSeconds: number,
) {
  const runtime = getRuntime(database);
  if (!runtime.onWake) return;

  if (runtime.pendingCreation.has(pollId) || runtime.inFlight.has(pollId)) {
    runtime.pendingReasons.set(
      pollId,
      mergePendingReason(runtime.pendingReasons.get(pollId), reason),
    );
    return;
  }

  if (reason === "closed") {
    clearDebounceTimer(runtime, pollId);
    const timer = setTimeout(() => {
      runtime.debounceTimers.delete(pollId);
      runtime.firstPendingAt.delete(pollId);
      void flushPollWake(database, pollId, "closed");
    }, 50);
    timer.unref();
    runtime.debounceTimers.set(pollId, timer);
    return;
  }

  const now = Date.now();
  const debounceMs = Math.max(0, debounceSeconds * 1000);
  const firstAt = runtime.firstPendingAt.get(pollId) ?? now;
  runtime.firstPendingAt.set(pollId, firstAt);

  const maxWaitMs = Math.min(Math.max(debounceMs * 3, 30_000), 120_000);
  const remainingMaxWait = Math.max(0, firstAt + maxWaitMs - now);
  const delayMs = Math.min(debounceMs, remainingMaxWait);

  const existing = runtime.debounceTimers.get(pollId);
  if (existing) clearTimeout(existing);

  const timer = setTimeout(() => {
    runtime.debounceTimers.delete(pollId);
    runtime.firstPendingAt.delete(pollId);
    void flushPollWake(database, pollId, "vote");
  }, delayMs);
  timer.unref();
  runtime.debounceTimers.set(pollId, timer);
}

async function flushPollWake(
  database: Database,
  pollId: string,
  reason: PollWakeReason,
): Promise<void> {
  const runtime = getRuntime(database);
  const onWake = runtime.onWake;
  if (!onWake) return;

  if (runtime.pendingCreation.has(pollId) || runtime.inFlight.has(pollId)) {
    runtime.pendingReasons.set(
      pollId,
      mergePendingReason(runtime.pendingReasons.get(pollId), reason),
    );
    return;
  }

  runtime.inFlight.add(pollId);
  try {
    const row = await database
      .selectFrom("polls")
      .selectAll()
      .where("poll_id", "=", pollId)
      .executeTakeFirst();
    if (!row || row.watch_mode === "none") return;

    const voteRows = await database
      .selectFrom("poll_votes")
      .selectAll()
      .where("poll_id", "=", pollId)
      .execute();
    const votes = parsePollVotes(voteRows);

    if (reason === "vote") {
      if (row.watch_mode !== "on_vote") return;
      if (row.watch_expires_at !== null && Date.now() > row.watch_expires_at) {
        await database
          .updateTable("polls")
          .set({ watch_mode: "none", updated_at: nowIso() })
          .where("poll_id", "=", pollId)
          .execute();
        logDebug("Expired poll vote watch", { pollId });
        return;
      }
      const effectiveVoterCount =
        row.is_anonymous === 0
          ? Math.max(row.total_voter_count, votes.length)
          : row.total_voter_count;
      if (
        row.watch_min_voters !== null &&
        effectiveVoterCount < row.watch_min_voters
      ) {
        return;
      }
    }

    if (row.wake_count >= MAX_POLL_WAKES) {
      await database
        .updateTable("polls")
        .set({ watch_mode: "none", updated_at: nowIso() })
        .where("poll_id", "=", pollId)
        .execute();
      logDebug("Reached max poll wakes, disabling watch", { pollId });
      return;
    }

    const options = parsePollOptions(row);
    const currentSnapshot = buildSnapshot(row, options, votes);
    const previousSnapshot = parseJson<PollSnapshot | undefined>(
      row.last_notified_snapshot_json,
      undefined,
    );
    const delta = computePollDelta(
      previousSnapshot,
      currentSnapshot,
      options,
      row.is_anonymous === 1,
    );

    if (!delta.hasChanges) {
      if (reason === "closed") {
        await database
          .updateTable("polls")
          .set({ watch_mode: "none", updated_at: nowIso() })
          .where("poll_id", "=", pollId)
          .execute();
      }
      return;
    }

    const nextWakeCount = row.wake_count + 1;
    const nextWatchMode: PollWatchMode =
      reason === "closed" || nextWakeCount >= MAX_POLL_WAKES
        ? "none"
        : row.watch_mode;
    const now = nowIso();
    await database
      .updateTable("polls")
      .set({
        wake_count: nextWakeCount,
        watch_mode: nextWatchMode,
        last_notified_snapshot_json: JSON.stringify(currentSnapshot),
        updated_at: now,
      })
      .where("poll_id", "=", pollId)
      .execute();

    const updatedRow: PollRow = {
      ...row,
      wake_count: nextWakeCount,
      watch_mode: nextWatchMode,
      last_notified_snapshot_json: JSON.stringify(currentSnapshot),
      updated_at: now,
    };
    const view = buildPollView(updatedRow, votes);
    const eventXml = formatPollWakeEventXml(view, delta, reason);
    await onWake({ poll: updatedRow, view, reason, eventXml });
  } catch (error) {
    logError("Failed to process poll wake-up", { pollId, reason, error });
  } finally {
    runtime.inFlight.delete(pollId);
    const queued = runtime.pendingReasons.get(pollId);
    if (queued) {
      runtime.pendingReasons.delete(pollId);
      const next = await database
        .selectFrom("polls")
        .select(["watch_mode", "watch_debounce_seconds"])
        .where("poll_id", "=", pollId)
        .executeTakeFirst();
      if (next && next.watch_mode !== "none") {
        schedulePollWake(
          database,
          pollId,
          queued,
          queued === "closed" ? 0 : next.watch_debounce_seconds,
        );
      }
    }
  }
}

async function expirePollIfNeeded(
  database: Database,
  row: PollRow,
): Promise<PollRow> {
  if (
    row.is_closed === 0 &&
    row.close_date !== null &&
    row.close_date * 1000 <= Date.now()
  ) {
    const now = nowIso();
    await database
      .updateTable("polls")
      .set({ is_closed: 1, closed_at: now, updated_at: now })
      .where("poll_id", "=", row.poll_id)
      .where("is_closed", "=", 0)
      .execute();
    return { ...row, is_closed: 1, closed_at: now, updated_at: now };
  }
  return row;
}

async function findPollBySelector(
  database: Database,
  chatId: number,
  selector: PollSelector,
): Promise<PollRow | undefined> {
  if (selector.pollId) {
    const row = await database
      .selectFrom("polls")
      .selectAll()
      .where("poll_id", "=", selector.pollId)
      .where("chat_id", "=", chatId)
      .executeTakeFirst();
    return row ? await expirePollIfNeeded(database, row) : undefined;
  }
  if (selector.messageId !== undefined) {
    const row = await database
      .selectFrom("polls")
      .selectAll()
      .where("chat_id", "=", chatId)
      .where("message_id", "=", selector.messageId)
      .executeTakeFirst();
    return row ? await expirePollIfNeeded(database, row) : undefined;
  }
  return undefined;
}

export async function createAndTrackPoll(
  database: Database,
  api: Pick<Api, "sendPoll">,
  input: CreatePollInput,
): Promise<PollView> {
  const question = input.question.trim();
  if (!question || question.length > MAX_QUESTION_LENGTH) {
    throw new PollValidationError(
      `Question must be between 1 and ${MAX_QUESTION_LENGTH} characters.`,
    );
  }

  const pollType: PollType = input.type ?? "regular";
  if (pollType !== "regular" && pollType !== "quiz") {
    throw new PollValidationError('type must be "regular" or "quiz".');
  }

  const allowAddingOptions = input.allowAddingOptions === true;
  const isAnonymous = input.isAnonymous === true;
  if (allowAddingOptions && (isAnonymous || pollType === "quiz")) {
    throw new PollValidationError(
      "allow_adding_options is not supported for anonymous polls or quizzes.",
    );
  }

  const options = input.options.map((item) => item.trim());
  const minOptions = allowAddingOptions ? 1 : 2;
  if (options.length < minOptions || options.length > MAX_OPTIONS) {
    throw new PollValidationError(
      `Poll must have between ${minOptions} and ${MAX_OPTIONS} options.`,
    );
  }
  for (const option of options) {
    if (!option || option.length > MAX_OPTION_LENGTH) {
      throw new PollValidationError(
        `Each option must be between 1 and ${MAX_OPTION_LENGTH} characters.`,
      );
    }
  }

  const allowsMultipleAnswers = input.allowsMultipleAnswers === true;
  let correctOptionIds: number[] | undefined;
  if (pollType === "quiz") {
    if (!input.correctOptionIds || input.correctOptionIds.length === 0) {
      throw new PollValidationError(
        "Quiz polls require correct_option_ids with at least one 0-based option index.",
      );
    }
    if (!allowsMultipleAnswers && input.correctOptionIds.length !== 1) {
      throw new PollValidationError(
        "Single-answer quiz polls require exactly one index in correct_option_ids.",
      );
    }
    const sorted = [...new Set(input.correctOptionIds)].sort((a, b) => a - b);
    if (sorted.length !== input.correctOptionIds.length) {
      throw new PollValidationError(
        "correct_option_ids cannot contain duplicate indices.",
      );
    }
    for (const id of sorted) {
      if (!Number.isSafeInteger(id) || id < 0 || id >= options.length) {
        throw new PollValidationError(
          `correct_option_ids index ${id} is out of bounds for ${options.length} options.`,
        );
      }
    }
    correctOptionIds = sorted;
  } else if (input.correctOptionIds !== undefined) {
    throw new PollValidationError(
      "correct_option_ids is only valid when type is quiz.",
    );
  }

  const description = input.description?.trim() || undefined;
  if (description && description.length > MAX_DESCRIPTION_LENGTH) {
    throw new PollValidationError(
      `description must be at most ${MAX_DESCRIPTION_LENGTH} characters.`,
    );
  }

  const explanation = input.explanation?.trim() || undefined;
  if (explanation) {
    if (pollType !== "quiz") {
      throw new PollValidationError(
        "explanation is only valid when type is quiz.",
      );
    }
    if (explanation.length > MAX_EXPLANATION_LENGTH) {
      throw new PollValidationError(
        `explanation must be at most ${MAX_EXPLANATION_LENGTH} characters.`,
      );
    }
    if ((explanation.match(/\n/g)?.length ?? 0) > MAX_EXPLANATION_NEWLINES) {
      throw new PollValidationError(
        `explanation may contain at most ${MAX_EXPLANATION_NEWLINES} line breaks.`,
      );
    }
  }

  if (input.openPeriod !== undefined && input.closeDate !== undefined) {
    throw new PollValidationError(
      "open_period and close_date cannot be used together.",
    );
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  let openPeriod: number | undefined;
  let closeDate: number | undefined;
  if (input.openPeriod !== undefined) {
    if (
      !Number.isSafeInteger(input.openPeriod) ||
      input.openPeriod < MIN_OPEN_PERIOD_SECONDS ||
      input.openPeriod > MAX_OPEN_PERIOD_SECONDS
    ) {
      throw new PollValidationError(
        `open_period must be between ${MIN_OPEN_PERIOD_SECONDS} and ${MAX_OPEN_PERIOD_SECONDS} seconds.`,
      );
    }
    openPeriod = input.openPeriod;
  }
  if (input.closeDate !== undefined) {
    closeDate = parseCloseDateSeconds(input.closeDate);
    const deltaSeconds = closeDate - nowSeconds;
    if (
      deltaSeconds < MIN_OPEN_PERIOD_SECONDS ||
      deltaSeconds > MAX_OPEN_PERIOD_SECONDS
    ) {
      throw new PollValidationError(
        `close_date must be between ${MIN_OPEN_PERIOD_SECONDS} and ${MAX_OPEN_PERIOD_SECONDS} seconds in the future.`,
      );
    }
  }

  const watchMode = normalizeWatchMode(input.watchMode);
  const watchDebounceSeconds = normalizeDebounceSeconds(
    input.watchDebounceSeconds,
  );
  const watchMinVoters = normalizeMinVoters(input.watchMinVoters);
  const watchNote = normalizeWatchNote(input.watchNote);

  const allowsRevoting = input.allowsRevoting ?? pollType !== "quiz";

  const sent = await api.sendPoll(
    input.chatId,
    question,
    options.map((text) => ({ text })),
    {
      is_anonymous: isAnonymous,
      type: pollType,
      allows_multiple_answers: allowsMultipleAnswers,
      allows_revoting: allowsRevoting,
      ...(input.shuffleOptions !== undefined
        ? { shuffle_options: input.shuffleOptions }
        : {}),
      ...(allowAddingOptions ? { allow_adding_options: true } : {}),
      ...(input.hideResultsUntilCloses !== undefined
        ? { hide_results_until_closes: input.hideResultsUntilCloses }
        : {}),
      ...(correctOptionIds ? { correct_option_ids: correctOptionIds } : {}),
      ...(explanation ? { explanation } : {}),
      ...(description ? { description } : {}),
      ...(openPeriod !== undefined ? { open_period: openPeriod } : {}),
      ...(closeDate !== undefined ? { close_date: closeDate } : {}),
      ...(input.disableNotification !== undefined
        ? { disable_notification: input.disableNotification }
        : {}),
      ...(input.protectContent !== undefined
        ? { protect_content: input.protectContent }
        : {}),
      ...(input.topicId !== undefined
        ? { message_thread_id: input.topicId }
        : {}),
      ...(input.replyToMessageId !== undefined
        ? {
            reply_parameters: {
              message_id: input.replyToMessageId,
              allow_sending_without_reply: true,
            },
          }
        : {}),
    },
  );

  const sentPoll = sent.poll;
  const storedOptions = toStoredOptions(sentPoll.options);
  const effectiveCloseDate =
    sentPoll.close_date ??
    closeDate ??
    (openPeriod !== undefined ? (sent.date || nowSeconds) + openPeriod : null);
  const now = nowIso();
  const initialRow: PollRow = {
    poll_id: sentPoll.id,
    chat_id: input.chatId,
    message_id: sent.message_id,
    topic_id: input.topicId ?? null,
    thread_id: input.threadId,
    agent_id: input.agentId,
    agent_name: input.agentName ?? null,
    response_id: null,
    question: sentPoll.question,
    description: description ?? null,
    poll_type: sentPoll.type,
    is_anonymous: sentPoll.is_anonymous ? 1 : 0,
    allows_multiple_answers: sentPoll.allows_multiple_answers ? 1 : 0,
    allows_revoting: allowsRevoting ? 1 : 0,
    allow_adding_options: allowAddingOptions ? 1 : 0,
    hide_results_until_closes: input.hideResultsUntilCloses ? 1 : 0,
    options_json: JSON.stringify(storedOptions),
    correct_option_ids_json: correctOptionIds
      ? JSON.stringify(correctOptionIds)
      : null,
    explanation: explanation ?? null,
    total_voter_count: sentPoll.total_voter_count,
    is_closed: sentPoll.is_closed ? 1 : 0,
    close_date: effectiveCloseDate,
    watch_mode: watchMode,
    watch_min_voters: watchMinVoters,
    watch_debounce_seconds: watchDebounceSeconds,
    watch_note: watchNote,
    watch_expires_at: computeWatchExpiresAt(
      watchMode,
      effectiveCloseDate,
      Date.now(),
    ),
    wake_count: 0,
    last_notified_snapshot_json: null,
    created_at: now,
    updated_at: now,
    closed_at: sentPoll.is_closed ? now : null,
  };
  initialRow.last_notified_snapshot_json = JSON.stringify(
    buildSnapshot(initialRow, storedOptions, []),
  );

  const runtime = getRuntime(database);
  runtime.pendingCreation.add(initialRow.poll_id);

  await database.insertInto("polls").values(initialRow).execute();

  if (effectiveCloseDate !== null && !sentPoll.is_closed) {
    scheduleCloseTimer(database, initialRow.poll_id, effectiveCloseDate);
  }

  return buildPollView(initialRow, []);
}

export async function linkPollsToThread(
  database: Database,
  pollIds: readonly string[],
  link: {
    threadId: number;
    agentId: AgentId;
    agentName: string;
    responseId?: string;
  },
): Promise<PollRow[]> {
  if (pollIds.length === 0) return [];
  const runtime = getRuntime(database);
  const linked: PollRow[] = [];

  for (const pollId of pollIds) {
    try {
      const existing = await database
        .selectFrom("polls")
        .selectAll()
        .where("poll_id", "=", pollId)
        .executeTakeFirst();
      if (!existing) continue;

      const updated: PollRow = {
        ...existing,
        thread_id: link.threadId,
        agent_id: link.agentId,
        agent_name: link.agentName,
        response_id: link.responseId ?? existing.response_id,
        updated_at: nowIso(),
      };
      await database
        .updateTable("polls")
        .set({
          thread_id: updated.thread_id,
          agent_id: updated.agent_id,
          agent_name: updated.agent_name,
          response_id: updated.response_id,
          updated_at: updated.updated_at,
        })
        .where("poll_id", "=", pollId)
        .execute();
      linked.push(updated);
    } finally {
      runtime.pendingCreation.delete(pollId);
      const queued = runtime.pendingReasons.get(pollId);
      if (queued) {
        runtime.pendingReasons.delete(pollId);
        const row = await database
          .selectFrom("polls")
          .select(["watch_mode", "watch_debounce_seconds"])
          .where("poll_id", "=", pollId)
          .executeTakeFirst();
        if (row && row.watch_mode !== "none") {
          schedulePollWake(
            database,
            pollId,
            queued,
            queued === "closed" ? 0 : row.watch_debounce_seconds,
          );
        }
      }
    }
  }

  return linked;
}

export async function updatePollResponseId(
  database: Database,
  pollId: string,
  responseId: string,
): Promise<void> {
  await database
    .updateTable("polls")
    .set({ response_id: responseId, updated_at: nowIso() })
    .where("poll_id", "=", pollId)
    .execute();
}

export async function closeTrackedPoll(
  database: Database,
  api: Pick<Api, "stopPoll">,
  chatId: number,
  selector: PollSelector,
): Promise<PollView> {
  const row = await findPollBySelector(database, chatId, selector);
  if (!row) {
    throw new PollValidationError("Poll was not found in this chat.");
  }

  const runtime = getRuntime(database);
  clearDebounceTimer(runtime, row.poll_id);
  clearCloseTimer(runtime, row.poll_id);
  runtime.pendingReasons.delete(row.poll_id);

  let finalOptions = parsePollOptions(row);
  let totalVoterCount = row.total_voter_count;
  if (row.is_closed === 0) {
    try {
      const stopped = await api.stopPoll(chatId, row.message_id);
      finalOptions = toStoredOptions(stopped.options);
      totalVoterCount = stopped.total_voter_count;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/already been closed/i.test(message)) {
        throw error;
      }
    }
  }

  const voteRows = await database
    .selectFrom("poll_votes")
    .selectAll()
    .where("poll_id", "=", row.poll_id)
    .execute();
  const votes = parsePollVotes(voteRows);
  const now = nowIso();
  const updated: PollRow = {
    ...row,
    options_json: JSON.stringify(finalOptions),
    total_voter_count: totalVoterCount,
    is_closed: 1,
    watch_mode: "none",
    closed_at: row.closed_at ?? now,
    updated_at: now,
  };
  updated.last_notified_snapshot_json = JSON.stringify(
    buildSnapshot(updated, finalOptions, votes),
  );

  await database
    .updateTable("polls")
    .set({
      options_json: updated.options_json,
      total_voter_count: updated.total_voter_count,
      is_closed: 1,
      watch_mode: "none",
      closed_at: updated.closed_at,
      last_notified_snapshot_json: updated.last_notified_snapshot_json,
      updated_at: updated.updated_at,
    })
    .where("poll_id", "=", row.poll_id)
    .execute();

  return buildPollView(updated, votes);
}

export async function updatePollWatch(
  database: Database,
  chatId: number,
  selector: PollSelector,
  updates: UpdatePollWatchInput,
): Promise<PollView> {
  const row = await findPollBySelector(database, chatId, selector);
  if (!row) {
    throw new PollValidationError("Poll was not found in this chat.");
  }

  const nextMode =
    updates.watchMode !== undefined
      ? normalizeWatchMode(updates.watchMode)
      : row.watch_mode;
  if (row.is_closed === 1 && nextMode !== "none") {
    throw new PollValidationError(
      "Cannot enable watching on a poll that is already closed.",
    );
  }

  const nextMinVoters =
    updates.watchMinVoters !== undefined
      ? normalizeMinVoters(updates.watchMinVoters)
      : row.watch_min_voters;
  const nextDebounce =
    updates.watchDebounceSeconds !== undefined
      ? normalizeDebounceSeconds(updates.watchDebounceSeconds)
      : row.watch_debounce_seconds;
  const nextNote =
    updates.watchNote !== undefined
      ? normalizeWatchNote(updates.watchNote)
      : row.watch_note;
  const nextExpiresAt =
    nextMode === "on_vote"
      ? row.watch_mode === "on_vote" && row.watch_expires_at !== null
        ? row.watch_expires_at
        : computeWatchExpiresAt("on_vote", row.close_date, Date.now())
      : null;

  const runtime = getRuntime(database);
  if (nextMode !== "on_vote") {
    clearDebounceTimer(runtime, row.poll_id);
  }
  if (nextMode === "none") {
    runtime.pendingReasons.delete(row.poll_id);
  }

  const now = nowIso();
  const updated: PollRow = {
    ...row,
    watch_mode: nextMode,
    watch_min_voters: nextMinVoters,
    watch_debounce_seconds: nextDebounce,
    watch_note: nextNote,
    watch_expires_at: nextExpiresAt,
    updated_at: now,
  };

  await database
    .updateTable("polls")
    .set({
      watch_mode: updated.watch_mode,
      watch_min_voters: updated.watch_min_voters,
      watch_debounce_seconds: updated.watch_debounce_seconds,
      watch_note: updated.watch_note,
      watch_expires_at: updated.watch_expires_at,
      updated_at: updated.updated_at,
    })
    .where("poll_id", "=", row.poll_id)
    .execute();

  if (row.close_date !== null && row.is_closed === 0) {
    scheduleCloseTimer(database, row.poll_id, row.close_date);
  }

  const voteRows = await database
    .selectFrom("poll_votes")
    .selectAll()
    .where("poll_id", "=", row.poll_id)
    .execute();
  return buildPollView(updated, parsePollVotes(voteRows));
}

export async function getPollView(
  database: Database,
  chatId: number,
  selector: PollSelector,
): Promise<PollView | undefined> {
  const row = await findPollBySelector(database, chatId, selector);
  if (!row) return undefined;
  const voteRows = await database
    .selectFrom("poll_votes")
    .selectAll()
    .where("poll_id", "=", row.poll_id)
    .execute();
  return buildPollView(row, parsePollVotes(voteRows));
}

export async function listPollViews(
  database: Database,
  chatId: number,
  options: { includeClosed?: boolean; limit?: number } = {},
): Promise<PollView[]> {
  const limit = Math.max(1, Math.min(20, Math.floor(options.limit ?? 10)));
  const rows = await database
    .selectFrom("polls")
    .selectAll()
    .where("chat_id", "=", chatId)
    .orderBy("created_at", "desc")
    .execute();

  const views: PollView[] = [];
  for (const rawRow of rows) {
    const row = await expirePollIfNeeded(database, rawRow);
    if (!options.includeClosed && row.is_closed === 1) continue;
    const voteRows = await database
      .selectFrom("poll_votes")
      .selectAll()
      .where("poll_id", "=", row.poll_id)
      .execute();
    views.push(buildPollView(row, parsePollVotes(voteRows)));
    if (views.length >= limit) break;
  }
  return views;
}

export async function ingestTelegramPollUpdate(
  database: Database,
  poll: Poll,
): Promise<boolean> {
  const row = await database
    .selectFrom("polls")
    .selectAll()
    .where("poll_id", "=", poll.id)
    .executeTakeFirst();
  if (!row) return false;

  const existingOptions = new Map(
    parsePollOptions(row).map((option) => [option.persistent_id, option]),
  );
  const nextOptions = toStoredOptions(poll.options).map((option) => {
    const prev = existingOptions.get(option.persistent_id);
    return {
      ...option,
      ...(option.added_by_user_id === undefined &&
      prev?.added_by_user_id !== undefined
        ? { added_by_user_id: prev.added_by_user_id }
        : {}),
      ...(option.added_by_name === undefined &&
      prev?.added_by_name !== undefined
        ? { added_by_name: prev.added_by_name }
        : {}),
    };
  });

  const now = nowIso();
  const becameClosed = row.is_closed === 0 && poll.is_closed;
  const nextCloseDate = poll.close_date ?? row.close_date;

  await database
    .updateTable("polls")
    .set({
      question: poll.question,
      options_json: JSON.stringify(nextOptions),
      total_voter_count: poll.total_voter_count,
      is_closed: poll.is_closed ? 1 : 0,
      close_date: nextCloseDate,
      closed_at: becameClosed ? now : row.closed_at,
      updated_at: now,
    })
    .where("poll_id", "=", poll.id)
    .execute();

  const runtime = getRuntime(database);
  if (becameClosed) {
    clearCloseTimer(runtime, poll.id);
    if (row.watch_mode !== "none") {
      schedulePollWake(database, poll.id, "closed", 0);
    }
  } else if (!poll.is_closed && row.watch_mode === "on_vote") {
    schedulePollWake(database, poll.id, "vote", row.watch_debounce_seconds);
  }

  return true;
}

export async function ingestTelegramPollAnswer(
  database: Database,
  answer: PollAnswer,
): Promise<boolean> {
  const row = await database
    .selectFrom("polls")
    .selectAll()
    .where("poll_id", "=", answer.poll_id)
    .executeTakeFirst();
  if (!row) return false;

  const voterKey = answer.user
    ? `u:${answer.user.id}`
    : answer.voter_chat
      ? `c:${answer.voter_chat.id}`
      : undefined;
  const voterId = answer.user?.id ?? answer.voter_chat?.id;
  if (!voterKey || voterId === undefined) return false;

  const options = parsePollOptions(row);
  const persistentIds =
    answer.option_persistent_ids && answer.option_persistent_ids.length > 0
      ? answer.option_persistent_ids
      : answer.option_ids
          .map((index) => options[index]?.persistent_id)
          .filter((id): id is string => Boolean(id));

  const retracted =
    answer.option_ids.length === 0 && persistentIds.length === 0;
  const now = nowIso();

  if (retracted) {
    await database
      .deleteFrom("poll_votes")
      .where("poll_id", "=", answer.poll_id)
      .where("voter_key", "=", voterKey)
      .execute();
  } else {
    const voteRow: PollVoteRow = {
      poll_id: answer.poll_id,
      voter_key: voterKey,
      voter_id: voterId,
      voter_name: formatUserOrChatName(answer.user, answer.voter_chat),
      option_ids_json: JSON.stringify(answer.option_ids),
      option_persistent_ids_json: JSON.stringify(persistentIds),
      updated_at: now,
    };
    await database
      .insertInto("poll_votes")
      .values(voteRow)
      .onConflict((conflict) =>
        conflict.columns(["poll_id", "voter_key"]).doUpdateSet({
          voter_name: voteRow.voter_name,
          option_ids_json: voteRow.option_ids_json,
          option_persistent_ids_json: voteRow.option_persistent_ids_json,
          updated_at: voteRow.updated_at,
        }),
      )
      .execute();
  }

  if (row.is_closed === 0 && row.watch_mode === "on_vote") {
    schedulePollWake(
      database,
      answer.poll_id,
      "vote",
      row.watch_debounce_seconds,
    );
  }

  return true;
}

export async function ingestTelegramPollOptionChange(
  database: Database,
  chatId: number,
  message: Pick<
    Message,
    "from" | "sender_chat" | "poll_option_added" | "poll_option_deleted"
  >,
): Promise<boolean> {
  const added: PollOptionAdded | undefined = message.poll_option_added;
  const deleted: PollOptionDeleted | undefined = message.poll_option_deleted;
  const pollMessage = added?.poll_message ?? deleted?.poll_message;
  if (!pollMessage || !("message_id" in pollMessage)) return false;

  const row = await database
    .selectFrom("polls")
    .selectAll()
    .where("chat_id", "=", chatId)
    .where("message_id", "=", pollMessage.message_id)
    .executeTakeFirst();
  if (!row) return false;

  const options = parsePollOptions(row);
  let changed = false;

  if (added) {
    const exists = options.some(
      (option) => option.persistent_id === added.option_persistent_id,
    );
    if (!exists) {
      const actorName =
        message.from || message.sender_chat
          ? formatUserOrChatName(message.from, message.sender_chat)
          : undefined;
      options.push({
        persistent_id: added.option_persistent_id,
        text: added.option_text,
        voter_count: 0,
        ...(message.from ? { added_by_user_id: message.from.id } : {}),
        ...(actorName ? { added_by_name: actorName } : {}),
      });
      changed = true;
    }
  }

  if (deleted) {
    const next = options.filter(
      (option) => option.persistent_id !== deleted.option_persistent_id,
    );
    if (next.length !== options.length) {
      options.length = 0;
      options.push(...next);
      changed = true;
    }
  }

  if (!changed) return false;

  await database
    .updateTable("polls")
    .set({ options_json: JSON.stringify(options), updated_at: nowIso() })
    .where("poll_id", "=", row.poll_id)
    .execute();

  if (row.is_closed === 0 && row.watch_mode === "on_vote") {
    schedulePollWake(database, row.poll_id, "vote", row.watch_debounce_seconds);
  }
  return true;
}

export async function startPollDispatcher(
  database: Database,
  api: Api,
  onWake: PollWakeHandler,
): Promise<void> {
  const runtime = getRuntime(database);
  runtime.api = api;
  runtime.onWake = onWake;

  const openPolls = await database
    .selectFrom("polls")
    .select(["poll_id", "close_date"])
    .where("is_closed", "=", 0)
    .execute();

  for (const poll of openPolls) {
    if (poll.close_date !== null) {
      scheduleCloseTimer(database, poll.poll_id, poll.close_date);
    }
  }
}

export function stopPollDispatcher(database: Database): void {
  const runtime = runtimes.get(database);
  if (!runtime) return;
  for (const timer of runtime.debounceTimers.values()) clearTimeout(timer);
  for (const timer of runtime.closeTimers.values()) clearTimeout(timer);
  runtime.debounceTimers.clear();
  runtime.firstPendingAt.clear();
  runtime.closeTimers.clear();
  runtime.pendingReasons.clear();
  runtime.pendingCreation.clear();
  runtime.onWake = undefined;
}

export const pollsComposer = new Composer<Context>();

pollsComposer.on("poll", async (ctx, next) => {
  try {
    await ingestTelegramPollUpdate(ctx.database, ctx.poll);
  } catch (error) {
    logError("Failed to ingest poll update", { error });
  }
  await next();
});

pollsComposer.on("poll_answer", async (ctx, next) => {
  try {
    await ingestTelegramPollAnswer(ctx.database, ctx.pollAnswer);
  } catch (error) {
    logError("Failed to ingest poll_answer update", { error });
  }
  await next();
});

pollsComposer.on("message", async (ctx, next) => {
  if (
    ctx.chat &&
    (ctx.message.poll_option_added || ctx.message.poll_option_deleted)
  ) {
    try {
      await ingestTelegramPollOptionChange(
        ctx.database,
        ctx.chat.id,
        ctx.message,
      );
    } catch (error) {
      logError("Failed to ingest poll option service message", { error });
    }
  }
  await next();
});
