import { test } from "bun:test";
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert";
import {
  MAX_POLLY_VOICE_CHARS,
  PollyTtsConfigError,
  PollyTtsValidationError,
  parseOggOpusDurationSeconds,
  signPollyRequestHeaders,
  synthesizePollyVoice,
} from "./polly-tts.ts";

function buildOggPage(granule: bigint, payload: Uint8Array): Uint8Array {
  const header = new Uint8Array(28 + payload.length);
  header.set([0x4f, 0x67, 0x67, 0x53], 0);
  const view = new DataView(header.buffer);
  view.setBigUint64(6, granule, true);
  header[26] = 1;
  header[27] = payload.length;
  header.set(payload, 28);
  return header;
}

function buildTestOggOpus(
  seconds: number,
  preSkip = 312,
): Uint8Array<ArrayBuffer> {
  const opusHead = new Uint8Array(19);
  opusHead.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0);
  new DataView(opusHead.buffer).setUint16(10, preSkip, true);
  const page1 = buildOggPage(0n, opusHead);
  const page2 = buildOggPage(
    BigInt(seconds * 48_000 + preSkip),
    new Uint8Array([0x01, 0x02, 0x03]),
  );
  const combined = new Uint8Array(page1.length + page2.length);
  combined.set(page1, 0);
  combined.set(page2, page1.length);
  return combined;
}

test("signPollyRequestHeaders produces deterministic AWS SigV4 headers", () => {
  const body = new TextEncoder().encode('{"Text":"Привет"}');
  const headers = signPollyRequestHeaders(body, {
    host: "polly.eu-central-1.amazonaws.com",
    region: "eu-central-1",
    accessKeyId: "AKIAEXAMPLE",
    secretAccessKey: "secret-example",
    now: new Date("2026-12-18T00:00:00.000Z"),
  });

  strictEqual(headers["Content-Type"], "application/json");
  strictEqual(headers["X-Amz-Date"], "20261218T000000Z");
  ok(
    headers.Authorization.startsWith(
      "AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20261218/eu-central-1/polly/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=",
    ),
  );
  strictEqual(headers.Authorization.split("Signature=")[1]?.length, 64);
});

test("parseOggOpusDurationSeconds extracts duration from Ogg/Opus pages", () => {
  strictEqual(parseOggOpusDurationSeconds(buildTestOggOpus(4)), 4);
  strictEqual(
    parseOggOpusDurationSeconds(new Uint8Array([1, 2, 3])),
    undefined,
  );
});

test("synthesizePollyVoice validates input, signs request, and returns ogg_opus audio", async () => {
  await rejects(
    synthesizePollyVoice("   ", {
      config: { accessKeyId: "k", secretAccessKey: "s" },
    }),
    PollyTtsValidationError,
  );
  await rejects(
    synthesizePollyVoice("a".repeat(MAX_POLLY_VOICE_CHARS + 1), {
      config: { accessKeyId: "k", secretAccessKey: "s" },
    }),
    PollyTtsValidationError,
  );
  await rejects(
    synthesizePollyVoice("Привет", {
      config: { accessKeyId: "", secretAccessKey: "" },
    }),
    PollyTtsConfigError,
  );

  const sampleOgg = buildTestOggOpus(3);
  let capturedUrl = "";
  let capturedBody: Record<string, unknown> = {};
  let capturedAuth = "";

  const result = await synthesizePollyVoice("  Привет,   мир! ", {
    config: {
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret-example",
      region: "eu-central-1",
      voice: "Maxim",
      engine: "standard",
    },
    fetchImpl: (async (url, init) => {
      capturedUrl = String(url);
      capturedBody = JSON.parse(
        new TextDecoder().decode(init?.body as Uint8Array),
      );
      capturedAuth = String(
        (init?.headers as Record<string, string>).Authorization,
      );
      return new Response(sampleOgg, {
        status: 200,
        headers: { "content-type": "audio/ogg; codecs=opus" },
      });
    }) as typeof fetch,
  });

  strictEqual(
    capturedUrl,
    "https://polly.eu-central-1.amazonaws.com/v1/speech",
  );
  deepStrictEqual(capturedBody, {
    Engine: "standard",
    OutputFormat: "ogg_opus",
    Text: "Привет, мир!",
    VoiceId: "Maxim",
  });
  ok(capturedAuth.includes("Credential=AKIAEXAMPLE/"));
  strictEqual(result.duration, 3);
  strictEqual(result.voice, "Maxim");
  strictEqual(result.audio.length, sampleOgg.length);
});
