import { test } from "bun:test";
import { deepStrictEqual, match, ok, rejects, strictEqual } from "node:assert";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import type { Api } from "grammy";

const TEST_ENV = {
  BOT_TOKEN: "test-secret-bot-token",
  ADMIN_ID: "1",
  SQLITE_PATH: ":memory:",
  LLM_BASE_URL: "https://llm.test/v1",
  LLM_API_KEY: "test-secret-llm-key",
  KEENABLE_API_KEY: "test-secret-keenable",
  CLOUDFLARE_ACCOUNT_ID: "test-account",
  CLOUDFLARE_API_TOKEN: "test-cf-token",
} as const;

for (const [name, value] of Object.entries(TEST_ENV)) {
  Bun.env[name] = value;
}

const [
  { initDatabase },
  { readPdfBytesSafely },
  {
    assertPdfMagicBytes,
    downloadTelegramPdfBytes,
    fetchPublicPdfBytes,
    formatPdfReference,
    getPdfById,
    isPublicUnicastAddress,
    sanitizePdfFileName,
    sanitizePdfText,
    savePdfFileId,
  },
] = await Promise.all([
  import("./database.ts"),
  import("./pdf-reader.ts"),
  import("./pdfs.ts"),
]);

function escapePdfLiteral(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("(", "\\(")
    .replaceAll(")", "\\)");
}

function encodePdfUtf16BeHex(value: string): string {
  let hex = "FEFF";
  for (let index = 0; index < value.length; index++) {
    hex += value.charCodeAt(index).toString(16).padStart(4, "0").toUpperCase();
  }
  return `<${hex}>`;
}

