import type { SavedImageMediaType } from "./images.ts";

export type PhotoSize = {
  file_id: string;
  width: number;
  height: number;
  file_size?: number;
};

export type TelegramDocument = {
  file_id: string;
  file_unique_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
};

export type TelegramRichMessage = {
  blocks?: unknown[];
  markdown?: string;
  html?: string;
};

export type TelegramTextQuote = {
  text: string;
  rich_texts?: unknown[];
};

export type TelegramImageAttachment = {
  fileId: string;
  mimeType?: string;
  mediaType: SavedImageMediaType;
};

export type TelegramPdfAttachment = {
  fileId: string;
  fileName?: string;
  mimeType?: string;
  fileSize?: number;
};

type TelegramImageMessage = {
  photo?: PhotoSize[];
  document?: TelegramDocument;
  animation?: unknown;
  rich_message?: TelegramRichMessage;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function joinTextParts(
  parts: Array<string | undefined>,
  separator: string,
) {
  const text = parts
    .filter((part): part is string => part !== undefined && part.trim() !== "")
    .join(separator)
    .trim();

  return text || undefined;
}

function getRichTextText(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(getRichTextText).join("") || undefined;
  }

  if (!isRecord(value)) {
    return undefined;
  }

  if (typeof value.alternative_text === "string") {
    return value.alternative_text;
  }

  return (
    getRichTextText(value.text) ??
    (typeof value.expression === "string" ? value.expression : undefined)
  );
}

function getRichCaptionText(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return getRichTextText(value);
  }

  return joinTextParts(
    [getRichTextText(value.text), getRichTextText(value.credit)],
    "\n",
  );
}

function getRichListItemText(value: unknown): string | undefined {
  if (!isRecord(value) || !Array.isArray(value.blocks)) {
    return undefined;
  }

  return getRichBlocksText(value.blocks);
}

function getRichTableCellsText(value: unknown): string | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  return joinTextParts(
    value.map((row) => {
      if (!Array.isArray(row)) {
        return undefined;
      }

      return joinTextParts(
        row.map((cell) =>
          isRecord(cell) ? getRichTextText(cell.text) : undefined,
        ),
        " | ",
      );
    }),
    "\n",
  );
}

function getRichBlockText(block: unknown): string | undefined {
  if (!isRecord(block)) {
    return undefined;
  }

  return joinTextParts(
    [
      getRichTextText(block.text),
      typeof block.expression === "string" ? block.expression : undefined,
      getRichTextText(block.summary),
      Array.isArray(block.blocks) ? getRichBlocksText(block.blocks) : undefined,
      Array.isArray(block.items)
        ? joinTextParts(block.items.map(getRichListItemText), "\n")
        : undefined,
      getRichTableCellsText(block.cells),
      getRichCaptionText(block.caption),
      getRichTextText(block.credit),
    ],
    "\n",
  );
}

function getRichBlocksText(blocks: unknown[]): string | undefined {
  return joinTextParts(blocks.map(getRichBlockText), "\n");
}

export function getRichMessageText(
  richMessage: TelegramRichMessage | undefined,
): string | undefined {
  if (!richMessage) {
    return undefined;
  }

  if (Array.isArray(richMessage.blocks)) {
    return getRichBlocksText(richMessage.blocks);
  }

  return richMessage.markdown ?? richMessage.html;
}

export function getQuoteText(
  quote: TelegramTextQuote | undefined,
): string | undefined {
  if (!quote) {
    return undefined;
  }

  return (
    (Array.isArray(quote.rich_texts)
      ? joinTextParts(quote.rich_texts.map(getRichTextText), "\n")
      : undefined) ??
    (quote.text.trim() || undefined)
  );
}

export function getLargestPhoto(
  photos: PhotoSize[] | undefined,
): PhotoSize | undefined {
  return photos?.toSorted((left, right) => {
    const leftPixels = left.width * left.height;
    const rightPixels = right.width * right.height;

    return rightPixels - leftPixels;
  })[0];
}

export function getImageMimeTypeFromFilename(filename: string | undefined) {
  const extension = filename?.split(".").at(-1)?.toLocaleLowerCase();

  switch (extension) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "heic":
      return "image/heic";
    case "heif":
      return "image/heif";
    default:
      return undefined;
  }
}

function isImageDocument(document: TelegramDocument): boolean {
  return (
    document.mime_type?.startsWith("image/") === true ||
    getImageMimeTypeFromFilename(document.file_name) !== undefined
  );
}

