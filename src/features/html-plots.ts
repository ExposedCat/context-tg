import type { PlotInput } from "./html-plot-engine.ts";

const PLOT =
  /<(?:media|tg)-plot(?=[\s>])((?:"[^"]*"|'[^']*'|[^'"<>])*)>([\s\S]*?)<\/(?:media|tg)-plot\s*>/gi;
const PLOT_START = /<(?:media|tg)-plot(?=[\s>]|$)/i;
const MAX_PLOTS = 4;
const PLOT_TIMEOUT_MS = 15_000;

type PlotResult = { svg?: string; error?: string };

export class HtmlPlotError extends Error {}

export function hasHtmlPlots(html: string): boolean {
  return PLOT_START.test(html);
}

/**
 * Replaces `<media-plot>` elements in a visual with SVG. Expressions run in a
 * worker that is terminated after a deadline.
 */
export async function expandHtmlPlots(
  html: string,
  signal?: AbortSignal,
  timeoutMs = PLOT_TIMEOUT_MS,
): Promise<string> {
  if (!hasHtmlPlots(html)) return html;
  const matches = [...html.matchAll(PLOT)];
  if (hasHtmlPlots(html.replace(PLOT, ""))) {
    throw new HtmlPlotError("Close every plot with its matching end tag.");
  }
  if (!matches.length) return html;

  if (matches.length > MAX_PLOTS) {
    throw new HtmlPlotError(`Use at most ${MAX_PLOTS} plots per visual.`);
  }
  const plots = matches.map(([, attributes = "", body = ""]) => ({
    attributes,
    body,
  }));
  const results = await runPlotWorker(plots, timeoutMs, signal);
  const errors = [
    ...new Set(results.flatMap(({ error }) => (error ? [error] : []))),
  ];
  if (errors.length > 0) throw new HtmlPlotError(errors.join("\n"));

  let index = 0;
  return html.replace(PLOT, () => results[index++]?.svg ?? "");
}

function runPlotWorker(
  plots: PlotInput[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<PlotResult[]> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL("./html-plot-worker.ts", import.meta.url).href,
    );
    const finish = (results?: PlotResult[], error?: unknown) => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      worker.terminate();
      if (error) reject(error);
      else resolve(results ?? []);
    };
    const abort = () => finish(undefined, signal?.reason);
    const timeout = setTimeout(
      () =>
        finish(
          plots.map(() => ({
            error: `Plot calculation exceeded the ${timeoutMs / 1000} s limit. Try simpler expressions or fewer mesh lines.`,
          })),
        ),
      timeoutMs,
    );
    signal?.addEventListener("abort", abort, { once: true });
    worker.onmessage = (event: MessageEvent<{ results: PlotResult[] }>) =>
      finish(event.data.results);
    worker.onerror = (event) =>
      finish(plots.map(() => ({ error: event.message })));
    worker.postMessage({ plots });
  });
}
