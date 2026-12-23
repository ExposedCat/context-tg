import { lookup } from "node:dns/promises";
import { get as getHttp, type IncomingMessage } from "node:http";
import { get as getHttps } from "node:https";
import { isIP } from "node:net";
import type { Api } from "grammy";
import ipaddr from "ipaddr.js";
import type { Selectable } from "kysely";
import type { Database } from "./database.ts";
import { APP_ENV } from "./env.ts";

export type PdfsTable = {
  id: string;
  file_id: string;
  chat_id: number | null;
  file_name: string | null;
  file_size: number | null;
  created_at: string;
};

export type StoredPdf = Selectable<PdfsTable>;

export const MAX_PDF_BYTES = 20 * 1024 * 1024;
const PDF_DOWNLOAD_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const PDF_MAGIC_HEADER = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
const PDF_MAGIC_SCAN_BYTES = 1024;
const MAX_DISPLAY_FILENAME_CHARS = 120;

const pendingPdfRegistrations = new WeakMap<
  Database,
  Map<string, Promise<StoredPdf>>
>();

type DnsLookupResult = Array<{ address: string; family?: number }>;

export type PublicPdfFetchOptions = {
  maxBytes?: number;
  timeoutMs?: number;
  lookup?: (hostname: string) => Promise<DnsLookupResult>;
  request?: (
    url: URL,
    resolvedAddress: string,
    signal: AbortSignal,
  ) => Promise<IncomingMessage>;
};

export function sanitizePdfText(value: string): string {
  let sanitized = "";
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) continue;
    if (
      (codePoint >= 0x00 && codePoint <= 0x08) ||
      codePoint === 0x0b ||
      codePoint === 0x0c ||
      (codePoint >= 0x0e && codePoint <= 0x1f) ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      codePoint === 0x061c ||
      (codePoint >= 0x200b && codePoint <= 0x200f) ||
      (codePoint >= 0x202a && codePoint <= 0x202e) ||
      (codePoint >= 0x2060 && codePoint <= 0x2069) ||
      codePoint === 0xfeff ||
      (codePoint >= 0xe0000 && codePoint <= 0xe007f)
    ) {
      continue;
    }
    sanitized += character;
  }
  return sanitized.replaceAll(/\r\n?/g, "\n");
}

