import type { PDFDocument } from "mupdf";

const disabledNetwork = () => {
  throw new Error("Network access is disabled in the PDF worker.");
};
globalThis.fetch = disabledNetwork as unknown as typeof fetch;
globalThis.WebSocket = class DisabledWebSocket {
  constructor() {
    disabledNetwork();
  }
} as unknown as typeof WebSocket;

export type PdfReadMode = "auto" | "text" | "images";

export type PdfWorkerRequest = {
  pages?: string;
  search?: string;
  mode: PdfReadMode;
};

export type PdfOutlineEntry = {
  title: string;
  page?: number;
};

export type PdfPageText = {
  page: number;
  text: string;
  likely_scanned?: boolean;
  has_form_fields?: boolean;
  has_annotations?: boolean;
  truncated?: boolean;
};

export type PdfSearchMatch = {
  page: number;
  snippet: string;
};

export type PdfRenderedPage = {
  page: number;
  mimeType: "image/png" | "image/jpeg";
  base64: string;
  width: number;
  height: number;
};

export type PdfWorkerSuccess = {
  ok: true;
  total_pages: number;
  metadata?: Record<string, string>;
  outline?: PdfOutlineEntry[];
  pages?: PdfPageText[];
  search?: {
    query: string;
    searched_pages: number;
    truncated: boolean;
    matches: PdfSearchMatch[];
  };
  rendered_pages: PdfRenderedPage[];
  has_more_pages?: boolean;
  next_page?: number;
  truncated?: boolean;
  note?: string;
};

export type PdfWorkerFailure = {
  ok: false;
  error: string;
};

export type PdfWorkerResponse = PdfWorkerSuccess | PdfWorkerFailure;

const MAX_TEXT_PAGES = 20;
const DEFAULT_TEXT_PAGES = 5;
const MAX_RENDER_PAGES = 4;
const DEFAULT_IMAGE_PAGES = 3;
const MAX_AUTO_RENDER_PAGES = 3;
const MAX_SEARCH_PAGES = 300;
const MAX_SEARCH_MATCHES = 20;
const MAX_MATCHES_PER_PAGE = 2;
const SEARCH_SNIPPET_RADIUS = 100;
const MAX_EXTRACTED_TEXT_CHARS = 11_000;
const SCANNED_PAGE_TEXT_THRESHOLD = 40;
const MAX_OUTLINE_ENTRIES = 30;
const MAX_METADATA_VALUE_CHARS = 300;
const MAX_RENDER_LONG_SIDE = 1568;
const PNG_TO_JPEG_THRESHOLD_BYTES = 350_000;
const MAX_PAGE_IMAGE_BYTES = 2 * 1024 * 1024;
const VISUAL_ANNOTATION_TYPES = new Set([
  "FreeText",
  "Line",
  "Square",
  "Circle",
  "Polygon",
  "PolyLine",
  "Highlight",
  "Underline",
  "Squiggly",
  "StrikeOut",
  "Redact",
  "Stamp",
  "Caret",
  "Ink",
  "Watermark",
]);

function sanitizeText(value: string): string {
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

function normalizePageText(raw: string): string {
  return sanitizeText(raw)
    .replaceAll(/[ \t]+\n/g, "\n")
    .replaceAll(/\n{3,}/g, "\n\n")
    .trim();
}

function countNonWhitespace(text: string): number {
  return text.replaceAll(/\s+/g, "").length;
}

function parsePageSelection(
  spec: string,
  totalPages: number,
  maxPages: number,
): number[] {
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new Error("Page selection cannot be empty.");
  }

  const pages = new Set<number>();
  for (const part of trimmed.split(",")) {
    const token = part.trim();
    if (!token) {
      throw new Error(`Invalid page selection: "${spec}".`);
    }
    const rangeMatch = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(token);
    if (!rangeMatch) {
      throw new Error(
        `Invalid page selector "${token}". Use formats like "1-5", "3", or "1,4-6".`,
      );
    }
    const start = Number.parseInt(rangeMatch[1], 10);
    const end = rangeMatch[2] ? Number.parseInt(rangeMatch[2], 10) : start;
    if (start < 1 || end < start || start > totalPages) {
      throw new Error(
        `Page range "${token}" is out of bounds for this ${totalPages}-page PDF.`,
      );
    }
    const clampedEnd = Math.min(end, totalPages);
    for (let page = start; page <= clampedEnd; page++) {
      pages.add(page);
      if (pages.size >= maxPages) {
        return [...pages].sort((left, right) => left - right);
      }
    }
  }

  return [...pages].sort((left, right) => left - right);
}