export function isPdfDocument(document: {
  mime_type?: string;
  file_name?: string;
}): boolean {
  const mimeType = document.mime_type?.split(";")[0].trim().toLocaleLowerCase();
  if (mimeType === "application/pdf") {
    return true;
  }
  if (
    mimeType &&
    mimeType !== "application/octet-stream" &&
    mimeType !== "binary/octet-stream"
  ) {
    return false;
  }
  return (
    document.file_name?.trim().toLocaleLowerCase().endsWith(".pdf") === true
  );
}

function getRichBlocksPdfAttachments(
  blocks: unknown[],
): TelegramPdfAttachment[] {
  return blocks.flatMap((block): TelegramPdfAttachment[] => {
    if (!isRecord(block)) {
      return [];
    }

    const attachments: TelegramPdfAttachment[] = [];
    if (
      block.type === "document" &&
      isRecord(block.document) &&
      typeof block.document.file_id === "string"
    ) {
      attachments.push(
        ...getMessagePdfAttachments({
          document: {
            file_id: block.document.file_id,
            mime_type:
              typeof block.document.mime_type === "string"
                ? block.document.mime_type
                : undefined,
            file_name:
              typeof block.document.file_name === "string"
                ? block.document.file_name
                : undefined,
            file_size:
              typeof block.document.file_size === "number"
                ? block.document.file_size
                : undefined,
          },
        }),
      );
    }
    if (Array.isArray(block.blocks)) {
      attachments.push(...getRichBlocksPdfAttachments(block.blocks));
    }
    if (Array.isArray(block.items)) {
      attachments.push(...getRichBlocksPdfAttachments(block.items));
    }
    return attachments;
  });
}

export function getMessagePdfAttachments(
  message: TelegramImageMessage | undefined,
): TelegramPdfAttachment[] {
  if (!message) {
    return [];
  }

  const attachments: TelegramPdfAttachment[] = [];

  if (
    message.document &&
    !message.animation &&
    isPdfDocument(message.document)
  ) {
    attachments.push({
      fileId: message.document.file_id,
      fileName: message.document.file_name,
      mimeType: message.document.mime_type ?? "application/pdf",
      fileSize: message.document.file_size,
    });
  }

  if (Array.isArray(message.rich_message?.blocks)) {
    attachments.push(
      ...getRichBlocksPdfAttachments(message.rich_message.blocks),
    );
  }

  return attachments;
}

function getRichBlocksImageAttachments(
  blocks: unknown[],
): TelegramImageAttachment[] {
  return blocks.flatMap((block): TelegramImageAttachment[] => {
    if (!isRecord(block)) {
      return [];
    }

    const attachments: TelegramImageAttachment[] = [];
    if (block.type === "photo" && Array.isArray(block.photo)) {
      const photos = block.photo.filter(
        (photo): photo is PhotoSize =>
          isRecord(photo) &&
          typeof photo.file_id === "string" &&
          typeof photo.width === "number" &&
          typeof photo.height === "number",
      );
      attachments.push(...getMessageImageAttachments({ photo: photos }));
    }
    if (
      block.type === "document" &&
      isRecord(block.document) &&
      typeof block.document.file_id === "string"
    ) {
      attachments.push(
        ...getMessageImageAttachments({
          document: {
            file_id: block.document.file_id,
            mime_type:
              typeof block.document.mime_type === "string"
                ? block.document.mime_type
                : undefined,
            file_name:
              typeof block.document.file_name === "string"
                ? block.document.file_name
                : undefined,
          },
        }),
      );
    }
    if (Array.isArray(block.blocks)) {
      attachments.push(...getRichBlocksImageAttachments(block.blocks));
    }
    if (Array.isArray(block.items)) {
      attachments.push(...getRichBlocksImageAttachments(block.items));
    }
    return attachments;
  });
}

export function getMessageImageAttachments(
  message: TelegramImageMessage | undefined,
): TelegramImageAttachment[] {
  if (!message) {
    return [];
  }

  const attachments: TelegramImageAttachment[] = [];
  const photo = getLargestPhoto(message.photo);

  if (photo) {
    attachments.push({
      fileId: photo.file_id,
      mimeType: "image/jpeg",
      mediaType: "photo",
    });
  }

  if (message.document && isImageDocument(message.document)) {
    attachments.push({
      fileId: message.document.file_id,
      mediaType: "document",
      mimeType:
        message.document.mime_type ??
        getImageMimeTypeFromFilename(message.document.file_name),
    });
  }

  if (Array.isArray(message.rich_message?.blocks)) {
    attachments.push(
      ...getRichBlocksImageAttachments(message.rich_message.blocks),
    );
  }

  return attachments;
}
