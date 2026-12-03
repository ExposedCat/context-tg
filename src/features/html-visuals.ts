import { createDebug } from "@grammyjs/debug";
import { chromium } from "playwright-core";
import {
  getRichMarkdownVisualBlocks,
  VISUAL_KIT_SLOT,
} from "../utils/markdown.ts";
import { expandHtmlPlots, HtmlPlotError, hasHtmlPlots } from "./html-plots.ts";
import { fetchHtmlVisualAsset } from "./html-visual-assets.ts";
import {
  getHtmlVisualKit,
  HTML_VISUAL_KIT_FONT_PATH,
} from "./html-visual-kit.ts";
import { expandMediaCharts } from "./media-charts.ts";
import { expandMediaMermaid } from "./media-mermaid.ts";

const logError = createDebug("app:html-visuals:error");
const WIDTH = 720;
const MAX_HEIGHT = 1600;
const MAX_PIXEL_RATIO = 4;
// Telegram recompresses photos to this long side. Rendering exactly to it
// keeps the sharpest pixels without a second, blurring resample.
const TELEGRAM_PHOTO_SIDE = 2560;
const MAX_VISUALS = 4;
const MAX_HTML_BYTES = 64 * 1024;
const RENDER_TIMEOUT_MS = 10_000;
const ASSET_TIMEOUT_MS = 2_500;
const MAX_ASSETS = 12;
const ASSET_TYPES = new Set(["image", "stylesheet", "font"]);
const VISUAL_URL = "http://html-visual.invalid/";
const VISUAL_ORIGIN = new URL(VISUAL_URL).origin;

function containsPlot(
  markdown: string,
  block: ReturnType<typeof getRichMarkdownVisualBlocks>[number],
): boolean {
  return hasHtmlPlots(block.html || markdown.slice(block.start, block.end));
}

export async function prepareHtmlVisualPlots(
  markdown: string,
  signal?: AbortSignal,
) {
  const expandedPlots = new Map<string, string>();
  const errors: string[] = [];
  if (!hasHtmlPlots(markdown)) return { expandedPlots, errors };

  for (const [index, block] of getRichMarkdownVisualBlocks(
    markdown,
  ).entries()) {
    if (!containsPlot(markdown, block)) continue;
    signal?.throwIfAborted();
    if (!block.complete) {
      errors.push(
        "Close the visual containing the plot with its matching end tag.",
      );
    } else if (
      index >= MAX_VISUALS ||
      Buffer.byteLength(block.html) > MAX_HTML_BYTES
    ) {
      errors.push(
        "The visual containing the plot exceeds the response's visual count or size limit.",
      );
    } else if (!expandedPlots.has(block.html)) {
      try {
        expandedPlots.set(
          block.html,
          await expandHtmlPlots(block.html, signal),
        );
      } catch (error) {
        if (!(error instanceof HtmlPlotError)) throw error;
        errors.push(error.message);
      }
    }
  }
  return { expandedPlots, errors: [...new Set(errors)] };
}

export function stripRichMarkdownPlots(markdown: string): string {
  let result = "";
  let cursor = 0;
  for (const block of getRichMarkdownVisualBlocks(markdown, false)) {
    if (!containsPlot(markdown, block)) continue;
    result += markdown.slice(cursor, block.start);
    cursor = block.end;
  }
  return result + markdown.slice(cursor);
}