function buildMultiPagePdf(options: {
  pages: Array<{
    lines?: string[];
    mediaBox?: [number, number, number, number];
    image?: boolean;
    noisyImage?: { width: number; height: number };
    formFields?: Array<{ name: string; value: string }>;
  }>;
  title?: string;
  author?: string;
  withJavaScript?: boolean;
  withOutline?: boolean;
}): Uint8Array<ArrayBuffer> {
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  // Reserve 1=Catalog, 2=Pages, 3=Font
  addObj("");
  addObj("");
  addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

  const pageIds: number[] = [];
  const allWidgetIds: number[] = [];
  for (const page of options.pages) {
    const [x0, y0, x1, y1] = page.mediaBox ?? [0, 0, 612, 792];
    const commands: string[] = [];
    let imageObjId: number | undefined;

    if (page.noisyImage) {
      const { width, height } = page.noisyImage;
      const pixelBytes = new Uint8Array(width * height * 3);
      let state = 0x12345678;
      for (let index = 0; index < pixelBytes.length; index++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        pixelBytes[index] = state >>> 24;
      }
      let raw = "";
      for (let index = 0; index < pixelBytes.length; index++) {
        raw += String.fromCharCode(pixelBytes[index]);
      }
      imageObjId = addObj(
        `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${raw.length} >>\nstream\n${raw}\nendstream`,
      );
      commands.push(`q ${x1 - x0} 0 0 ${y1 - y0} 0 0 cm /Im0 Do Q`);
    } else if (page.image) {
      const imgData = "\xFF\x00\x00\x00\xFF\x00\x00\x00\xFF\xFF\xFF\x00";
      imageObjId = addObj(
        `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${imgData.length} >>\nstream\n${imgData}\nendstream`,
      );
      commands.push("q 200 0 0 200 100 400 cm /Im0 Do Q");
    }

    if (page.lines?.length) {
      commands.push("BT /F1 14 Tf");
      let y = Math.min(y1 - 60, 740);
      for (const line of page.lines) {
        commands.push(`1 0 0 1 50 ${y} Tm (${escapePdfLiteral(line)}) Tj`);
        y -= 24;
      }
      commands.push("ET");
    }

    const stream = commands.join("\n");
    const contentId = addObj(
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
    const resources = imageObjId
      ? `<< /Font << /F1 3 0 R >> /XObject << /Im0 ${imageObjId} 0 R >> >>`
      : "<< /Font << /F1 3 0 R >> >>";
    const pageWidgetIds: number[] = [];
    if (page.formFields?.length) {
      let fieldY = 660;
      for (const field of page.formFields) {
        const widgetId = addObj(
          `<< /Type /Annot /Subtype /Widget /FT /Tx /T (${escapePdfLiteral(field.name)}) /V (${escapePdfLiteral(field.value)}) /Rect [150 ${fieldY} 420 ${fieldY + 24}] /DA (/Helv 12 Tf 0 g) >>`,
        );
        pageWidgetIds.push(widgetId);
        allWidgetIds.push(widgetId);
        fieldY -= 32;
      }
    }
    const annotsEntry =
      pageWidgetIds.length > 0
        ? ` /Annots [${pageWidgetIds.map((id) => `${id} 0 R`).join(" ")}]`
        : "";
    const pageId = addObj(
      `<< /Type /Page /Parent 2 0 R /MediaBox [${x0} ${y0} ${x1} ${y1}] /Contents ${contentId} 0 R /Resources ${resources}${annotsEntry} >>`,
    );
    pageIds.push(pageId);
  }

  let outlineRootId: number | undefined;
  if (options.withOutline && pageIds.length > 0) {
    outlineRootId = addObj("");
    const firstItemId = addObj(
      `<< /Title (Chapter One) /Parent ${outlineRootId} 0 R /Dest [${pageIds[0]} 0 R /Fit] >>`,
    );
    objects[outlineRootId - 1] =
      `<< /Type /Outlines /First ${firstItemId} 0 R /Last ${firstItemId} 0 R /Count 1 >>`;
  }

  let openAction = "";
  if (options.withJavaScript) {
    const jsActionId = addObj(
      "<< /S /JavaScript /JS (app.alert('pwned'); fetch('http://127.0.0.1:9200')) >>",
    );
    openAction = ` /OpenAction ${jsActionId} 0 R`;
  }

  let infoId: number | undefined;
  if (options.title || options.author) {
    const fields: string[] = [];
    if (options.title) {
      fields.push(`/Title ${encodePdfUtf16BeHex(options.title)}`);
    }
    if (options.author) {
      fields.push(`/Author (${escapePdfLiteral(options.author)})`);
    }
    infoId = addObj(`<< ${fields.join(" ")} >>`);
  }

  const acroFormEntry =
    allWidgetIds.length > 0
      ? ` /AcroForm << /Fields [${allWidgetIds.map((id) => `${id} 0 R`).join(" ")}] /NeedAppearances true >>`
      : "";
  objects[0] = `<< /Type /Catalog /Pages 2 0 R${
    outlineRootId ? ` /Outlines ${outlineRootId} 0 R` : ""
  }${acroFormEntry}${openAction} >>`;
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let index = 0; index < objects.length; index++) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${
    infoId ? ` /Info ${infoId} 0 R` : ""
  } >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Uint8Array.from(pdf, (character) => character.charCodeAt(0));
}

function createFakeHttpResponse(
  statusCode: number,
  headers: Record<string, string>,
  chunks: Uint8Array[],
): IncomingMessage {
  const stream = Readable.from(chunks) as unknown as IncomingMessage;
  stream.statusCode = statusCode;
  stream.headers = headers;
  return stream;
}

test("isPublicUnicastAddress blocks loopback, private, Tailscale/CGNAT, metadata, and tunneling IPs", () => {
  for (const blocked of [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.5",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "fc00::1",
    "fd7a:115c:a1e0::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:100.64.0.1",
    "64:ff9b::127.0.0.1",
    "2002:7f00:0001::1",
    "not-an-ip",
  ]) {
    strictEqual(isPublicUnicastAddress(blocked), false, blocked);
  }

  for (const allowed of ["93.184.216.34", "1.1.1.1", "2606:2800:220:1::1"]) {
    strictEqual(isPublicUnicastAddress(allowed), true, allowed);
  }
});