export function sanitizePdfFileName(
  fileName: string | null | undefined,
): string | undefined {
  if (!fileName) return undefined;
  const cleaned = sanitizePdfText(fileName)
    .replaceAll(/[\n\t[\]()]/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_DISPLAY_FILENAME_CHARS
    ? `${cleaned.slice(0, MAX_DISPLAY_FILENAME_CHARS - 1).trimEnd()}…`
    : cleaned;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatPdfReference(pdf: {
  id: string;
  file_name?: string | null;
  file_size?: number | null;
}): string {
  const safeName = sanitizePdfFileName(pdf.file_name);
  const details = [`id=${pdf.id}`];
  if (
    typeof pdf.file_size === "number" &&
    Number.isFinite(pdf.file_size) &&
    pdf.file_size > 0
  ) {
    details.push(formatByteSize(pdf.file_size));
  }
  const label = safeName ? `pdf ${safeName}` : "pdf";
  return `[${label} (${details.join(", ")})]`;
}

function createPdfId(): string {
  return `pdf_${crypto.randomUUID().replaceAll("-", "")}`;
}

export async function savePdfFileId(
  database: Database,
  fileId: string,
  options: {
    chatId?: number;
    fileName?: string;
    fileSize?: number;
  } = {},
): Promise<StoredPdf> {
  const normalizedFileId = fileId.trim();
  if (!normalizedFileId) {
    throw new Error("Telegram PDF file id is empty.");
  }

  const chatId = options.chatId ?? null;
  const fileName = sanitizePdfFileName(options.fileName) ?? null;
  const fileSize =
    typeof options.fileSize === "number" &&
    Number.isFinite(options.fileSize) &&
    options.fileSize >= 0
      ? Math.floor(options.fileSize)
      : null;

  let databaseRegistrations = pendingPdfRegistrations.get(database);
  if (!databaseRegistrations) {
    databaseRegistrations = new Map();
    pendingPdfRegistrations.set(database, databaseRegistrations);
  }

  const registrationKey = `${chatId ?? "global"}:${normalizedFileId}`;
  const pending = databaseRegistrations.get(registrationKey);
  if (pending) {
    return await pending;
  }

  const registration = (async () => {
    let query = database
      .selectFrom("pdfs")
      .selectAll()
      .where("file_id", "=", normalizedFileId);
    query =
      chatId === null
        ? query.where("chat_id", "is", null)
        : query.where("chat_id", "=", chatId);
    const existing = await query.executeTakeFirst();

    if (existing) {
      return existing;
    }

    const pdf: StoredPdf = {
      id: createPdfId(),
      file_id: normalizedFileId,
      chat_id: chatId,
      file_name: fileName,
      file_size: fileSize,
      created_at: new Date().toISOString(),
    };
    await database.insertInto("pdfs").values(pdf).execute();
    return pdf;
  })();
  databaseRegistrations.set(registrationKey, registration);

  try {
    return await registration;
  } finally {
    if (databaseRegistrations.get(registrationKey) === registration) {
      databaseRegistrations.delete(registrationKey);
    }
  }
}

export async function getPdfById(
  database: Database,
  pdfId: string,
  chatId?: number,
): Promise<StoredPdf | undefined> {
  const pdf = await database
    .selectFrom("pdfs")
    .selectAll()
    .where("id", "=", pdfId)
    .executeTakeFirst();

  if (!pdf) return undefined;
  if (pdf.chat_id !== null && chatId !== undefined && pdf.chat_id !== chatId) {
    return undefined;
  }
  return pdf;
}

export function isPublicUnicastAddress(address: string): boolean {
  try {
    return ipaddr.process(address).range() === "unicast";
  } catch {
    return false;
  }
}

export function assertPdfMagicBytes(
  bytes: Uint8Array,
  contentType?: string,
): void {
  if (bytes.byteLength === 0) {
    throw new Error("PDF download returned an empty file.");
  }

  const scanLimit = Math.min(bytes.byteLength, PDF_MAGIC_SCAN_BYTES);
  const maxStart = scanLimit - PDF_MAGIC_HEADER.byteLength;
  for (let offset = 0; offset <= maxStart; offset++) {
    let matched = true;
    for (let index = 0; index < PDF_MAGIC_HEADER.byteLength; index++) {
      if (bytes[offset + index] !== PDF_MAGIC_HEADER[index]) {
        matched = false;
        break;
      }
    }
    if (matched) return;
  }

  const mimeType = contentType?.split(";")[0].trim();
  if (mimeType) {
    throw new Error(
      `Downloaded content (${mimeType}) is not a valid PDF document.`,
    );
  }
  throw new Error("Downloaded content is not a valid PDF document.");
}

function defaultRequestPublicUrl(
  url: URL,
  resolvedAddress: string,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const get = url.protocol === "https:" ? getHttps : getHttp;
  return new Promise((resolve, reject) => {
    get(
      {
        hostname: resolvedAddress,
        port: url.port,
        path: url.pathname + url.search,
        servername: isIP(hostname) ? undefined : hostname,
        headers: {
          host: url.host,
          accept: "application/pdf, application/octet-stream;q=0.9, */*;q=0.1",
          "accept-encoding": "identity",
          "user-agent": "context-tg-pdf-reader/1.0",
        },
        agent: false,
        signal,
      },
      resolve,
    ).once("error", reject);
  });
}

function combineDownloadSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function fetchPublicPdfBytes(
  rawUrl: string,
  signal?: AbortSignal,
  options: PublicPdfFetchOptions = {},
): Promise<{ bytes: Uint8Array; finalUrl: string; fileName?: string }> {
  const maxBytes = options.maxBytes ?? MAX_PDF_BYTES;
  const downloadSignal = combineDownloadSignal(
    signal,
    options.timeoutMs ?? PDF_DOWNLOAD_TIMEOUT_MS,
  );
  const resolveHost =
    options.lookup ?? ((hostname: string) => lookup(hostname, { all: true }));
  const sendRequest = options.request ?? defaultRequestPublicUrl;

  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    throw new Error("PDF URL is invalid.");
  }

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    downloadSignal.throwIfAborted();
    if (
      (target.protocol !== "http:" && target.protocol !== "https:") ||
      target.username ||
      target.password
    ) {
      throw new Error(
        "PDF downloads require a public HTTP(S) URL without embedded credentials.",
      );
    }

    const hostname = target.hostname.replace(/^\[|\]$/g, "");
    if (!hostname) {
      throw new Error("PDF URL is missing a hostname.");
    }

    const addresses = isIP(hostname)
      ? [{ address: hostname }]
      : await resolveHost(hostname);
    downloadSignal.throwIfAborted();
    if (
      addresses.length === 0 ||
      addresses.some(({ address }) => !isPublicUnicastAddress(address))
    ) {
      throw new Error(
        "PDF downloads only allow public internet addresses (private, local, and internal network addresses are blocked).",
      );
    }

    const response = await sendRequest(
      target,
      addresses[0].address,
      downloadSignal,
    );
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (status >= 300 && status < 400 && location) {
      response.destroy();
      target = new URL(location, target);
      continue;
    }

    if (status < 200 || status >= 300) {
      response.destroy();
      throw new Error(`PDF download failed with HTTP ${status}.`);
    }

    const contentLength = Number(response.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      response.destroy();
      throw new Error(
        `PDF exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB size limit.`,
      );
    }

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      for await (const chunk of response) {
        downloadSignal.throwIfAborted();
        const part =
          chunk instanceof Uint8Array
            ? chunk
            : new Uint8Array(Buffer.from(chunk));
        totalBytes += part.byteLength;
        if (totalBytes > maxBytes) {
          response.destroy();
          throw new Error(
            `PDF exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB size limit.`,
          );
        }
        chunks.push(part);
      }
    } catch (error) {
      response.destroy();
      throw error;
    }

    const bytes = new Uint8Array(Buffer.concat(chunks, totalBytes));
    const contentType = Array.isArray(response.headers["content-type"])
      ? response.headers["content-type"][0]
      : response.headers["content-type"];
    assertPdfMagicBytes(bytes, contentType);

    const pathSegment = target.pathname.split("/").filter(Boolean).at(-1);
    let decodedSegment: string | undefined;
    if (pathSegment) {
      try {
        decodedSegment = decodeURIComponent(pathSegment);
      } catch {
        decodedSegment = pathSegment;
      }
    }

    return {
      bytes,
      finalUrl: target.href,
      fileName: sanitizePdfFileName(decodedSegment),
    };
  }

  throw new Error("PDF download exceeded the redirect limit.");
}