export async function renderHtmlVisual(
  html: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  const kit = await getHtmlVisualKit();
  html = await expandHtmlPlots(expandMediaCharts(html), signal);
  // Freeform canvases are shadow roots; give them the kit classes too.
  html = html.replaceAll(VISUAL_KIT_SLOT, kit.components);
  signal?.throwIfAborted();
  const browser = await chromium.launch({
    timeout: RENDER_TIMEOUT_MS,
    env: { LANG: "C.UTF-8", PATH: process.env.PATH },
  });
  const timeout = AbortSignal.timeout(RENDER_TIMEOUT_MS);
  const renderSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const abort = () => {
    void browser.close().catch(() => {});
  };
  renderSignal.addEventListener("abort", abort, { once: true });

  try {
    renderSignal.throwIfAborted();
    html = await expandMediaMermaid(browser, html, kit, renderSignal);
    const context = await browser.newContext({
      colorScheme: "light",
      javaScriptEnabled: false,
      offline: true,
      serviceWorkers: "block",
      viewport: { width: WIDTH, height: 40 },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(RENDER_TIMEOUT_MS);

    let served = false;
    let assetsLeft = MAX_ASSETS;
    await context.route("**/*", async (route) => {
      const request = route.request();
      if (
        !served &&
        request.isNavigationRequest() &&
        request.url() === VISUAL_URL
      ) {
        served = true;
        await route.fulfill({
          contentType: "text/html; charset=utf-8",
          headers: {
            "Content-Security-Policy":
              "sandbox; default-src 'none'; img-src http: https: data:; style-src 'unsafe-inline' http: https:; font-src http: https: data:; base-uri 'none'; form-action 'none'",
            "X-DNS-Prefetch-Control": "off",
          },
          body: `<!doctype html>\n<style>${kit.css}</style>\n${html}`,
        });
        return;
      }

      const url = new URL(request.url());
      if (url.origin === VISUAL_ORIGIN) {
        const font =
          request.method() === "GET" &&
          url.pathname.startsWith(HTML_VISUAL_KIT_FONT_PATH)
            ? kit.fonts.get(
                url.pathname.slice(HTML_VISUAL_KIT_FONT_PATH.length),
              )
            : undefined;
        if (font) {
          await route.fulfill({
            path: font,
            contentType: "font/woff2",
            headers: { "Access-Control-Allow-Origin": "*" },
          });
        } else {
          await route.abort();
        }
        return;
      }

      if (
        request.method() === "GET" &&
        ASSET_TYPES.has(request.resourceType()) &&
        assetsLeft > 0
      ) {
        assetsLeft--;
        const assetSignal = AbortSignal.any([
          renderSignal,
          AbortSignal.timeout(ASSET_TIMEOUT_MS),
        ]);
        const asset = await fetchHtmlVisualAsset(
          request.url(),
          assetSignal,
        ).catch(() => undefined);
        if (asset) {
          await route.fulfill({
            ...asset,
            headers: { "Access-Control-Allow-Origin": "*" },
          });
          return;
        }
      }
      await route.abort();
    });
    await page.goto(VISUAL_URL);
    await page.evaluate(async () => {
      await document.fonts.ready;
    });

    const { width, height } = await page.evaluate(() => ({
      width: document.documentElement.scrollWidth,
      height: document.documentElement.scrollHeight,
    }));
    if (width > WIDTH || height > MAX_HEIGHT) {
      throw new Error("HTML visual exceeds the render dimensions.");
    }

    await page.setViewportSize({ width: WIDTH, height });
    // Chromium rasterizes the clip at this scale, so text and SVG stay vector
    // sharp at any ratio instead of being resampled from a fixed one.
    const scale = Math.min(
      MAX_PIXEL_RATIO,
      TELEGRAM_PHOTO_SIDE / Math.max(WIDTH, height),
    );
    const cdp = await context.newCDPSession(page);
    const { data } = await cdp.send("Page.captureScreenshot", {
      format: "png",
      clip: { x: 0, y: 0, width: WIDTH, height, scale },
    });
    const png = Buffer.from(data, "base64");
    if (png.byteLength > 10_000_000) {
      throw new Error("HTML visual exceeds Telegram's photo size limit.");
    }
    return png;
  } finally {
    renderSignal.removeEventListener("abort", abort);
    await browser.close();
  }
}

export async function insertHtmlVisuals(
  markdown: string,
  insertImage: (html: string) => Promise<string>,
  signal?: AbortSignal,
  expandedPlots?: ReadonlyMap<string, string>,
): Promise<string> {
  let result = "";
  let cursor = 0;
  for (const [index, block] of getRichMarkdownVisualBlocks(
    markdown,
  ).entries()) {
    signal?.throwIfAborted();
    let image = "*Visual unavailable.*";
    if (
      block.complete &&
      index < MAX_VISUALS &&
      Buffer.byteLength(block.html) <= MAX_HTML_BYTES
    ) {
      try {
        image = await insertImage(expandedPlots?.get(block.html) ?? block.html);
      } catch (error) {
        signal?.throwIfAborted();
        logError("Failed to insert HTML visual", { error });
      }
    }
    result += markdown.slice(cursor, block.start);
    if (block.graphic && result.trim()) {
      result = result.replace(/[ \t]+$/, "");
      if (!/\r?\n[ \t]*\r?\n$/.test(result)) {
        result += result.endsWith("\n") ? "\n" : "\n\n";
      }
    }
    result += image;
    cursor = block.end;
    if (block.graphic && cursor < markdown.length) {
      const next = markdown.slice(cursor);
      if (!/^[ \t]*\r?\n[ \t]*\r?\n/.test(next)) {
        result += /^[ \t]*\r?\n/.test(next) ? "\n" : "\n\n";
      }
      cursor += /^[ \t]*/.exec(next)?.[0].length ?? 0;
    }
  }
  return result + markdown.slice(cursor);
}