test("fetchPublicPdfBytes enforces SSRF, redirect, credential, size, and magic-byte guards", async () => {
  await rejects(
    fetchPublicPdfBytes("file:///etc/passwd"),
    /public HTTP\(S\) URL/,
  );
  await rejects(
    fetchPublicPdfBytes("https://user:pass@example.com/doc.pdf"),
    /embedded credentials/,
  );
  for (const host of [
    "127.0.0.1",
    "10.0.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "[::1]",
    "[::ffff:127.0.0.1]",
  ]) {
    await rejects(
      fetchPublicPdfBytes(`http://${host}/secret.pdf`),
      /public internet addresses/,
    );
  }

  // Mixed public + private DNS records must be rejected.
  await rejects(
    fetchPublicPdfBytes("https://dual.example/doc.pdf", undefined, {
      lookup: async () => [
        { address: "93.184.216.34" },
        { address: "127.0.0.1" },
      ],
    }),
    /public internet addresses/,
  );

  // Redirect from public host to internal service must be blocked.
  await rejects(
    fetchPublicPdfBytes("https://public.example/start.pdf", undefined, {
      lookup: async (hostname) => {
        if (hostname === "public.example")
          return [{ address: "93.184.216.34" }];
        return [{ address: "127.0.0.1" }];
      },
      request: async () =>
        createFakeHttpResponse(
          302,
          { location: "http://opensearch:9200/_search" },
          [],
        ),
    }),
    /public internet addresses/,
  );

  // Streaming body exceeding maxBytes without Content-Length is aborted.
  await rejects(
    fetchPublicPdfBytes("https://public.example/huge.pdf", undefined, {
      maxBytes: 32,
      lookup: async () => [{ address: "93.184.216.34" }],
      request: async () =>
        createFakeHttpResponse(200, { "content-type": "application/pdf" }, [
          new TextEncoder().encode("%PDF-1.4\n"),
          new Uint8Array(64),
        ]),
    }),
    /size limit/,
  );

  // HTML response posing as PDF URL is rejected by magic-byte check.
  await rejects(
    fetchPublicPdfBytes("https://public.example/login.pdf", undefined, {
      lookup: async () => [{ address: "93.184.216.34" }],
      request: async () =>
        createFakeHttpResponse(
          200,
          { "content-type": "text/html; charset=utf-8" },
          [new TextEncoder().encode("<html>Sign in</html>")],
        ),
    }),
    /not a valid PDF/,
  );

  // Valid PDF connects to pinned resolved IP and preserves filename.
  const validPdf = buildMultiPagePdf({ pages: [{ lines: ["Hello"] }] });
  let connectedAddress = "";
  const downloaded = await fetchPublicPdfBytes(
    "https://public.example/reports/Q4%20Report.pdf",
    undefined,
    {
      lookup: async () => [{ address: "93.184.216.34" }],
      request: async (_url, resolvedAddress) => {
        connectedAddress = resolvedAddress;
        return createFakeHttpResponse(
          200,
          { "content-type": "application/pdf" },
          [validPdf],
        );
      },
    },
  );
  strictEqual(connectedAddress, "93.184.216.34");
  strictEqual(downloaded.fileName, "Q4 Report.pdf");
  strictEqual(downloaded.bytes.byteLength, validPdf.byteLength);
});