function buildSearchSnippets(text: string, normalizedQuery: string): string[] {
  const normalizedText = text.normalize("NFKC");
  const lowerText = normalizedText.toLocaleLowerCase();
  const snippets: string[] = [];
  let cursor = 0;

  while (snippets.length < MAX_MATCHES_PER_PAGE) {
    const matchIndex = lowerText.indexOf(normalizedQuery, cursor);
    if (matchIndex === -1) break;
    const start = Math.max(0, matchIndex - SEARCH_SNIPPET_RADIUS);
    const end = Math.min(
      normalizedText.length,
      matchIndex + normalizedQuery.length + SEARCH_SNIPPET_RADIUS,
    );
    const prefix = start > 0 ? "…" : "";
    const suffix = end < normalizedText.length ? "…" : "";
    const snippet = normalizedText
      .slice(start, end)
      .replaceAll(/\s+/g, " ")
      .trim();
    snippets.push(`${prefix}${snippet}${suffix}`);
    cursor = matchIndex + Math.max(1, normalizedQuery.length);
  }

  return snippets;
}

function formatPdfError(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message.trim();
    if (/password|encrypted/i.test(message)) {
      return "PDF is password-protected and cannot be read.";
    }
    if (
      /cannot open|cannot recognize|no objects found|startxref|syntax|format|trailer|xref|magic|not a pdf/i.test(
        message,
      )
    ) {
      return "File is not a valid or readable PDF document.";
    }
    return message || "Failed to parse PDF document.";
  }
  return String(error);
}

