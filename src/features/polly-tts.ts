import { createHash, createHmac } from "node:crypto";
import { APP_ENV } from "./env.ts";

export const MAX_POLLY_VOICE_CHARS = 2900;
const POLLY_TTS_TIMEOUT_MS = 20_000;
const OPUS_SAMPLE_RATE = 48_000;
const OGG_CAPTURE = [0x4f, 0x67, 0x67, 0x53] as const;
const OPUS_HEAD = [0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64] as const;

export type PollyTtsConfig = {
  accessKeyId?: string;
  secretAccessKey?: string;
  region?: string;
  voice?: string;
  engine?: string;
};

export type PollyTtsResult = {
  audio: Uint8Array;
  duration?: number;
  voice: string;
  engine: string;
  characters: number;
};

export class PollyTtsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PollyTtsValidationError";
  }
}

export class PollyTtsConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PollyTtsConfigError";
  }
}

function getEffectiveConfig(overrides?: PollyTtsConfig) {
  return {
    accessKeyId: (
      overrides?.accessKeyId ??
      APP_ENV.AWS_ACCESS_KEY_ID ??
      ""
    ).trim(),
    secretAccessKey: (
      overrides?.secretAccessKey ??
      APP_ENV.AWS_SECRET_ACCESS_KEY ??
      ""
    ).trim(),
    region: (overrides?.region ?? APP_ENV.AWS_REGION).trim() || "eu-central-1",
    voice: (overrides?.voice ?? APP_ENV.POLLY_VOICE).trim() || "Maxim",
    engine: (overrides?.engine ?? APP_ENV.POLLY_ENGINE).trim() || "standard",
  };
}

export function isPollyTtsConfigured(overrides?: PollyTtsConfig): boolean {
  const config = getEffectiveConfig(overrides);
  return Boolean(config.accessKeyId && config.secretAccessKey && config.voice);
}

function hmacSha256(key: Buffer | string, message: string): Buffer {
  return createHmac("sha256", key).update(message, "utf8").digest();
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function signPollyRequestHeaders(
  body: Uint8Array,
  params: {
    host: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
    now?: Date;
  },
): Record<string, string> {
  const now = params.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);
  const canonicalHeaders = `content-type:application/json\nhost:${params.host}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "content-type;host;x-amz-date";
  const canonicalRequest = `POST\n/v1/speech\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const scope = `${dateStamp}/${params.region}/polly/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256Hex(canonicalRequest)}`;
  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, "polly");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning)
    .update(stringToSign, "utf8")
    .digest("hex");

  return {
    "Content-Type": "application/json",
    "X-Amz-Date": amzDate,
    Authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function matchesBytes(
  data: Uint8Array,
  offset: number,
  pattern: readonly number[],
): boolean {
  if (offset + pattern.length > data.length) return false;
  for (let i = 0; i < pattern.length; i++) {
    if (data[offset + i] !== pattern[i]) return false;
  }
  return true;
}

export function parseOggOpusDurationSeconds(
  audio: Uint8Array,
): number | undefined {
  if (audio.length < 27) return undefined;
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  let offset = 0;
  let preSkip = 0;
  let maxGranule = 0n;

  while (offset + 27 <= audio.length) {
    if (!matchesBytes(audio, offset, OGG_CAPTURE)) break;
    const pageSegments = audio[offset + 26];
    const headerEnd = offset + 27 + pageSegments;
    if (headerEnd > audio.length) break;

    let bodyLength = 0;
    for (let i = 0; i < pageSegments; i++) {
      bodyLength += audio[offset + 27 + i];
    }
    const nextOffset = headerEnd + bodyLength;
    if (nextOffset > audio.length) break;

    if (bodyLength >= 12 && matchesBytes(audio, headerEnd, OPUS_HEAD)) {
      preSkip = view.getUint16(headerEnd + 10, true);
    }

    const granule = view.getBigUint64(offset + 6, true);
    if (granule !== 0xffff_ffff_ffff_ffffn && granule > maxGranule) {
      maxGranule = granule;
    }

    offset = nextOffset;
  }

  if (maxGranule === 0n) return undefined;
  const samples =
    maxGranule > BigInt(preSkip) ? maxGranule - BigInt(preSkip) : 0n;
  return Math.max(1, Math.round(Number(samples) / OPUS_SAMPLE_RATE));
}

export async function synthesizePollyVoice(
  text: string,
  options: {
    config?: PollyTtsConfig;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<PollyTtsResult> {
  const clean = text.trim().replace(/\s+/g, " ");
  if (!clean) {
    throw new PollyTtsValidationError("Voice text cannot be empty.");
  }
  if (clean.length > MAX_POLLY_VOICE_CHARS) {
    throw new PollyTtsValidationError(
      `Voice text is too long: maximum is ${MAX_POLLY_VOICE_CHARS} characters.`,
    );
  }

  const config = getEffectiveConfig(options.config);
  if (!config.accessKeyId || !config.secretAccessKey) {
    throw new PollyTtsConfigError(
      "Amazon Polly TTS is not configured (AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY missing).",
    );
  }

  const host = `polly.${config.region}.amazonaws.com`;
  const url = `https://${host}/v1/speech`;
  const body = new TextEncoder().encode(
    JSON.stringify({
      Engine: config.engine,
      OutputFormat: "ogg_opus",
      Text: clean,
      VoiceId: config.voice,
    }),
  );
  const headers = signPollyRequestHeaders(body, {
    host,
    region: config.region,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  });

  const timeoutSignal = AbortSignal.timeout(POLLY_TTS_TIMEOUT_MS);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  const response = await (options.fetchImpl ?? fetch)(url, {
    method: "POST",
    headers,
    body,
    signal,
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    throw new Error(
      `Amazon Polly returned HTTP ${response.status}${errorBody ? `: ${errorBody.slice(0, 200)}` : ""}`,
    );
  }

  const audio = new Uint8Array(await response.arrayBuffer());
  if (audio.byteLength === 0) {
    throw new Error("Amazon Polly returned an empty audio stream.");
  }

  return {
    audio,
    duration: parseOggOpusDurationSeconds(audio),
    voice: config.voice,
    engine: config.engine,
    characters: clean.length,
  };
}