test("downloadTelegramPdfBytes enforces size cap and PDF magic header", async () => {
  const api = {
    getFile: async () => ({ file_path: "documents/file.pdf", file_size: 50 }),
  } as unknown as Api;

  await rejects(
    downloadTelegramPdfBytes(api, "too-big", undefined, 25 * 1024 * 1024),
    /size limit/,
  );

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response(new TextEncoder().encode("not a pdf"), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      })) as unknown as typeof fetch;

    await rejects(
      downloadTelegramPdfBytes(api, "bad-magic"),
      /not a valid PDF/,
    );

    const pdfBytes = buildMultiPagePdf({
      pages: [{ lines: ["Telegram PDF"] }],
    });
    globalThis.fetch = (async () =>
      new Response(pdfBytes, {
        status: 200,
        headers: { "content-type": "application/pdf" },
      })) as unknown as typeof fetch;

    const downloaded = await downloadTelegramPdfBytes(api, "good-pdf");
    strictEqual(downloaded.byteLength, pdfBytes.byteLength);
    assertPdfMagicBytes(downloaded);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("savePdfFileId scopes saved PDFs by chat and sanitizes control/bidi characters", async () => {
  const database = await initDatabase()();
  try {
    const saved = await savePdfFileId(database, "tg-file-1", {
      chatId: -1001,
      fileName: "report\u202E[evil]\n.pdf",
      fileSize: 2048,
    });
    const duplicate = await savePdfFileId(database, "tg-file-1", {
      chatId: -1001,
      fileName: "ignored.pdf",
    });
    strictEqual(duplicate.id, saved.id);
    strictEqual(saved.file_name, "report evil .pdf");
    strictEqual(
      formatPdfReference(saved),
      `[pdf report evil .pdf (id=${saved.id}, 2 KB)]`,
    );

    ok(await getPdfById(database, saved.id, -1001));
    strictEqual(await getPdfById(database, saved.id, -1002), undefined);

    strictEqual(
      sanitizePdfText("ok\u0000\u202E\u{E0041}\u200Btext\r\nline2"),
      "oktext\nline2",
    );
    strictEqual(sanitizePdfFileName("a[b](c)\n.pdf"), "a b c .pdf");
  } finally {
    await database.destroy();
  }
});

test("readPdfBytesSafely extracts multi-page text, metadata, outline, and strips hidden injection chars", async () => {
  const hiddenTag = String.fromCodePoint(0xe0041, 0xe0042);
  const pdf = buildMultiPagePdf({
    title: `Quarterly Report\u202E${hiddenTag}`,
    author: "Finance Team",
    withOutline: true,
    withJavaScript: true,
    pages: [
      {
        lines: [
          "Page One Executive Summary",
          "Revenue grew 42 percent year over year.",
        ],
      },
      {
        lines: [
          "Page Two Technical Architecture",
          "All PDF parsing runs inside an isolated worker process.",
        ],
      },
      {
        lines: ["Page Three Appendix", "Needle keyword: KALEIDOSCOPE-9981"],
      },
    ],
  });

  const [overview, page2Only, search] = await Promise.all([
    readPdfBytesSafely(pdf, { mode: "text" }),
    readPdfBytesSafely(pdf, { pages: "2", mode: "text" }),
    readPdfBytesSafely(pdf, { search: "kaleidoscope-9981", mode: "text" }),
  ]);
  strictEqual(overview.total_pages, 3);
  strictEqual(overview.metadata?.title, "Quarterly Report");
  strictEqual(overview.metadata?.author, "Finance Team");
  deepStrictEqual(overview.outline, [{ title: "Chapter One", page: 1 }]);
  strictEqual(overview.pages?.length, 3);
  match(overview.pages?.[0]?.text ?? "", /Executive Summary/);
  match(overview.pages?.[2]?.text ?? "", /KALEIDOSCOPE-9981/);
  strictEqual(overview.rendered_pages.length, 0);

  strictEqual(page2Only.pages?.length, 1);
  strictEqual(page2Only.pages?.[0]?.page, 2);
  match(page2Only.pages?.[0]?.text ?? "", /Technical Architecture/);
  strictEqual(page2Only.has_more_pages, true);
  strictEqual(page2Only.next_page, 3);

  strictEqual(search.search?.matches.length, 1);
  strictEqual(search.search?.matches[0]?.page, 3);
  match(search.search?.matches[0]?.snippet ?? "", /KALEIDOSCOPE-9981/);

  await rejects(
    readPdfBytesSafely(pdf, { pages: "99", mode: "text" }),
    /out of bounds for this 3-page PDF/,
  );
}, 15_000);