async function runWorker(): Promise<PdfWorkerResponse> {
  const rawInput = new Uint8Array(await Bun.stdin.arrayBuffer());
  if (rawInput.byteLength < 4) {
    return { ok: false, error: "Invalid PDF worker input framing." };
  }

  const view = new DataView(
    rawInput.buffer,
    rawInput.byteOffset,
    rawInput.byteLength,
  );
  const headerLength = view.getUint32(0, false);
  if (headerLength === 0 || 4 + headerLength > rawInput.byteLength) {
    return { ok: false, error: "Corrupted PDF worker request header." };
  }

  const request = JSON.parse(
    new TextDecoder().decode(rawInput.subarray(4, 4 + headerLength)),
  ) as PdfWorkerRequest;
  const pdfBytes = rawInput.slice(4 + headerLength);

  const mupdf = await import("mupdf");
  mupdf.setLog(null);

  const doc = mupdf.Document.openDocument(pdfBytes, "application/pdf");
  try {
    const pdfDoc: PDFDocument | null = doc.asPDF();
    if (!pdfDoc) {
      return {
        ok: false,
        error: "File is not a valid or readable PDF document.",
      };
    }
    if (pdfDoc.needsPassword()) {
      return {
        ok: false,
        error: "PDF is password-protected and cannot be read.",
      };
    }

    const totalPages = pdfDoc.countPages();
    if (!Number.isInteger(totalPages) || totalPages < 1) {
      return { ok: false, error: "PDF contains no readable pages." };
    }

    const metadataFields = [
      [mupdf.Document.META_INFO_TITLE, "title"],
      [mupdf.Document.META_INFO_AUTHOR, "author"],
      [mupdf.Document.META_INFO_SUBJECT, "subject"],
      [mupdf.Document.META_INFO_CREATOR, "creator"],
      [mupdf.Document.META_INFO_CREATIONDATE, "creation_date"],
    ] as const;
    const metadata: Record<string, string> = {};
    for (const [key, outputKey] of metadataFields) {
      const value = pdfDoc.getMetaData(key);
      if (!value) continue;
      const sanitized = sanitizeText(value).replaceAll(/\s+/g, " ").trim();
      if (!sanitized) continue;
      metadata[outputKey] =
        sanitized.length > MAX_METADATA_VALUE_CHARS
          ? `${sanitized.slice(0, MAX_METADATA_VALUE_CHARS - 1).trimEnd()}…`
          : sanitized;
    }
    const hasMetadata = Object.keys(metadata).length > 0;

    let outline: PdfOutlineEntry[] | undefined;
    if (!request.pages && !request.search) {
      const rawOutline = pdfDoc.loadOutline();
      if (rawOutline?.length) {
        const entries: PdfOutlineEntry[] = [];
        const pushItem = (
          item: { title?: string; page?: number },
          prefix = "",
        ) => {
          if (entries.length >= MAX_OUTLINE_ENTRIES) return;
          const title = sanitizeText(item.title ?? "")
            .replaceAll(/\s+/g, " ")
            .trim();
          if (!title) return;
          const page =
            typeof item.page === "number" &&
            Number.isInteger(item.page) &&
            item.page >= 0
              ? item.page + 1
              : undefined;
          entries.push({
            title: `${prefix}${title}`.slice(0, 160),
            ...(page !== undefined ? { page } : {}),
          });
        };
        for (const item of rawOutline) {
          if (entries.length >= MAX_OUTLINE_ENTRIES) break;
          pushItem(item);
          for (const child of item.down ?? []) {
            if (entries.length >= MAX_OUTLINE_ENTRIES) break;
            pushItem(child, "  ");
          }
        }
        if (entries.length > 0) outline = entries;
      }
    }

    const extractPageData = (
      pageNumber: number,
    ): {
      text: string;
      hasFormFields: boolean;
      hasAnnotations: boolean;
    } => {
      const page = pdfDoc.loadPage(pageNumber - 1);
      try {
        const hasFormFields = page.getWidgets().length > 0;
        const annotations = page.getAnnotations();
        const hasAnnotations = annotations.some((annotation) =>
          VISUAL_ANNOTATION_TYPES.has(annotation.getType()),
        );
        if (hasFormFields || annotations.length > 0) {
          const displayList = page.toDisplayList(true);
          try {
            const structuredText = displayList.toStructuredText("dehyphenate");
            try {
              return {
                text: normalizePageText(structuredText.asText()),
                hasFormFields,
                hasAnnotations,
              };
            } finally {
              structuredText.destroy();
            }
          } finally {
            displayList.destroy();
          }
        }

        const structuredText = page.toStructuredText("dehyphenate");
        try {
          return {
            text: normalizePageText(structuredText.asText()),
            hasFormFields: false,
            hasAnnotations: false,
          };
        } finally {
          structuredText.destroy();
        }
      } finally {
        page.destroy();
      }
    };

    const renderPage = (pageNumber: number): PdfRenderedPage => {
      const page = pdfDoc.loadPage(pageNumber - 1);
      try {
        const [x0, y0, x1, y1] = page.getBounds();
        const longestSide = Math.max(1, Math.abs(x1 - x0), Math.abs(y1 - y0));
        const scale = Math.min(2, MAX_RENDER_LONG_SIDE / longestSide);
        const pixmap = page.toPixmap(
          mupdf.Matrix.scale(scale, scale),
          mupdf.ColorSpace.DeviceRGB,
          false,
        );
        try {
          const width = pixmap.getWidth();
          const height = pixmap.getHeight();
          let mimeType: "image/png" | "image/jpeg" = "image/png";
          let encoded = pixmap.asPNG();
          if (encoded.byteLength > PNG_TO_JPEG_THRESHOLD_BYTES) {
            const jpeg = pixmap.asJPEG(85);
            if (jpeg.byteLength < encoded.byteLength) {
              encoded = jpeg;
              mimeType = "image/jpeg";
            }
          }
          if (encoded.byteLength > MAX_PAGE_IMAGE_BYTES) {
            encoded = pixmap.asJPEG(70);
            mimeType = "image/jpeg";
          }
          if (encoded.byteLength > MAX_PAGE_IMAGE_BYTES) {
            throw new Error(
              `Rendered page ${pageNumber} exceeds the image size limit.`,
            );
          }

          return {
            page: pageNumber,
            mimeType,
            base64: Buffer.from(encoded).toString("base64"),
            width,
            height,
          };
        } finally {
          pixmap.destroy();
        }
      } finally {
        page.destroy();
      }
    };

    if (request.search?.trim()) {
      const cleanQuery = sanitizeText(request.search).trim();
      const normalizedQuery = cleanQuery.normalize("NFKC").toLocaleLowerCase();
      const candidatePages = request.pages
        ? parsePageSelection(request.pages, totalPages, MAX_SEARCH_PAGES)
        : Array.from(
            { length: Math.min(totalPages, MAX_SEARCH_PAGES) },
            (_, index) => index + 1,
          );
      const matches: PdfSearchMatch[] = [];
      let truncated = !request.pages && totalPages > MAX_SEARCH_PAGES;
      let searchedPages = 0;

      for (const pageNumber of candidatePages) {
        searchedPages++;
        const { text } = extractPageData(pageNumber);
        for (const snippet of buildSearchSnippets(text, normalizedQuery)) {
          matches.push({ page: pageNumber, snippet });
          if (matches.length >= MAX_SEARCH_MATCHES) {
            truncated = true;
            break;
          }
        }
        if (matches.length >= MAX_SEARCH_MATCHES) break;
      }

      return {
        ok: true,
        total_pages: totalPages,
        ...(hasMetadata ? { metadata } : {}),
        search: {
          query: cleanQuery,
          searched_pages: searchedPages,
          truncated,
          matches,
        },
        rendered_pages: [],
      };
    }

    const mode = request.mode;
    const maxPages = mode === "images" ? MAX_RENDER_PAGES : MAX_TEXT_PAGES;
    const selectedPages = request.pages
      ? parsePageSelection(request.pages, totalPages, maxPages)
      : Array.from(
          {
            length: Math.min(
              totalPages,
              mode === "images" ? DEFAULT_IMAGE_PAGES : DEFAULT_TEXT_PAGES,
            ),
          },
          (_, index) => index + 1,
        );

    const extractedPages: PdfPageText[] = [];
    let remainingChars = MAX_EXTRACTED_TEXT_CHARS;
    let truncated = false;
    let nextPage: number | undefined;

    for (const pageNumber of selectedPages) {
      const { text, hasFormFields, hasAnnotations } =
        extractPageData(pageNumber);
      const likelyScanned =
        countNonWhitespace(text) < SCANNED_PAGE_TEXT_THRESHOLD;
      const pageFlags = {
        ...(likelyScanned ? { likely_scanned: true } : {}),
        ...(hasFormFields ? { has_form_fields: true } : {}),
        ...(hasAnnotations ? { has_annotations: true } : {}),
      };

      if (mode === "images") {
        extractedPages.push({
          page: pageNumber,
          text: text.length > 600 ? `${text.slice(0, 599).trimEnd()}…` : text,
          ...pageFlags,
        });
        continue;
      }

      if (text.length > remainingChars) {
        if (extractedPages.length === 0) {
          extractedPages.push({
            page: pageNumber,
            text: `${text.slice(0, Math.max(0, remainingChars - 1)).trimEnd()}…`,
            truncated: true,
            ...pageFlags,
          });
          truncated = true;
          if (pageNumber < totalPages) nextPage = pageNumber + 1;
        } else {
          truncated = true;
          nextPage = pageNumber;
        }
        break;
      }

      extractedPages.push({
        page: pageNumber,
        text,
        ...pageFlags,
      });
      remainingChars -= text.length;
    }

    const lastReturnedPage = extractedPages.at(-1)?.page ?? 0;
    const hasMorePages =
      nextPage !== undefined || lastReturnedPage < totalPages;
    if (nextPage === undefined && lastReturnedPage < totalPages) {
      nextPage = lastReturnedPage + 1;
    }

    const autoRenderPages = extractedPages
      .filter(
        (page) =>
          page.likely_scanned || page.has_form_fields || page.has_annotations,
      )
      .map((page) => page.page);
    const pagesToRender =
      mode === "images"
        ? selectedPages.slice(0, MAX_RENDER_PAGES)
        : mode === "auto"
          ? autoRenderPages.slice(0, MAX_AUTO_RENDER_PAGES)
          : [];

    const renderedPages: PdfRenderedPage[] = [];
    let renderNote: string | undefined;
    if (mode === "auto" && autoRenderPages.length > MAX_AUTO_RENDER_PAGES) {
      renderNote = `Rendered the first ${MAX_AUTO_RENDER_PAGES} scanned, form, or annotated pages as images; request additional pages with pages and mode="images".`;
    } else if (mode === "text" && autoRenderPages.length > 0) {
      renderNote = `Pages ${autoRenderPages.join(", ")} appear scanned, interactive forms, or annotated; call read_pdf with mode="images" to inspect them visually.`;
    }

    for (const pageNumber of pagesToRender) {
      try {
        renderedPages.push(renderPage(pageNumber));
      } catch (error) {
        renderNote = `Some pages could not be rendered as images: ${formatPdfError(error)}`;
        break;
      }
    }

    return {
      ok: true,
      total_pages: totalPages,
      ...(hasMetadata ? { metadata } : {}),
      ...(outline ? { outline } : {}),
      pages: extractedPages,
      rendered_pages: renderedPages,
      ...(hasMorePages ? { has_more_pages: true } : {}),
      ...(nextPage !== undefined ? { next_page: nextPage } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(renderNote ? { note: renderNote } : {}),
    };
  } finally {
    doc.destroy();
  }
}

async function writeResponseAndExit(
  response: PdfWorkerResponse,
): Promise<never> {
  await Bun.write(Bun.stdout, JSON.stringify(response));
  process.exit(0);
}

try {
  const response = await runWorker();
  await writeResponseAndExit(response);
} catch (error) {
  const failure: PdfWorkerFailure = {
    ok: false,
    error: formatPdfError(error),
  };
  await writeResponseAndExit(failure);
}
