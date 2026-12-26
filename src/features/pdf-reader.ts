import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  PdfReadMode,
  PdfWorkerRequest,
  PdfWorkerResponse,
  PdfWorkerSuccess,
} from "./pdf-worker.ts";

export type {
  PdfOutlineEntry,
  PdfPageText,
  PdfReadMode,
  PdfRenderedPage,
  PdfSearchMatch,
  PdfWorkerSuccess,
} from "./pdf-worker.ts";

const PDF_EXTRACT_TIMEOUT_MS = 15_000;
const PDF_RENDER_TIMEOUT_MS = 25_000;
const MAX_WORKER_STDOUT_BYTES = 12 * 1024 * 1024;
const MAX_WORKER_STDERR_BYTES = 8 * 1024;
const MAX_CONCURRENT_PDF_WORKERS = 3;
const WORKER_SCRIPT_PATH = fileURLToPath(
  new URL("./pdf-worker.ts", import.meta.url),
);

let activeWorkers = 0;
const workerQueue: Array<() => void> = [];

async function withWorkerSlot<T>(
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  if (activeWorkers < MAX_CONCURRENT_PDF_WORKERS) {
    activeWorkers++;
  } else {
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        const index = workerQueue.indexOf(wake);
        if (index !== -1) workerQueue.splice(index, 1);
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      workerQueue.push(wake);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  try {
    return await run();
  } finally {
    const next = workerQueue.shift();
    if (next) next();
    else activeWorkers--;
  }
}

function buildWorkerInput(
  request: PdfWorkerRequest,
  pdfBytes: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const header = new TextEncoder().encode(JSON.stringify(request));
  const payload = new Uint8Array(4 + header.byteLength + pdfBytes.byteLength);
  new DataView(payload.buffer).setUint32(0, header.byteLength, false);
  payload.set(header, 4);
  payload.set(pdfBytes, 4 + header.byteLength);
  return payload;
}

async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  onLimitExceeded: () => void,
): Promise<{ bytes: Uint8Array; exceeded: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let exceeded = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (totalBytes + value.byteLength > maxBytes) {
        exceeded = true;
        onLimitExceeded();
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } catch {
    // Process termination closes streams.
  } finally {
    reader.releaseLock();
  }

  return {
    bytes: new Uint8Array(Buffer.concat(chunks, totalBytes)),
    exceeded,
  };
}

export type ReadPdfBytesOptions = {
  pages?: string;
  search?: string;
  mode?: PdfReadMode;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export async function readPdfBytesSafely(
  pdfBytes: Uint8Array,
  options: ReadPdfBytesOptions = {},
): Promise<PdfWorkerSuccess> {
  const mode: PdfReadMode = options.mode ?? "auto";
  const timeoutMs =
    options.timeoutMs ??
    (mode === "text" ? PDF_EXTRACT_TIMEOUT_MS : PDF_RENDER_TIMEOUT_MS);

  return await withWorkerSlot(async () => {
    options.signal?.throwIfAborted();
    const isolatedDir = await mkdtemp(join(tmpdir(), "context-tg-pdf-"));

    try {
      const request: PdfWorkerRequest = {
        mode,
        ...(options.pages ? { pages: options.pages } : {}),
        ...(options.search ? { search: options.search } : {}),
      };
      const stdinPayload = buildWorkerInput(request, pdfBytes);

      const proc = Bun.spawn({
        cmd: [process.execPath, "--no-env-file", WORKER_SCRIPT_PATH],
        cwd: isolatedDir,
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          LANG: "C.UTF-8",
          HOME: isolatedDir,
          TMPDIR: isolatedDir,
        },
        stdin: new Blob([stdinPayload]),
        stdout: "pipe",
        stderr: "pipe",
      });

      let timedOut = false;
      const killProcess = () => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      };

      const timeoutId = setTimeout(() => {
        timedOut = true;
        killProcess();
      }, timeoutMs);
      const onAbort = () => killProcess();
      options.signal?.addEventListener("abort", onAbort, { once: true });

      try {
        const [stdoutResult, stderrResult, exitCode] = await Promise.all([
          readBoundedStream(proc.stdout, MAX_WORKER_STDOUT_BYTES, killProcess),
          readBoundedStream(proc.stderr, MAX_WORKER_STDERR_BYTES, () => {}),
          proc.exited,
        ]);

        options.signal?.throwIfAborted();

        if (timedOut) {
          throw new Error(
            `PDF processing timed out after ${Math.round(timeoutMs / 1000)} seconds.`,
          );
        }

        if (stdoutResult.exceeded) {
          throw new Error("PDF output exceeded the safety size limit.");
        }

        const stdoutText = new TextDecoder().decode(stdoutResult.bytes).trim();
        if (!stdoutText) {
          const stderrText = new TextDecoder()
            .decode(stderrResult.bytes)
            .trim();
          throw new Error(
            stderrText
              ? `PDF worker failed (exit ${exitCode}): ${stderrText.slice(0, 200)}`
              : `PDF worker terminated unexpectedly (exit ${exitCode}).`,
          );
        }

        let parsed: PdfWorkerResponse;
        try {
          parsed = JSON.parse(stdoutText) as PdfWorkerResponse;
        } catch {
          const stderrText = new TextDecoder()
            .decode(stderrResult.bytes)
            .trim();
          const detail = stderrText
            ? `exit ${exitCode}, ${stdoutResult.bytes.byteLength} bytes, stderr: ${stderrText.slice(0, 200)}`
            : `exit ${exitCode}, ${stdoutResult.bytes.byteLength} bytes`;
          throw new Error(`PDF worker returned malformed output (${detail}).`);
        }

        if (!parsed.ok) {
          throw new Error(parsed.error);
        }

        return parsed;
      } finally {
        clearTimeout(timeoutId);
        options.signal?.removeEventListener("abort", onAbort);
        killProcess();
      }
    } finally {
      await rm(isolatedDir, { recursive: true, force: true }).catch(() => {});
    }
  }, options.signal);
}