test("readPdfBytesSafely auto-renders scanned pages and clamps pathological MediaBox dimensions", async () => {
  const scannedPdf = buildMultiPagePdf({
    pages: [
      {
        image: true,
        mediaBox: [0, 0, 100_000, 50_000],
      },
    ],
  });

  const [autoResult, textOnlyResult] = await Promise.all([
    readPdfBytesSafely(scannedPdf, { mode: "auto" }),
    readPdfBytesSafely(scannedPdf, { mode: "text" }),
  ]);
  strictEqual(autoResult.total_pages, 1);
  strictEqual(autoResult.pages?.[0]?.likely_scanned, true);
  strictEqual(autoResult.rendered_pages.length, 1);
  const rendered = autoResult.rendered_pages[0];
  ok(rendered);
  ok(rendered.width <= 1568 && rendered.height <= 1568);
  ok(rendered.base64.length > 100);

  strictEqual(textOnlyResult.rendered_pages.length, 0);
  match(textOnlyResult.note ?? "", /mode="images"/);
}, 15_000);

test("readPdfBytesSafely extracts AcroForm widget text, searches it, and auto-renders form pages", async () => {
  const formPdf = buildMultiPagePdf({
    pages: [
      {
        lines: [
          "PASSENGER REGISTRATION FORM",
          "Surname and Given Name must match passport exactly.",
        ],
        formFields: [
          { name: "Surname", value: "Nikolaenkov" },
          { name: "GivenName", value: "Grigorii" },
          { name: "Arrival", value: "29.12.2026" },
        ],
      },
    ],
  });

  const [autoResult, textResult, searchResult] = await Promise.all([
    readPdfBytesSafely(formPdf, { mode: "auto" }),
    readPdfBytesSafely(formPdf, { mode: "text" }),
    readPdfBytesSafely(formPdf, { search: "nikolaenkov" }),
  ]);

  strictEqual(autoResult.pages?.[0]?.has_form_fields, true);
  match(autoResult.pages?.[0]?.text ?? "", /Nikolaenkov/);
  match(autoResult.pages?.[0]?.text ?? "", /Grigorii/);
  match(autoResult.pages?.[0]?.text ?? "", /29\.12\.2026/);
  strictEqual(autoResult.rendered_pages.length, 1);

  strictEqual(textResult.pages?.[0]?.has_form_fields, true);
  match(textResult.pages?.[0]?.text ?? "", /Nikolaenkov/);
  strictEqual(textResult.rendered_pages.length, 0);
  match(textResult.note ?? "", /mode="images"/);

  strictEqual(searchResult.search?.matches.length, 1);
  match(searchResult.search?.matches[0]?.snippet ?? "", /Nikolaenkov/);
}, 15_000);

test("readPdfBytesSafely flushes large rendered page payloads past the OS pipe buffer without truncation", async () => {
  const heavyImagePdf = buildMultiPagePdf({
    pages: [{ noisyImage: { width: 320, height: 320 } }],
  });

  for (let iteration = 0; iteration < 5; iteration++) {
    const result = await readPdfBytesSafely(heavyImagePdf, {
      pages: "1",
      mode: "images",
    });
    strictEqual(result.rendered_pages.length, 1);
    const rendered = result.rendered_pages[0];
    ok(rendered);
    ok(
      rendered.base64.length > 150_000,
      `Expected >150KB base64 payload, got ${rendered.base64.length}`,
    );
  }
}, 20_000);

test("readPdfBytesSafely fails safely on corrupted PDFs and respects AbortSignal", async () => {
  await rejects(
    readPdfBytesSafely(new TextEncoder().encode("%PDF-1.4\ncorrupted garbage")),
    /valid or readable PDF|PDF/,
  );

  const controller = new AbortController();
  controller.abort(new Error("User canceled"));
  await rejects(
    readPdfBytesSafely(
      buildMultiPagePdf({ pages: [{ lines: ["Should abort"] }] }),
      { signal: controller.signal },
    ),
    /User canceled/,
  );
});