function getTelegramFileUrl(filePath: string): string {
  const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
  return `https://api.telegram.org/file/bot${APP_ENV.BOT_TOKEN}/${encodedPath}`;
}

async function readStreamWithByteLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(
          `PDF exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB size limit.`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return new Uint8Array(Buffer.concat(chunks, totalBytes));
}

export async function downloadTelegramPdfBytes(
  api: Api,
  fileId: string,
  signal?: AbortSignal,
  knownFileSize?: number | null,
  maxBytes = MAX_PDF_BYTES,
): Promise<Uint8Array> {
  if (
    typeof knownFileSize === "number" &&
    Number.isFinite(knownFileSize) &&
    knownFileSize > maxBytes
  ) {
    throw new Error(
      `PDF exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB size limit.`,
    );
  }

  const downloadSignal = combineDownloadSignal(signal, PDF_DOWNLOAD_TIMEOUT_MS);
  const file = await api.getFile(
    fileId,
    downloadSignal as Parameters<Api["getFile"]>[1],
  );

  if (!file.file_path) {
    throw new Error("Telegram PDF file path is unavailable.");
  }

  if (
    typeof file.file_size === "number" &&
    Number.isFinite(file.file_size) &&
    file.file_size > maxBytes
  ) {
    throw new Error(
      `PDF exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB size limit.`,
    );
  }

  const response = await fetch(getTelegramFileUrl(file.file_path), {
    signal: downloadSignal,
  });

  if (!response.ok) {
    throw Object.assign(
      new Error(`Telegram PDF download failed: HTTP ${response.status}.`),
      { status: response.status },
    );
  }

  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(
      `PDF exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB size limit.`,
    );
  }

  const bytes = response.body
    ? await readStreamWithByteLimit(response.body, maxBytes, downloadSignal)
    : new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw new Error(
      `PDF exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB size limit.`,
    );
  }

  assertPdfMagicBytes(bytes, response.headers.get("content-type") ?? undefined);
  return bytes;
}
