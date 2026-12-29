import { createDebug } from "@grammyjs/debug";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type OpenAI from "openai";
import type { Database } from "./database.ts";
import { APP_ENV } from "./env.ts";
import {
  downloadTelegramImageDataUrl,
  downloadWebImageDataUrl,
  getImageById,
} from "./images.ts";
import type {
  FunctionToolRunner,
  LlmImageInput,
  LlmToolContext,
} from "./llm-tools/types.ts";

const logError = createDebug("app:housik-mcp:error");
const TG_IMAGE_MARKDOWN_PATTERN =
  /^!\[[^\]\r\n]*\]\(tg:\/\/(?:photo|document)\?id=([A-Za-z0-9_-]{1,64})\)$/;
const TG_IMAGE_URI_PATTERN =
  /^tg:\/\/(?:photo|document)\?id=([A-Za-z0-9_-]{1,64})$/;
const HOUSIK_IMAGE_PROPERTY = {
  type: "string",
  description:
    "Image to upload: a saved image ID from generate_image or a tg://photo / tg://document reference (e.g. image_...), or a direct HTTP(S) image URL.",
} as const;

export type ChatHousikTripTable = {
  chat_id: number;
  trip_id: string;
  enabled_by: number;
  enabled_at: number;
};

export type HousikTripSummary = {
  id: string;
  name: string;
  house: string;
  start: string;
  departure: string;
  nights: number;
  currency: string;
  people_count: number;
  total_czk: number;
  my_net_czk: number;
  role: "owner" | "guest";
  my_member_id: string | null;
};

export type HousikToolName = `housik_${string}`;

export type HousikMcpTools = {
  instructions?: string;
  trips: HousikTripSummary[];
  definitions: OpenAI.Responses.FunctionTool[];
  runners: Map<HousikToolName, FunctionToolRunner>;
  close: () => Promise<void>;
};

export function isHousikToolName(name: string): name is HousikToolName {
  return /^housik_[A-Za-z0-9_-]{1,56}$/.test(name);
}

export async function getEnabledHousikTripIds(
  database: Database,
  chatId: number,
): Promise<string[]> {
  const rows = await database
    .selectFrom("chat_housik_trips")
    .select("trip_id")
    .where("chat_id", "=", chatId)
    .orderBy("enabled_at", "asc")
    .execute();
  return rows.map((row) => row.trip_id);
}

export async function setHousikTripEnabled(
  database: Database,
  chatId: number,
  tripId: string,
  userId: number,
  enabled: boolean,
): Promise<void> {
  if (!enabled) {
    await database
      .deleteFrom("chat_housik_trips")
      .where("chat_id", "=", chatId)
      .where("trip_id", "=", tripId)
      .execute();
    return;
  }
  const now = Date.now();
  await database
    .insertInto("chat_housik_trips")
    .values({
      chat_id: chatId,
      trip_id: tripId,
      enabled_by: userId,
      enabled_at: now,
    })
    .onConflict((conflict) =>
      conflict
        .columns(["chat_id", "trip_id"])
        .doUpdateSet({ enabled_by: userId, enabled_at: now }),
    )
    .execute();
}

function createHousikClient(signal?: AbortSignal) {
  const client = new Client({ name: "context-tg", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(APP_ENV.HOUSIK_MCP_URL),
    {
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        fetch(input, {
          ...init,
          signal: AbortSignal.any([
            AbortSignal.timeout(30_000),
            ...(signal ? [signal] : []),
            ...(init?.signal ? [init.signal] : []),
          ]),
        }),
    },
  );
  return { client, transport };
}

function extractTextError(result: Record<string, unknown>): string {
  if (Array.isArray(result.content)) {
    const texts = result.content
      .filter(
        (item): item is { type: string; text: string } =>
          Boolean(item) &&
          typeof item === "object" &&
          "type" in item &&
          item.type === "text" &&
          "text" in item &&
          typeof item.text === "string",
      )
      .map((item) => item.text);
    if (texts.length > 0) return texts.join("\n");
  }
  return JSON.stringify(result.structuredContent ?? result.content ?? result);
}

function extractInputImages(content: unknown): LlmImageInput[] {
  if (!Array.isArray(content)) return [];
  const images: LlmImageInput[] = [];
  for (const item of content) {
    if (
      item &&
      typeof item === "object" &&
      "type" in item &&
      item.type === "image" &&
      "data" in item &&
      typeof item.data === "string" &&
      "mimeType" in item &&
      typeof item.mimeType === "string"
    ) {
      images.push({
        image_url: `data:${item.mimeType};base64,${item.data}`,
        detail: "high",
      });
    }
  }
  return images;
}

function getHttpUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

function extractSavedImageId(reference: string): string {
  return (
    TG_IMAGE_MARKDOWN_PATTERN.exec(reference)?.[1] ??
    TG_IMAGE_URI_PATTERN.exec(reference)?.[1] ??
    reference
  );
}

function extractBase64FromDataUrl(dataUrl: string): string {
  const commaIndex = dataUrl.indexOf(",");
  if (commaIndex === -1) {
    throw new Error("Failed to encode image as base64.");
  }
  return dataUrl.slice(commaIndex + 1);
}

async function resolveHousikImageBase64(
  reference: string,
  database: Database,
  options: Parameters<FunctionToolRunner>[2],
): Promise<string> {
  const trimmed = reference.trim();
  if (!trimmed) {
    throw new Error("Image reference cannot be empty.");
  }

  const url = getHttpUrl(trimmed);
  if (url) {
    const dataUrl = await downloadWebImageDataUrl(url, options?.signal);
    return extractBase64FromDataUrl(dataUrl);
  }

  if (!options?.api) {
    throw new Error("Cannot load saved image: Telegram API is unavailable.");
  }

  const imageId = extractSavedImageId(trimmed);
  const stored = await getImageById(database, imageId);
  if (!stored) {
    throw new Error(`Unknown saved image id: ${imageId}`);
  }

  const dataUrl = await downloadTelegramImageDataUrl(
    options.api,
    stored.file_id,
    undefined,
    options.signal,
  );
  return extractBase64FromDataUrl(dataUrl);
}

export async function listUserHousikTrips(
  userId: number,
  options: { allowedTripIds?: string[]; signal?: AbortSignal } = {},
): Promise<{ linked: boolean; trips: HousikTripSummary[] }> {
  const { client, transport } = createHousikClient(options.signal);
  try {
    await client.connect(transport);
    const result = await client.callTool(
      {
        name: "list_trips",
        arguments: {
          telegramUserId: userId,
          ...(options.allowedTripIds
            ? { allowedTripIds: options.allowedTripIds }
            : {}),
        },
      },
      undefined,
      { signal: options.signal, timeout: 30_000 },
    );
    if (result.isError) throw new Error(extractTextError(result));
    const data = result.structuredContent as
      | { linked?: boolean; trips?: HousikTripSummary[] }
      | undefined;
    return {
      linked: Boolean(data?.linked),
      trips: Array.isArray(data?.trips) ? data.trips : [],
    };
  } finally {
    await client.close().catch(() => {});
  }
}

export async function connectHousikMcp(
  database: Database | undefined,
  context: LlmToolContext | undefined,
  signal?: AbortSignal,
): Promise<HousikMcpTools | undefined> {
  const userId = context?.userId;
  const chatId = context?.chatId;
  if (
    !database ||
    chatId === undefined ||
    userId === undefined ||
    !Number.isSafeInteger(userId) ||
    userId <= 0
  )
    return undefined;

  const enabledTripIds = await getEnabledHousikTripIds(database, chatId);
  if (enabledTripIds.length === 0) return undefined;

  const { client, transport } = createHousikClient(signal);
  try {
    await client.connect(transport);
    const tripCheck = await client.callTool(
      {
        name: "list_trips",
        arguments: {
          telegramUserId: userId,
          allowedTripIds: enabledTripIds,
        },
      },
      undefined,
      { signal, timeout: 30_000 },
    );
    if (tripCheck.isError) throw new Error(extractTextError(tripCheck));
    const checkData = tripCheck.structuredContent as
      | { linked?: boolean; trips?: HousikTripSummary[] }
      | undefined;
    const accessibleTrips =
      checkData?.linked && Array.isArray(checkData.trips)
        ? checkData.trips
        : [];
    if (accessibleTrips.length === 0) {
      await client.close().catch(() => {});
      return undefined;
    }

    const definitions: OpenAI.Responses.FunctionTool[] = [];
    const runners = new Map<HousikToolName, FunctionToolRunner>();
    let cursor: string | undefined;
    do {
      const result = await client.listTools(cursor ? { cursor } : undefined, {
        signal,
      });
      for (const tool of result.tools) {
        const name = `housik_${tool.name}`;
        if (!isHousikToolName(name))
          throw new Error(`Unsupported Housik MCP tool name: ${tool.name}`);
        const {
          telegramUserId: _telegramUserId,
          allowedTripIds: _allowedTripIds,
          ...rawProperties
        } = tool.inputSchema.properties ?? {};
        const hasImageBase64 = Object.hasOwn(rawProperties, "imageBase64");
        const hasClearOption = Object.hasOwn(rawProperties, "clear");
        const properties = hasImageBase64
          ? (() => {
              const { imageBase64: _imageBase64, ...rest } = rawProperties;
              return { ...rest, image: HOUSIK_IMAGE_PROPERTY };
            })()
          : rawProperties;
        const required =
          tool.inputSchema.required
            ?.filter(
              (key: string) =>
                key !== "telegramUserId" && key !== "allowedTripIds",
            )
            .map((key: string) =>
              hasImageBase64 && key === "imageBase64" ? "image" : key,
            ) ?? [];
        definitions.push({
          type: "function",
          name,
          description: `Housik: ${tool.description ?? tool.name}`,
          parameters: {
            ...tool.inputSchema,
            properties,
            required,
          },
          strict: false,
        });
        runners.set(name, async (args, _context, options) => {
          const currentAllowed = await getEnabledHousikTripIds(
            database,
            chatId,
          );
          if (currentAllowed.length === 0)
            throw new Error("No Housik trips are enabled for this chat.");

          const forwardArgs: Record<string, unknown> = { ...args };
          if (hasImageBase64) {
            const rawImage = forwardArgs.image;
            delete forwardArgs.image;
            delete forwardArgs.imageBase64;
            const isClearing = hasClearOption && forwardArgs.clear === true;

            if (rawImage !== undefined) {
              if (typeof rawImage !== "string" || !rawImage.trim()) {
                throw new Error(
                  "image must be a saved image ID or direct HTTP(S) image URL.",
                );
              }
              if (isClearing) {
                throw new Error(
                  "Provide either image or clear=true, not both.",
                );
              }
              forwardArgs.imageBase64 = await resolveHousikImageBase64(
                rawImage,
                database,
                options,
              );
            } else if (!isClearing) {
              if (hasClearOption) {
                throw new Error(
                  "Provide an image (saved image ID or direct HTTP(S) URL) or set clear=true.",
                );
              }
              if (required.includes("image")) {
                throw new Error(
                  "image is required (saved image ID or direct HTTP(S) URL).",
                );
              }
            }
          }

          const callResult = await client.callTool(
            {
              name: tool.name,
              arguments: {
                ...forwardArgs,
                telegramUserId: userId,
                allowedTripIds: currentAllowed,
              },
            },
            undefined,
            { signal: options?.signal, timeout: 60_000 },
          );
          if (callResult.isError) throw new Error(extractTextError(callResult));
          const output = JSON.stringify(
            callResult.structuredContent ?? callResult.content,
          );
          const inputImages = extractInputImages(callResult.content);
          return inputImages.length > 0 ? { output, inputImages } : output;
        });
      }
      cursor = result.nextCursor;
    } while (cursor);

    return {
      definitions,
      runners,
      trips: accessibleTrips,
      instructions: client.getInstructions(),
      close: () => client.close(),
    };
  } catch (error) {
    await client.close().catch((closeError: unknown) => {
      logError("Failed to close unavailable Housik MCP client", {
        error: closeError,
      });
    });
    signal?.throwIfAborted();
    logError("Housik MCP is unavailable; omitting housik tools", { error });
    return undefined;
  }
}
